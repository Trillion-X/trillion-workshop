// Fixed engine phases, with only the SSH credential mounted. Database authority
// stays in a separately contained live-hold verifier. No shell text is an input.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { administrationArguments, checkedHost, heldKeyFile, knownHostsLine } from '../../administer-a-rented-host/do-work/administration-arguments.mjs';
import { openRecordsDoor } from '../../records-door/read-data/records-door.mjs';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { ARTIFACT_LIMIT, IDENTITY, checkedCommits, object, onlyKeys, openSource, refuse, verifiedFile } from './contained-source.mjs';
import { boundCall, checkSession, rememberedCalls, serveSession, SESSION_MS } from './contained-session.mjs';
import { readAll } from './files-in-one-go.mjs';

export const SSH_CONTRACT = { contract: true, job: 'Inspect one engine or execute one held engine release through its canonical owner.',
  phases: ['inspect', 'prepare', 'preflight', 'apply'], live_hold_required: ['prepare', 'preflight', 'apply'], maximum_session_ms: SESSION_MS };
export const SSH_START_FIELDS = ['session_id', 'session_deadline_ms', 'source_bundle', 'source_identity', 'renderer_commit', 'baseline_commit', 'artifact', 'artifact_identity',
  'host', 'ssh_credential_name', 'credential_name', 'computer', 'holder_nonce', 'before_identity', 'after_identity', 'request_identity', 'snapshots'];
const service = /^[A-Za-z0-9@._-]+\.service$/;
const q = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const phaseKeys = [...SSH_START_FIELDS, 'phase', 'call_id', 'request', 'operation'];

export function sshRunner(host, keyFile, knownHostsFile, { proxy = process.env.HTTPS_PROXY, spawnImpl = spawn, before = async () => {}, milliseconds = 150000, deadline = Infinity, now = Date.now } = {}) {
  checkedHost(host);
  const options = { ...host, adminKeyFile: keyFile, knownHostsFile, proxy: proxy ?? null };
  const args = administrationArguments(options);
  return async (machine, command, input) => {
    if (machine.address !== host.address) throw refuse('The renderer tried to reach a host other than the bound computer.');
    await before();
    return new Promise((done, fail) => {
      if (now() >= deadline) { fail(refuse('The worker deadline passed before SSH could launch.')); return; }
      const child = spawnImpl('ssh', [...args, command], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', size = 0, settled = false;
      const timer = setTimeout(() => child.kill('SIGKILL'), milliseconds);
      child.stdout.on('data', bytes => { size += bytes.length; if (size > 1024 * 1024) child.kill('SIGKILL'); else out += bytes; });
      child.stderr.resume();
      child.once('error', () => { settled = true; clearTimeout(timer); fail(new Error('The pinned SSH connection could not start.')); });
      child.once('close', (code, signal) => {
        clearTimeout(timer); if (settled) return;
        if (code === 0 && signal === null && size <= 1024 * 1024) done(out);
        else fail(Object.assign(new Error('The fixed SSH phase did not return a successful result; read back before retrying.'), { code }));
      });
      child.stdin.on('error', () => {});
      if (input && typeof input.pipe === 'function') input.on('error', () => child.kill('SIGKILL')).pipe(child.stdin);
      else child.stdin.end(input);
    });
  };
}

function normalizedStart(start) {
  return { ...start, source_bundle: start.source_identity, ...(start.artifact && { artifact: start.artifact_identity }) };
}
export function requestIdentity(request) {
  const { prebuilt_preparation, ssh, ...ownerRequest } = request;
  return makeHashCodeHexFromJson(ownerRequest);
}

/** Read live slot identities without preparing, selecting or restarting. This is a sampled observation, not an atomic host snapshot. */
export async function inspectEngine(request, { renderer, withSlots, run }) {
  const scope = (renderer.readEngineInspectionScope ?? renderer.readEngineScope)(request.scope, true);
  renderer.engineScopeSiteFile(request.computer_row, scope, { inspection: true });
  const selected = request.computer_row?.runs?.units?.filter(unit => unit.unit === scope.unit) ?? [];
  const engine = selected[0];
  if (selected.length !== 1 || engine.template !== 'tools/keep-an-engine-on-a-computer/serve-computer.service' ||
      !object(engine.slots) || Object.keys(engine.slots).length !== 2 ||
      ['prepare', 'site', 'owned_folders', 'script', 'parts'].some(key => Object.hasOwn(engine, key))) throw refuse('Inspect requires one hydrated canonical two-slot engine.');
  const units = withSlots({ units: [engine] }).units;
  if (units.length !== 2 || units.some(unit => !service.test(unit.unit))) throw refuse('Inspect requires two distinct declared service slots.');
  const machine = { address: request.computer_row.address }, observations = [], states = [];
  const files = engine.files ?? [], contents = await readAll(machine, run, files);
  const firstFilesMatch = files.every(({ path, text }) => contents[path] === text);
  const stateOf = async unit => {
    const text = await run(machine, `systemctl show -p Id -p LoadState -p ActiveState -p SubState -p UnitFileState -p MainPID -p InvocationID -p NeedDaemonReload -p Job ${q(unit.unit)}`);
    return Object.fromEntries(text.trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  };
  for (const unit of units) {
    const source = renderer.sourceOf(unit), state = await stateOf(unit);
    const selection = (await run(machine, `readlink -- ${q(`${source.builds}/${source.current}`)}`)).trim();
    if (!/^[0-9a-f]{40}$/.test(selection)) throw refuse('A live slot has no canonical resident release selection.');
    const file = `${source.builds}/${selection}/${source.program}`;
    const blake3 = (await run(machine, `test -x ${q(file)} && [ "$(realpath -- ${q(file)})" = ${q(file)} ] && b3sum --no-names < ${q(file)}`)).trim();
    if (!/^[0-9a-f]{64}$/.test(blake3)) throw refuse('The resident executable returned no byte identity.');
    const pid = Number(state.MainPID), active = state.ActiveState === 'active';
    if (!Number.isSafeInteger(pid) || pid < 0 || (active && !pid)) throw refuse('The live slot has an invalid process identity.');
    const executable = active ? (await run(machine, `readlink -f -- /proc/${pid}/exe`)).trim() : null;
    if (!isDeepStrictEqual(state, await stateOf(unit))) throw refuse('The engine changed during the read-only observation.');
    const incumbent = scope.incumbent ? unit.unit === scope.incumbent.unit : active;
    const matches = state.Id === unit.unit && state.LoadState === 'loaded' && state.NeedDaemonReload === 'no' && ['0', ''].includes(state.Job) &&
      (incumbent ? active && state.SubState === 'running' && state.UnitFileState === 'enabled' && /^(?!0{32}$)[0-9a-f]{32}$/.test(state.InvocationID ?? '') &&
        (!scope.incumbent || (pid === scope.incumbent.pid && state.InvocationID === scope.incumbent.invocation)) && selection === source.commit && blake3 === source.prebuilt && executable === file
        : !active && state.ActiveState === 'inactive' && state.SubState === 'dead' && state.UnitFileState === 'disabled' && pid === 0);
    observations.push({ unit: unit.unit, pid, invocation: state.InvocationID, active, selection, blake3, matches });
    states.push(state);
  }
  for (let i = 0; i < units.length; i++) if (!isDeepStrictEqual(states[i], await stateOf(units[i]))) throw refuse('The engine changed during the read-only observation.');
  const finalContents = await readAll(machine, run, files);
  const filesMatch = firstFilesMatch && files.every(({ path, text }) => finalContents[path] === text);
  const active = observations.filter(slot => slot.active), matches = filesMatch && active.length === 1 && observations.every(slot => slot.matches);
  const incumbent = matches ? { unit: active[0].unit, pid: active[0].pid, invocation: active[0].invocation } : null;
  return { inspected: true, changed: false, computer: request.computer_row.name, unit: scope.unit, matches, incumbent,
    files: { paths: files.map(file => file.path), matches: filesMatch }, slots: observations };
}

export function createWorker(start, { keyFile, door, loadSource = openSource, runFactory = sshRunner, dependencies, now = Date.now } = {}) {
  const normalized = normalizedStart(start);
  const rawBefore = start.snapshots?.before, rawAfter = start.snapshots?.after, siteSetting = start.snapshots?.site_setting ?? null;
  let ready, phase = null, command = 0, terminal = false, preparation, checked = false;
  const setup = async () => {
    checkedCommits(start); checkSession(start, now()); checkedHost(start.host);
    if (!start.host.host_key || !IDENTITY.test(start.request_identity ?? '') || typeof start.computer !== 'string') throw refuse('The worker needs a pinned host, exact request and computer.');
    onlyKeys(start.snapshots, ['before', 'after', 'site_setting'], 'Protected row snapshots');
    if (makeHashCodeHexFromJson(rawBefore) !== start.before_identity || makeHashCodeHexFromJson(rawAfter) !== start.after_identity ||
        rawBefore?.name !== start.computer || rawAfter?.name !== start.computer || rawBefore?.address !== start.host.address || rawAfter?.address !== start.host.address) throw refuse('The worker row snapshots do not match their bound identities and computer.');
    if (rawBefore.runs?.rendered_from_workshop !== start.baseline_commit || rawAfter.runs?.rendered_from_workshop !== start.baseline_commit) throw refuse('The protected row does not have this renderer baseline.');
    const source = await loadSource(start, { ...(dependencies && { dependencies }) });
    const tree = join(source.folder, 'renderer'); await source.archive(start.renderer_commit, tree);
    const renderer = await import(pathToFileURL(join(tree, 'tools/start-a-computer/do-work/start-a-computer.mjs')).href);
    if (renderer.ROW_APPLY_RESULT_PROTOCOL !== 1 || renderer.ROW_ENGINE_SCOPE_PROTOCOL !== 1 || renderer.ROW_ENGINE_PREBUILT_PROTOCOL !== 1) throw refuse('The exact renderer lacks the held engine protocol.');
    const { withSlots } = await import(pathToFileURL(join(tree, 'tools/start-a-computer/do-work/render-what-a-computer-runs.mjs')).href);
    const folder = mkdtempSync(join(tmpdir(), 'row-ssh-')), known = join(folder, 'known_hosts'), store = join(folder, 'prebuilt');
    writeFileSync(known, knownHostsLine(start.host), { mode: 0o600 });
    const held = heldKeyFile(keyFile);
    if (start.artifact) {
      await verifiedFile(start.artifact, start.artifact_identity, ARTIFACT_LIMIT);
      mkdirSync(store, { recursive: true });
      copyFileSync(start.artifact, join(store, start.artifact_identity.slice(3)));
    }
    const run = runFactory(start.host, held, known, { deadline: start.session_deadline_ms, now, before: async () => {
      if (now() >= start.session_deadline_ms) throw refuse('The worker deadline passed; read back before another apply.');
      if (phase === 'inspect') {
        if (!door) throw refuse('Inspection needs the canonical row verifier before SSH.');
        const proof = await door.run('tool:verify-a-computer-row-hold', {
          operation: 'snapshot', computer: start.computer, credential_name: start.credential_name,
          row_identity: start.before_identity, site_identity: makeHashCodeHexFromJson(siteSetting), deadline_ms: Math.min(start.session_deadline_ms, now() + 10000),
        }, { key: `${start.session_id}:snapshot:${++command}` });
        if (proof?.read_only !== true || proof.row_matches !== true || !Number.isFinite(Date.parse(proof.checked_at)) || Math.abs(now() - Date.parse(proof.checked_at)) > 10000) {
          throw refuse('The current canonical row snapshot was not verified immediately before inspection SSH.');
        }
        if (now() >= start.session_deadline_ms) throw refuse('The worker deadline passed while verifying the inspection snapshot; no SSH command was started.');
        return;
      }
      if (!door || !start.holder_nonce || !IDENTITY.test(start.before_identity ?? '') || !IDENTITY.test(start.after_identity ?? '')) throw refuse('A mutating phase needs the live canonical row hold.');
      const proof = await door.run('tool:verify-a-computer-row-hold', {
        computer: start.computer, holder_nonce: start.holder_nonce, credential_name: start.credential_name,
        row_identity: phase === 'apply' ? start.after_identity : start.before_identity,
        site_identity: makeHashCodeHexFromJson(siteSetting), deadline_ms: Math.min(start.session_deadline_ms, now() + 10000),
      }, { key: `${start.session_id}:hold:${phase}:${++command}` });
      if (proof?.held !== true || proof.row_matches !== true || !Number.isFinite(Date.parse(proof.checked_at)) || Math.abs(now() - Date.parse(proof.checked_at)) > 10000) throw refuse('The live row hold was not confirmed immediately before SSH.');
      if (now() >= start.session_deadline_ms) throw refuse('The worker deadline passed while verifying the row hold; no SSH command was started.');
    } });
    return { renderer, withSlots, run, store, folder };
  };
  const reconstruct = (renderer, folder, asked) => {
    const publicScope = { kind: asked.scope?.kind, unit: asked.scope?.unit, ...(asked.scope?.incumbent && { incumbent: asked.scope.incumbent }) };
    let scope;
    if (phase === 'inspect') {
      if (!isDeepStrictEqual(rawBefore, rawAfter)) throw refuse('Inspect cannot change its row snapshots.');
      const selected = rawAfter.runs?.units?.find(unit => unit.unit === publicScope.unit);
      const readScope = renderer.readEngineInspectionScope ?? renderer.readEngineScope;
      scope = { ...readScope(publicScope), rollback: selected?.source };
      readScope(scope, true);
    } else scope = renderer.engineScopeForEdit(rawBefore, rawAfter, publicScope);
    const rowFolder = join(folder, 'row'); mkdirSync(rowFolder, { recursive: true });
    writeFileSync(join(rowFolder, 'computer.json'), JSON.stringify(rawAfter));
    const siteFile = renderer.engineScopeSiteFile(rawAfter, scope, { inspection: phase === 'inspect' });
    if (siteFile) {
      if (typeof siteSetting !== 'string') throw refuse('The raw engine requires its bound owner site setting.');
      mkdirSync(dirname(join(rowFolder, siteFile)), { recursive: true }); writeFileSync(join(rowFolder, siteFile), siteSetting);
    }
    const file = join(folder, 'request.json');
    writeFileSync(file, JSON.stringify({ machine: { address: start.host.address }, computer_row_file: join(rowFolder, 'computer.json'), scope,
      ...(preparation && { prebuilt_preparation: preparation }) }));
    const rebuilt = renderer.readRequest(file, { inspection: phase === 'inspect' });
    if (requestIdentity(rebuilt) !== start.request_identity || requestIdentity(rebuilt) !== requestIdentity(asked)) throw refuse('The supplied phase request is not the canonical hydration of its protected raw row.');
    return rebuilt;
  };
  const call = rememberedCalls(async input => {
    onlyKeys(input, phaseKeys, 'Engine phase'); boundCall(normalized, input, SSH_START_FIELDS);
    if (terminal || now() >= start.session_deadline_ms) throw refuse('This worker is finished; read back its result before another apply.');
    if (!['inspect', 'prepare', 'preflight', 'apply'].includes(input.phase)) throw refuse('Choose one fixed engine phase.');
    if (!object(input.request) || input.request.machine?.address !== start.host.address || input.request.computer_row?.name !== start.computer ||
        input.request.computer_row?.address !== start.host.address || requestIdentity(input.request) !== start.request_identity) throw refuse('The phase changed the bound owner request or machine.');
    phase = input.phase;
    const { renderer, withSlots, run, store, folder } = await (ready ??= setup());
    const request = reconstruct(renderer, folder, input.request);
    if (phase === 'inspect') { terminal = true; return inspectEngine(request, { renderer, withSlots, run }); }
    if (phase === 'prepare') {
      if (preparation || checked || !start.artifact) throw refuse('Prepare is the first mutating phase and requires immutable executable bytes.');
      const candidate = request.computer_row.runs.units.find(unit => unit.unit === request.scope.unit);
      if (`1f:${candidate?.source?.prebuilt?.blake3}` !== start.artifact_identity) throw refuse('The artifact is not the edited row’s executable pin.');
      preparation = await renderer.prepareScopedEngine(request, { run, store }); return preparation;
    }
    if (!isDeepStrictEqual(input.request.prebuilt_preparation, preparation)) throw refuse('The phase must retain the exact preparation this live worker returned.');
    if (phase === 'preflight') { const value = await renderer.checkScopedEngine(request, { run }); checked = true; return value; }
    if (!checked || (start.artifact && !preparation)) throw refuse('Apply requires its successful preparation and preflight in this same live session.');
    terminal = true;
    try {
      const answer = await renderer.applyAComputerRow(request, { run });
      return { exit: renderer.computerRowApplyExit(answer), receipt: renderer.computerRowApplyReceipt(answer) };
    } catch (error) {
      return { exit: error.exit ?? 1, receipt: renderer.computerRowApplyFailure(error) ?? null };
    }
  });
  return async input => input.operation === 'contract' ? SSH_CONTRACT : call(input);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const start = JSON.parse(process.argv[2] ?? '{}');
    const contractOnly = start.operation === 'contract';
    if (!contractOnly) {
      const file = start.snapshots;
      if (typeof file !== 'string' || !file.endsWith('/requests/snapshots.json') || realpathSync(file) !== file || !statSync(file).isFile() || statSync(file).size > 4 * 1024 * 1024) throw refuse('The native row-snapshot request file is missing or exceeds its bound.');
      start.snapshots = JSON.parse(readFileSync(file, 'utf8'));
    }
    const call = createWorker(start, { keyFile: process.argv[3], ...(contractOnly ? {} : { door: openRecordsDoor({ descriptor: 4 }) }) });
    await serveSession({ name: 'held-engine-phase', call, contract: SSH_CONTRACT,
      milliseconds: contractOnly ? SESSION_MS : Math.max(1, Math.min(SESSION_MS, start.session_deadline_ms - Date.now())) });
  } catch { process.stderr.write('The bounded SSH worker could not start.\n'); process.exitCode = 2; }
}
