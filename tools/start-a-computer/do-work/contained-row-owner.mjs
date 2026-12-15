// Container adapter for the existing owner. Its only mounted value is the row
// database connection. applyARow and its session-owned lock remain unchanged.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { openBearerDoor, openRecordsDoor } from '../../records-door/read-data/records-door.mjs';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { checkedHost } from '../../administer-a-rented-host/do-work/administration-arguments.mjs';
import { throughProxy } from '../../run-sql-in-my-database/do-work/through-the-run-proxy.mjs';
import { applyARow, applyEdits, checkApplyProtocol, checkRequest, checkWorkshopCommit, engineProbeOf, runFolder, sqlRowStore } from './apply-a-computer-row.mjs';
import { engineScopeSiteFile, prebuiltStore, readEngineInspectionScope } from './start-a-computer.mjs';
import { holdComputerRow } from './hold-a-computer-row.mjs';
import { IDENTITY, WORKSHOP_REPOSITORY, checkedCommits, object, onlyKeys, openSource, refuse } from './contained-source.mjs';
import { requestIdentity } from './contained-ssh-worker.mjs';
import { SESSION_MS } from './contained-session.mjs';
import { connectRowClient, rowStatementQuery } from './contained-row-client.mjs';
import { createInspectionCaller } from './contained-inspection-call.mjs';

export const OWNER_CONTRACT = { contract: true, job: 'Inspect or apply one engine release using its computer row and canonical hold.',
  operations: ['plan', 'inspect', 'apply'], changes_require: 'canonical row hold, exact row CAS, reviewed renderer, pinned SSH, immutable bytes, measured public probe' };
const credential = /^[a-zA-Z0-9_.:-]{1,128}$/;
const allowed = ['operation', 'credential_name', 'ssh_credential_name', 'host', 'source_bundle', 'source_identity', 'renderer_commit', 'baseline_commit', 'artifact', 'artifact_identity', 'request'];

export function checkedOwnerInput(input) {
  onlyKeys(input, allowed, 'Contained row request');
  if (input.operation === 'contract') return input;
  if (!['plan', 'inspect', 'apply'].includes(input.operation)) throw refuse('Choose plan, inspect or apply.');
  checkedCommits(input);
  if (!credential.test(input.credential_name ?? '') || !credential.test(input.ssh_credential_name ?? '')) throw refuse('Give the two existing credential names; values are never inputs.');
  if (!IDENTITY.test(input.source_identity ?? '') || !object(input.host)) throw refuse('Give the immutable reviewed source and pinned SSH host settings.');
  onlyKeys(input.host, ['ssh_port', 'admin_user', 'host_key'], 'Host settings');
  let request;
  if (input.operation === 'inspect') {
    const { scope, ...rest } = input.request ?? {};
    readEngineInspectionScope(scope);
    if (Object.hasOwn(rest, 'links')) throw refuse('Inspect accepts no page links.');
    request = { ...checkRequest(rest), scope };
  } else request = checkRequest(input.request);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(request.computer) || !request.scope || request.workshop_commit !== input.renderer_commit) throw refuse('The contained owner accepts one engine scope rendered by its bound reviewed commit.');
  if (input.operation === 'inspect' && request.edits.length) throw refuse('Inspect accepts no edits.');
  if (input.operation === 'apply' && (!IDENTITY.test(input.artifact ?? '') || input.artifact !== input.artifact_identity)) throw refuse('Apply requires one immutable Files executable identity.');
  if (input.operation !== 'apply' && (input.artifact !== undefined || input.artifact_identity !== undefined)) throw refuse('Only apply takes executable bytes.');
  return input;
}

export async function openRowClient(connection, onError) {
  const pg = createRequire(import.meta.url)('pg');
  return connectRowClient(() => new pg.Client({ connectionString: connection, keepAlive: true, keepAliveInitialDelayMillis: 30000,
    connectionTimeoutMillis: 30000, statement_timeout: 20000, query_timeout: 25000,
    ...(process.env.HTTPS_PROXY ? { stream: throughProxy(process.env.HTTPS_PROXY) } : {}) }), onError);
}

export function nestedPhases(input, { door, inspectionCall, sessionId, holderNonce, observed, edited, host, siteSetting = null, deadline = Date.now() + SESSION_MS }) {
  let start, calls = 0;
  const phase = async (name, request) => {
    start ??= { session_id: sessionId, session_deadline_ms: deadline, source_bundle: input.source_identity, source_identity: input.source_identity,
      renderer_commit: input.renderer_commit, baseline_commit: input.baseline_commit,
      ...(input.artifact && { artifact: input.artifact, artifact_identity: input.artifact_identity }),
      host, ssh_credential_name: input.ssh_credential_name, credential_name: input.credential_name,
      computer: observed.name, ...(holderNonce && { holder_nonce: holderNonce }),
      before_identity: makeHashCodeHexFromJson(observed), after_identity: makeHashCodeHexFromJson(edited), request_identity: requestIdentity(request),
      snapshots: { before: observed, after: edited, site_setting: siteSetting ?? null } };
    const callId = `${name}-${++calls}`;
    const phaseInput = { ...start, phase: name, call_id: callId, request };
    if (Buffer.byteLength(JSON.stringify(phaseInput)) > 950000) throw refuse('The protected row snapshots exceed this bounded native call; no phase was launched.');
    if (input.operation === 'inspect') return inspectionCall('inspect', start, phaseInput, `${sessionId}:${callId}`);
    return door.run('tool:run-a-held-engine-phase', phaseInput, { key: `${sessionId}:${callId}` });
  };
  const startProbe = async ({ urls, expectedResource }) => {
    const config = { session_id: `${sessionId}-probe`, session_deadline_ms: deadline, source_bundle: input.source_identity, source_identity: input.source_identity,
      renderer_commit: input.renderer_commit, baseline_commit: input.baseline_commit, urls, expected_resource: expectedResource };
    const began = input.operation === 'inspect'
      ? await inspectionCall('probe', config, { ...config, phase: 'start', call_id: 'start' }, `${sessionId}:probe:start`)
      : await door.run('tool:measure-an-engine-apply', { ...config, phase: 'start', call_id: 'start' }, { key: `${sessionId}:probe:start` });
    if (began?.started !== true || began.session_id !== config.session_id || began.source_identity !== config.source_identity) throw refuse('The public observation did not confirm startup.');
    return { stop: () => input.operation === 'inspect'
      ? inspectionCall('probe', config, { ...config, phase: 'stop', call_id: 'stop' }, `${sessionId}:probe:stop`)
      : door.run('tool:measure-an-engine-apply', { ...config, phase: 'stop', call_id: 'stop' }, { key: `${sessionId}:probe:stop` }) };
  };
  return { phase, startProbe };
}

function bindRow(input, computer) {
  if (computer.name !== input.request.computer || computer.runs?.rendered_from_workshop !== input.baseline_commit) throw refuse('The row or its whole-render baseline changed; read it again before planning.');
  const host = { ...input.host, address: computer.address }; checkedHost(host);
  if (!host.host_key) throw refuse('A pinned public SSH host key is required.');
  return host;
}

/** Whether a pinned commit is in the repository its row names, read the way this place can: it reaches no network (its declaration
 *  `may_reach` is empty), so it fetches no history and keeps no copy. A Workshop pin is shown from the source bundle it was given (a
 *  commit the bundle's renderer descends from). Any other repository's pin is shown by the engine archive kept for it:
 *  tool:build-a-linux-engine-archive builds only commits on that repository's main, and its workflow keeps one `engine_archives` row
 *  (repository, commit, binary_blake3) per archive. The pin passes when a kept row matches the unit's repository, commit and pinned
 *  BLAKE3 (`row()` is the edited row being checked); the SSH worker hashes the downloaded bytes to that BLAKE3 before it stages them
 *  (contained-ssh-worker.mjs: verifiedFile, then "The artifact is not the edited row's executable pin"). A commit with no kept
 *  archive, or a pin whose BLAKE3 is not the kept one, is refused in words. */
export const membershipFrom = (source, renderer, archives, row) => async (repository, commit) => {
  if (repository === WORKSHOP_REPOSITORY) return (await source.isAncestor(commit, renderer)) === true || null;
  const kept = await archives(repository, commit);
  if (!kept.length) throw refuse(`Commit ${commit} of ${repository} has no kept engine archive (no engine_archives row with status kept for that repository and commit), so this place cannot show the commit is in ${repository}: it fetches nothing, and an archive is built only from that repository's main. Keep the commit's archive first, or pin a commit that has one. Nothing was written.`);
  const pinned = [...new Set((row().runs?.units ?? []).map(unit => unit.source)
    .filter(pin => pin?.repository === repository && pin.commit === commit).map(pin => pin.prebuilt?.blake3 ?? 'none (no prebuilt program)'))];
  const other = pinned.filter(blake3 => !kept.includes(blake3));
  if (other.length) throw refuse(`Commit ${commit} of ${repository} is pinned with program BLAKE3 ${other.join(', ')}, but the engine archive kept for that commit holds ${kept.join(', ')}: the row names other bytes than the ones built from that commit. Pin the kept BLAKE3. Nothing was written.`);
  return true;
};

/** The program BLAKE3s of the engine archives kept for one commit of one repository, read from the row database this owner already reads. */
export const keptArchives = sql => async (repository, commit) => (await sql(
  "select binary_blake3 from engine_archives where repository = $1 and commit = $2 and status = 'kept'", [repository, commit]))
  .rows.map(found => (Array.isArray(found) ? found[0] : found.binary_blake3));

/** Pure orchestration seams let tests prove ordering without a real host. */
export async function runContainedOwner(input, { store, archives, connect, door, inspectionCall, source: givenSource, sourceOptions, now = Date.now, wait = sleep,
  hold = holdComputerRow, apply = applyARow, checkProtocol = checkApplyProtocol, newFolder = runFolder } = {}) {
  checkedOwnerInput(input);
  if (input.operation === 'contract') return OWNER_CONTRACT;
  if (input.operation === 'inspect' && typeof inspectionCall !== 'function') throw refuse('Read-only inspection requires its fixed one-attempt named-call door.');
  const source = givenSource ?? await openSource(input, sourceOptions);
  const sessionId = randomUUID(), holderNonce = randomBytes(32).toString('hex'), deadline = now() + SESSION_MS;
  const targets = { machines: {}, probe: { startup_deadline_ms: 12000, stop_after_ms: 8000, max_urls: 1 } };
  let observed, edited, remote;
  const boundStore = {
    async read(name) {
      const answer = await store.read(name), host = bindRow(input, answer.computer);
      if (!observed) {
        observed = structuredClone(answer.computer);
        edited = applyEdits(observed, input.request.edits ?? []).row;
        remote = nestedPhases(input, { door, inspectionCall, sessionId, holderNonce, observed, edited, host, deadline, siteSetting: answer.siteSetting });
        // These paths are owner-local request markers only. The SSH worker uses
        // its own mounted identity and independently written pinned known_hosts.
        targets.machines[host.address] = { ssh: { known_hosts: '/run/owner-known-hosts', identity_file: '/run/owner-ssh-identity' } };
      }
      return answer;
    },
    write: (name, row) => store.write(name, row),
  };
  if (input.operation === 'inspect') {
    const before = await boundStore.read(input.request.computer), current = before.computer;
    await checkWorkshopCommit(current, input.renderer_commit, source.isAncestor);
    const scope = readEngineInspectionScope(input.request.scope), selected = current.runs.units.find(unit => unit.unit === scope.unit);
    if (!selected?.source) throw refuse('The inspected row has no selected engine.');
    const internalScope = { ...scope, rollback: selected.source };
    const folder = newFolder(current.name), tree = join(folder, 'tree'), rowFolder = join(folder, 'row');
    mkdirSync(rowFolder, { recursive: true });
    writeFileSync(join(rowFolder, 'computer.json'), `${JSON.stringify(current)}\n`);
    const siteFile = engineScopeSiteFile(current, internalScope, { inspection: true });
    if (siteFile) {
      if (typeof before.siteSetting !== 'string') throw refuse('Inspection needs the same owner site setting as an apply.');
      mkdirSync(dirname(join(rowFolder, siteFile)), { recursive: true }); writeFileSync(join(rowFolder, siteFile), before.siteSetting);
    }
    await source.archive(input.renderer_commit, tree);
    const renderer = await checkProtocol(tree, internalScope);
    const file = join(folder, 'inspect.json');
    writeFileSync(file, JSON.stringify({ machine: { address: current.address }, computer_row_file: join(rowFolder, 'computer.json'), scope: internalScope }));
    if (!scope.incumbent && typeof renderer.readEngineInspectionScope !== 'function') throw refuse('The reviewed renderer does not support read-only incumbent discovery.');
    const inspection = await remote.phase('inspect', renderer.readRequest(file, { inspection: true }));
    const expected = engineProbeOf(current, scope);
    if (expected.pin) throw refuse('Carrier inspection requires an authenticated pinned read unavailable in this environment.');
    const probe = await remote.startProbe({ urls: [expected.url], expectedResource: expected.expectedResource });
    let measured; try { await wait(500); } finally { measured = await probe.stop(); }
    const after = await store.read(current.name);
    const stable = before.rowVersion === after.rowVersion && isDeepStrictEqual(before.computer, after.computer) && before.siteSetting === after.siteSetting;
    const clean = measured?.sent > 0 && measured.ok === measured.sent && measured.failed === 0 && measured.retried === 0 && measured.resource_checked === measured.sent;
    return { read_only: true, changed: false, row_written: false, computer: current.name, row_stable: stable,
      matches: stable && inspection?.matches === true && clean, renderer_commit: input.renderer_commit,
      source_identity: input.source_identity, inspection, probe: measured };
  }
  const deps = { store: boundStore, targets, isAncestor: source.isAncestor, archive: source.archive,
    commitIsIn: membershipFrom(source, input.renderer_commit, archives, () => edited),
    programBytes: async blake3 => { try { return readFileSync(join(prebuiltStore(), blake3)); } catch { return null; } },
    runFolder: newFolder, now, sleep: wait,
    heldValues: async () => { throw refuse('The contained engine scope never reads whole-computer unit credentials.'); },
    holdRow: name => hold(name, { connect, holder: { by: 'contained-computer-row-owner', pid: process.pid, host: 'contained-run', holder_nonce: holderNonce } }),
    checkApplyProtocol: async (tree, scope, flags) => {
      const renderer = await checkProtocol(tree, scope, flags);
      return { ...renderer, prepareScopedEngine: request => remote.phase('prepare', request), checkScopedEngine: request => remote.phase('preflight', request) };
    },
    runApply: async ({ tree, requestFile, operation }) => {
      if (operation) throw refuse('Only the scoped canonical apply may reach the worker.');
      const renderer = await checkProtocol(tree, input.request.scope);
      return remote.phase('apply', renderer.readRequest(requestFile));
    },
    startProbe: request => remote.startProbe(request),
  };
  const answer = await apply(input.request, { dryRun: input.operation === 'plan', stagePrebuilt: input.operation === 'apply' }, deps);
  return { code: answer.code, ...answer.summary };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8')); checkedOwnerInput(input);
    if (input.operation === 'contract') process.stdout.write(`${JSON.stringify(OWNER_CONTRACT)}\n`);
    else {
      const connection = readFileSync(3, 'utf8').trim();
      if (!connection || connection.length > 65536) throw refuse('The private database descriptor is missing or too large.');
      const sql = rowStatementQuery(onError => openRowClient(connection, onError));
      const transport = input.operation === 'inspect'
        ? { inspectionCall: createInspectionCaller(openBearerDoor({ descriptor: 4 })) }
        : { door: openRecordsDoor({ descriptor: 4 }) };
      const answer = await runContainedOwner(input, { store: sqlRowStore(sql), archives: keptArchives(sql), connect: () => openRowClient(connection), ...transport });
      process.stdout.write(`${JSON.stringify(answer)}\n`);
    }
  } catch (error) {
    const { apply_outcome, child_exit, child_receipt, row_hold_loss, row_written, row_put_back, apply_not_started } = error;
    process.stdout.write(`${JSON.stringify({ refused: true, ...(apply_outcome && { apply_outcome, child_exit, child_receipt, row_hold_loss, row_written, row_put_back, apply_not_started }),
      error: error.safeMessage ?? 'The contained owner did not confirm completion; read its bounded result and current row before another apply.' })}\n`);
    process.exitCode = error.exit ?? 1;
  }
}
