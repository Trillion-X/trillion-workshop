// A typed native entry to the existing computer-row owner. This has no row writer,
// deployment worker, hold, recovery loop, shell command input or credential input.
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdtemp, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';

const exec = promisify(execFile);
const COMMIT = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9_.:@/-]{1,256}$/;
const CONNECTION = 'trillion-management-postgres-connection';
const ID = 'native-engine-build/1';
const PINS = ['engine_commit', 'engine_archive_blake3', 'engine_binary_blake3', 'engine_sha256'];
const ROUTING = ['name', 'address', 'os', 'arch', 'libc', '_what'];
const json = value => `${JSON.stringify(value, null, 1)}\n`;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const refuse = text => { throw new Error(text); };
const absolute = value => typeof value === 'string' && isAbsolute(value) && !value.includes('\0');

export function checkInput(input) {
  if (!object(input)) refuse('The input must be one object.');
  const allowed = ['operation', 'computer', 'computer_name', 'actor', 'workshop_commit', 'commit', 'archive_blake3', 'binary_blake3', 'artifact_folder', 'targets_file', 'request_file', 'request_sha256', 'expected_plan_sha256', 'review_player_commit'];
  if (Object.keys(input).some(key => !allowed.includes(key))) refuse('The input contains an unsupported field.');
  if (!['artifact', 'make', 'plan', 'differences', 'apply'].includes(input.operation)) refuse('Say artifact, make, plan, differences or apply.');
  for (const key of ['commit']) if (!COMMIT.test(input[key] ?? '')) refuse(`${key} must be a full commit.`);
  for (const key of ['archive_blake3', 'binary_blake3']) if (!HASH.test(input[key] ?? '')) refuse(`${key} must be a full BLAKE3 digest.`);
  if (input.review_player_commit !== undefined && !COMMIT.test(input.review_player_commit)) refuse('review_player_commit must be a full reviewed Workshop commit.');
  if (!absolute(input.artifact_folder)) refuse('artifact_folder must be an absolute existing archive folder.');
  if (input.operation !== 'artifact') {
    for (const key of ['computer_name', 'actor']) if (!NAME.test(input[key] ?? '')) refuse(`${key} must name the actual computer or caller.`);
    if (!COMMIT.test(input.workshop_commit ?? '')) refuse('workshop_commit must be a full commit.');
    if (!absolute(input.targets_file)) refuse('targets_file must name the existing native SSH target DATA.');
  }
  if (['plan', 'differences', 'apply'].includes(input.operation) && (!absolute(input.request_file) || !HASH.test(input.request_sha256 ?? ''))) refuse('Plan, differences and apply need the exact made request file and its SHA256.');
  if (input.operation === 'apply' && !HASH.test(input.expected_plan_sha256 ?? '')) refuse('Apply needs the reviewed plan SHA256.');
  if (['artifact', 'make'].includes(input.operation) && (input.request_file !== undefined || input.request_sha256 !== undefined || input.expected_plan_sha256 !== undefined)) refuse('Only plan/apply consume a made request.');
  return input;
}

export function candidateOf(input, sha256) {
  if (!HASH.test(sha256 ?? '')) refuse('The actual engine SHA256 is missing.');
  return { engine_commit: input.commit, engine_archive_blake3: input.archive_blake3, engine_binary_blake3: input.binary_blake3, engine_sha256: sha256 };
}

export function runsWithWantedPins(before, input, candidate) {
  const after = structuredClone(before);
  Object.assign(after.engine_build, candidate);
  if (input.review_player_commit !== undefined) {
    const matches = Array.isArray(after.units) ? after.units.filter(unit => unit.unit === 'review-player.service') : [];
    if (matches.length !== 1) refuse('The optional review update needs exactly one existing review-player.service.');
    const unit = matches[0];
    if (!COMMIT.test(unit.workshop_commit ?? '') || unit.repository !== 'https://github.com/Trillion-X/trillion-workshop.git' || unit.program !== 'tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs') refuse('The existing review-player unit is not the declared Workshop player owner.');
    unit.workshop_commit = input.review_player_commit;
  }
  return after;
}

// Bind the existing owner's compare-and-set to the complete rendered row, rather
// than accepting unrelated row changes between a read-only plan and its apply.
// Only the four engine pins and, when asked, the existing review-player pin
// differ. All other edits are the owner's no-op CAS.
export function wantedFromRow(row, input, candidate) {
  if (!object(row.runs?.engine_build) || row.os !== 'linux' || row.arch !== 'x86_64' || row.libc !== 'gnu') refuse('This entry changes an existing Linux x86_64 GNU Docker engine_build only.');
  if (row.name !== input.computer_name) refuse('The row is not the requested computer.');
  for (const field of PINS) if (typeof row.runs.engine_build[field] !== 'string') refuse(`The existing engine_build has no ${field}.`);
  const after = runsWithWantedPins(row.runs, input, candidate);
  return {
    computer: row.name, workshop_commit: input.workshop_commit,
    edits: [
      ...ROUTING.filter(key => Object.hasOwn(row, key)).map(at => ({ at, from: row[at], to: row[at] })),
      { at: 'runs', from: structuredClone(row.runs), to: after },
    ],
  };
}

export function checkMadeRequest(request, input, candidate) {
  if (!object(request) || Object.keys(request).sort().join() !== ['computer', 'edits', 'workshop_commit'].sort().join() || request.computer !== input.computer_name || request.workshop_commit !== input.workshop_commit || !Array.isArray(request.edits)) refuse('The made request is not this exact computer and renderer.');
  const seen = new Set();
  let before;
  for (const edit of request.edits) {
    if (!object(edit) || Object.keys(edit).sort().join() !== ['at', 'from', 'to'].sort().join() || seen.has(edit.at)) refuse('The made request contains an unsupported or duplicate edit.');
    seen.add(edit.at);
    if (ROUTING.includes(edit.at)) {
      if (!isDeepStrictEqual(edit.from, edit.to)) refuse('Routing and machine fields may only be unchanged compare-and-set edits.');
    } else if (edit.at === 'runs') {
      if (!object(edit.from?.engine_build) || !object(edit.to?.engine_build)) refuse('The made request has no Docker engine snapshot.');
      const expected = runsWithWantedPins(edit.from, input, candidate);
      if (!isDeepStrictEqual(expected, edit.to)) refuse('Only the four verified engine pins and explicitly requested existing review-player pin may change.');
      before = edit.from;
    } else refuse('This entry does not accept other row edits.');
  }
  if (!before || !ROUTING.every(key => seen.has(key))) refuse('The made request lacks the complete existing machine snapshot.');
  const scalar = key => request.edits.find(edit => edit.at === key)?.from;
  if (scalar('name') !== input.computer_name || scalar('os') !== 'linux' || scalar('arch') !== 'x86_64' || scalar('libc') !== 'gnu') refuse('The made request is not the named Linux Docker computer.');
  return request;
}

export function nativeTargets(settings, targetData, actor, home) {
  const reader = settings?.held_value_reader;
  if (!Array.isArray(reader) || !reader.length || reader.some(word => typeof word !== 'string' || !word || word.includes('\0'))) refuse('The person has no configured native held-value reader.');
  if (!object(targetData?.machines) || !Object.keys(targetData.machines).length) refuse('The existing target DATA names no machines.');
  const machines = {};
  for (const [address, machine] of Object.entries(targetData.machines)) {
    if (!object(machine) || Object.keys(machine).some(key => key !== 'ssh') || !object(machine.ssh) || Object.keys(machine.ssh).sort().join() !== ['identity_file', 'known_hosts'].sort().join()) refuse('Native engine target DATA contains unsupported machine fields.');
    const ssh = {};
    for (const key of ['identity_file', 'known_hosts']) {
      const value = machine.ssh[key];
      if (typeof value !== 'string' || !absolute(value.replaceAll('{home}', home))) refuse('SSH DATA must name existing absolute identity and known-hosts paths.');
      ssh[key] = value;
    }
    machines[address] = { ssh };
  }
  // Any historical applied_by/reader/SQL argv in the target file is not used.
  // The caller cannot supply an executable: the reader is this person's live config.
  return { machines, held_value_reader: [...reader.map(word => word.replaceAll('{home}', home)), 'read'], row_connection_name: CONNECTION, applied_by: actor };
}

export function planProjection(receipt) {
  if (!object(receipt) || receipt.plan !== true || receipt.refused) refuse('The native owner did not return a non-refused read-only plan.');
  const plan = {};
  for (const key of ['written', 'restarted', 'removed']) {
    if (!Array.isArray(receipt[key]) || receipt[key].some(value => typeof value !== 'string')) refuse(`The native plan has no exact ${key} list.`);
    plan[key] = [...receipt[key]].sort();
  }
  return plan;
}

function publicOwner(receipt) {
  if (!object(receipt)) return null;
  const copy = { ...receipt };
  // The owner keeps the complete row and every native command in its own logs.
  // Returning its full no-op CAS row here would repeat megabytes of unrelated DATA.
  delete copy.changes;
  return copy;
}

export function ownerCompleted(applied, input) {
  const value = applied?.receipt, probe = value?.probe;
  return applied?.exit === 0 && object(value) && value.computer === input.computer_name &&
    value.workshop_commit === input.workshop_commit && value.apply_exit === 0 &&
    typeof value.row_written === 'boolean' && !value.apply_outcome && !value.probe_outcome &&
    object(probe) && Number.isSafeInteger(probe.sent) && probe.sent > 0 &&
    ['ok', 'failed', 'retried', 'slow'].every(key => Number.isSafeInteger(probe[key]) && probe[key] >= 0) &&
    probe.ok + probe.failed <= probe.sent && typeof value.log_folder === 'string';
}

export async function runNativeEngine(raw, deps) {
  const input = checkInput(raw);
  const artifact = await deps.verifyArtifact(input);
  const candidate = candidateOf(input, artifact.binary_sha256);
  if (input.operation === 'artifact') return { protocol: ID, operation: input.operation, submitted: false, artifact, candidate };
  const session = await deps.prepare(input);
  if (input.operation === 'make') {
    const row = await session.readRow(input.computer_name);
    const wanted = wantedFromRow(row, input, candidate);
    const made = await session.owner('make', wanted);
    if (made.exit !== 0 || !object(made.receipt)) return { protocol: ID, operation: 'make', submitted: false, outcome: 'native-make-refused', owner: publicOwner(made.receipt), exit: made.exit, logs: made.logs };
    checkMadeRequest(made.receipt, input, candidate);
    const kept = await session.keepRequest(made.receipt);
    return { protocol: ID, operation: 'make', submitted: false, candidate, artifact, ...(input.review_player_commit && { review_player_commit: input.review_player_commit }), ...kept, row_last_render: row.runs.rendered_from_workshop, computer: row.name, workshop_commit: input.workshop_commit };
  }
  const requestBytes = await deps.readRequest(input.request_file);
  if (digest(requestBytes) !== input.request_sha256) refuse('The made request bytes changed; make and review it again.');
  const request = checkMadeRequest(JSON.parse(requestBytes), input, candidate);
  if (input.operation === 'differences') {
    const read = await session.owner('differences', request);
    if (read.exit !== 0 || read.receipt?.read_only !== true || read.receipt?.operation !== 'differences' || !Array.isArray(read.receipt?.differences)) return { protocol: ID, operation: 'differences', submitted: false, outcome: 'native-differences-unconfirmed', owner: publicOwner(read.receipt), exit: read.exit, logs: read.logs };
    return { protocol: ID, operation: 'differences', submitted: false, candidate, request_sha256: input.request_sha256, owner: publicOwner(read.receipt), logs: read.logs };
  }
  const planned = await session.owner('plan', request);
  if (planned.exit !== 0) return { protocol: ID, operation: input.operation, submitted: false, outcome: 'native-plan-refused', owner: publicOwner(planned.receipt), exit: planned.exit, logs: planned.logs };
  const projection = planProjection(planned.receipt), planSha = digest(json(projection));
  if (input.operation === 'plan') return { protocol: ID, operation: 'plan', submitted: false, candidate, ...(input.review_player_commit && { review_player_commit: input.review_player_commit }), plan: projection, plan_sha256: planSha, owner: publicOwner(planned.receipt), logs: planned.logs };
  if (planSha !== input.expected_plan_sha256) return { protocol: ID, operation: 'apply', submitted: false, outcome: 'plan-changed', plan: projection, plan_sha256: planSha, logs: planned.logs };
  // This invokes the one existing owner. Its advisory hold, row CAS, native probe,
  // apply receipt and uncertain-outcome behavior remain solely that owner's.
  let applied;
  try { applied = await session.owner('apply', request); }
  catch { return { protocol: ID, operation: 'apply', submitted: null, outcome: 'owner-needs-readback', request_file: input.request_file, request_sha256: input.request_sha256, plan_sha256: planSha }; }
  return { protocol: ID, operation: 'apply', submitted: true, outcome: ownerCompleted(applied, input) ? 'owner-completed' : 'owner-needs-readback', exit: applied.exit, owner: publicOwner(applied.receipt), logs: applied.logs, request_sha256: input.request_sha256, plan_sha256: planSha };
}

export async function nativeOwner(source, folder, targets, connection, operation, request) {
  const prefix = `${operation}-${Date.now()}`;
  const targetPath = join(folder, `${prefix}-targets.json`), requestPath = join(folder, `${prefix}-request.json`);
  const outPath = join(folder, `${prefix}.out`), errPath = join(folder, `${prefix}.err`);
  await writeFile(targetPath, json(targets), { mode: 0o600 });
  await writeFile(requestPath, json(request), { mode: 0o600 });
  const args = [join(source, 'tools/start-a-computer/do-work/apply-a-computer-row.mjs'), ...(operation === 'apply' ? [] : [`--${operation}`]), '--targets', targetPath, requestPath];
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: source, env: { ...process.env, TMPDIR: folder }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    const out = [], err = []; let bytes = 0, errBytes = 0;
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes <= 64 * 1024 * 1024) out.push(chunk); });
    child.stderr.on('data', chunk => { errBytes += chunk.length; if (errBytes <= 8 * 1024 * 1024) err.push(chunk); });
    child.once('error', reject);
    child.once('close', (exit, signal) => resolve({ exit, signal, out: Buffer.concat(out), err: Buffer.concat(err), truncated: bytes > 64 * 1024 * 1024 }));
    child.stdio[3].on('error', () => {}).end(connection);
  });
  // Never expose the held connection, including in an unexpected child error.
  const publicOut = result.out.toString().replaceAll(connection, '[private connection]');
  await writeFile(outPath, publicOut, { mode: 0o600 });
  await writeFile(errPath, result.err.toString().replaceAll(connection, '[private connection]'), { mode: 0o600 });
  let receipt;
  if (!result.truncated) { try { receipt = JSON.parse(publicOut); } catch { /* Unknown is not success. */ } }
  return { exit: result.exit, signal: result.signal, receipt, logs: { stdout: outPath, stderr: errPath, transport_truncated: result.truncated } };
}

// The engine binds task.kept_folder to this row's account-owned persistent folder.
// A tool's TMPDIR is transient, so neither made requests nor owner recovery logs belong there.
export async function nativeSessionFolder(keptFolder) {
  if (!absolute(keptFolder)) refuse('The engine did not supply this tool\'s kept folder.');
  const parent = await realpath(keptFolder);
  return realpath(await mkdtemp(join(parent, 'native-engine-build-')));
}

export async function keepNativeRequest(folder, request) {
  const bytes = json(request), path = join(folder, 'made-request.json');
  await writeFile(path, bytes, { mode: 0o600 });
  return { request_file: path, request_sha256: digest(bytes) };
}

export function realDependencies(source, home = userInfo().homedir, keptFolder) {
  if (!absolute(source)) refuse('The installed Workshop source tree was not supplied by the tool owner.');
  return {
    readRequest: path => readFile(path),
    async verifyArtifact(input) {
      const folder = await realpath(input.artifact_folder);
      const archive = join(folder, 'trillion-x86_64-unknown-linux-gnu.tar.xz');
      const binary = join(folder, 'out/trillion-x86_64-unknown-linux-gnu/trillion');
      const hash = async path => (await exec('b3sum', ['--no-names', path], { maxBuffer: 4096 })).stdout.trim();
      const archiveHash = await hash(archive), binaryHash = await hash(binary);
      if (archiveHash !== input.archive_blake3 || binaryHash !== input.binary_blake3) refuse('The native archive or binary differs from the kept identities.');
      const bytes = await readFile(binary);
      const { embeddedCommitProblem } = await import(pathToFileURL(join(source, 'tools/build-a-linux-engine-archive/do-work/build-engine-archive.mjs')).href);
      const problem = embeddedCommitProblem(bytes, input.commit);
      if (problem) refuse(problem);
      return { commit: input.commit, folder, archive_blake3: archiveHash, binary_blake3: binaryHash, binary_sha256: digest(bytes) };
    },
    async prepare(input) {
      const folder = await nativeSessionFolder(keptFolder);
      const { settingsPath } = await import(pathToFileURL(join(source, 'tools/run-sql-in-my-database/do-work/sql-reader.mjs')).href);
      const settings = JSON.parse(await readFile(settingsPath(home), 'utf8'));
      const targetData = JSON.parse(await readFile(input.targets_file, 'utf8'));
      const targets = nativeTargets(settings, targetData, input.actor, home);
      let connection;
      try {
        connection = (await exec(targets.held_value_reader[0], [...targets.held_value_reader.slice(1), CONNECTION], { maxBuffer: 65536 })).stdout.trim();
      } catch { refuse('The configured native reader could not hand the row owner its connection. No row operation ran.'); }
      if (!connection) refuse('The native row connection was empty.');
      const { sqlBy, sqlRowStore } = await import(pathToFileURL(join(source, 'tools/start-a-computer/do-work/apply-a-computer-row.mjs')).href);
      const store = sqlRowStore(sqlBy([process.execPath, join(source, 'tools/run-sql-in-my-database/do-work/run-sql.mjs')], connection, CONNECTION));
      return {
        readRow: async name => (await store.read(name)).computer,
        owner: (operation, request) => nativeOwner(source, folder, targets, connection, operation, request),
        keepRequest: request => keepNativeRequest(folder, request),
      };
    },
  };
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => '') === await realpath(new URL(import.meta.url))) {
  try {
    let text = '';
    for await (const chunk of process.stdin) { text += chunk; if (text.length > 1024 * 1024) refuse('The input is too large.'); }
    const result = await runNativeEngine(JSON.parse(text), realDependencies(process.env.WORKSHOP_SOURCE, userInfo().homedir, process.argv[2]));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ protocol: ID, outcome: 'refused-or-unconfirmed', submitted: null, error: String(error.message).slice(0,1200) }) + '\n');
    process.exitCode = 1;
  }
}
