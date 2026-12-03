// The existing Node executable supplies portable process-lifetime SQLite exclusion for exact-byte JSON/CAS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import settings from '../do-work/command.json' with { type: 'json' };
import { stateOf } from '../do-work/command.mjs';

const moduleURL = new URL('../do-work/command.mjs', import.meta.url).href;
const helperURL = new URL('../do-work/local-state-transaction.mjs', import.meta.url).href;
const home = () => tempFolder(join(tmpdir(), 'command-state-'));
const folder = dir => join(dir, settings.state_folder.replace(/^~\//, ''));
const file = (dir, name = settings.direct_calls.until_file) => join(folder(dir), name);
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const pause = ms => new Promise(done => setTimeout(done, ms));
async function appeared(path) {
  for (let n = 0; n < 1000; n++) { if (existsSync(path)) return; await pause(10); }
  throw new Error('isolated worker did not reach its expected boundary');
}

const worker = `
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const [url, helperURL, home, mode, arg, policy] = process.argv.slice(1);
if (mode === 'crash-before-state') {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { if (to.endsWith('/run-untils.json')) process.kill(process.pid, 'SIGKILL'); return rename(from, to); };
}
if (mode === 'lost-reply' || mode === 'failed-provider') {
  const spawn = cp.spawnSync;
  cp.spawnSync = (program, args, options) => {
    if (mode === 'failed-provider') return { status: 4, stdout: '{"ok":false,"code":"transaction-failed"}', stderr: 'PRIVATE-DO-NOT-FORWARD' };
    const result = spawn(program, args, options);
    if (result.status !== 0) throw Error('stand-in helper did not publish');
    fs.writeFileSync(home + '/transport-check', JSON.stringify({ existingNode: program === process.execPath, flag: args[0], noValuesInArgv: !args.join(' ').includes('PRIVATE-STATE'), inputUsed: typeof options.input === 'string' }));
    return { status: null, signal: 'SIGKILL', stdout: '', stderr: 'PRIVATE-DO-NOT-FORWARD' };
  };
}
let conflicts = 0;
if (mode === 'forced-conflicts') {
  const spawn = cp.spawnSync;
  cp.spawnSync = (program, args, options) => {
    const request = JSON.parse(options.input), value = JSON.parse(fs.readFileSync(request.file));
    value['peer-' + ++conflicts] = conflicts; fs.writeFileSync(request.file, JSON.stringify(value));
    return spawn(program, args, options);
  };
}
syncBuiltinESMExports();
const { stateOf } = await import(url);
const { default: rules } = await import(new URL('command.json', url), { with: { type: 'json' } });
const actualRules = { ...rules, local_state: { ...rules.local_state, ...JSON.parse(policy) } };
const state = stateOf({ home, rules: actualRules });
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
process.send?.('ready');
await new Promise(done => process.once('message', done));
let result;
if (mode === 'same') result = state.untilOf('one-key', () => { fs.appendFileSync(home + '/candidate-factories', arg + '\\n'); sleep(80); return Number(arg); });
if (mode === 'many') { for (let i = 0; i < 8; i++) state.untilOf(arg + '-' + i, () => Number(arg) * 100 + i); result = 'done'; }
if (mode === 'holds') {
  for (let i = 0; i < 8; i++) { state.hold('agent-' + arg, { id: 'new-' + i, title: 'title ' + i }); state.letGo('old', 'remove-' + arg + '-' + i); }
  result = 'done';
}
if (mode === 'block' || mode.startsWith('crash-')) {
  const { exchangeLocalState } = await import(helperURL);
  const path = home + '/' + rules.state_folder.replace(/^~\\//, '') + '/' + rules.direct_calls.until_file;
  fs.mkdirSync(home + '/' + rules.state_folder.replace(/^~\\//, ''), { recursive: true, mode: 448 });
  const expected = fs.existsSync(path) ? fs.readFileSync(path) : null;
  const value = expected === null ? {} : JSON.parse(expected);
  value[mode === 'block' ? 'blocked' : 'crash-key'] = mode === 'block' ? 111 : 700;
  result = exchangeLocalState({ file: path, expected: expected?.toString('base64') ?? null,
    replacement: Buffer.from(JSON.stringify(value)).toString('base64'), max_bytes: actualRules.local_state.max_bytes,
    writer_wait_ms: actualRules.local_state.writer_wait_ms }, {
    afterLock: () => {
      if (mode === 'crash-after-lock') process.kill(process.pid, 'SIGKILL');
      if (mode === 'block') { fs.writeFileSync(home + '/entered', 'ready'); while (!fs.existsSync(home + '/release')) sleep(10); }
    },
    afterPublish: () => { if (mode === 'crash-after-state') process.kill(process.pid, 'SIGKILL'); },
  });
}
if (mode === 'independent') {
  state.keepConnection({ fake: arg }); state.keepSite('https://test.example'); state.keepTasksStore('fake-connection'); state.keepMade({ fake: arg }); result = 'independent';
}
if (mode === 'lost-reply' || mode === 'failed-provider') {
  try { state.keepConnection({ fake: 'PRIVATE-STATE' }); result = 'bad'; }
  catch (error) { result = { refused: true, words: error.message, status: error.status }; }
}
if (mode === 'helper-inspect') {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(arg); result = db.prepare('SELECT name FROM sqlite_schema').all(); db.close();
}
if (mode === 'helper-cas-control') {
  const { exchangeLocalState } = await import(helperURL);
  const current = fs.readFileSync(arg), sameValueDifferentBytes = Buffer.from(JSON.stringify(JSON.parse(current)));
  const replacement = Buffer.from('{"after":true}');
  const request = { file: arg, expected: sameValueDifferentBytes.toString('base64'), replacement: replacement.toString('base64'), max_bytes: actualRules.local_state.max_bytes, writer_wait_ms: actualRules.local_state.writer_wait_ms };
  result = [exchangeLocalState(request)];
  if (!fs.readFileSync(arg).equals(current)) throw Error('failed comparison changed state');
  result.push(exchangeLocalState({ ...request, expected: current.toString('base64') }));
  result.push(exchangeLocalState({ ...request, expected: current.toString('base64') }));
  if (!fs.readFileSync(arg).equals(replacement)) throw Error('exact replacement missing');
}
if (mode === 'forced-conflicts') {
  try { state.untilOf('own', () => 777); result = 'bad'; }
  catch (error) { result = { conflicts, words: error.message }; }
}
process.stdout.write(JSON.stringify(result ?? null)); process.disconnect?.();
`;

async function launch(dir, mode, arg = '', policy = {}) {
  const child = spawn(process.execPath, ['--experimental-sqlite', '--input-type=module', '-e', worker, moduleURL, helperURL, dir, mode, String(arg), JSON.stringify(policy)], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
  const ended = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal, stdout, stderr })); });
  await new Promise((resolve, reject) => { child.once('message', resolve); child.once('error', reject); child.once('exit', code => { if (code) reject(new Error(stderr)); }); });
  return { child, ended, go: () => child.send('go') };
}
async function together(dir, mode, count) {
  const workers = await Promise.all(Array.from({ length: count }, (_, n) => launch(dir, mode, n + 1)));
  workers.forEach(w => w.go()); const results = await Promise.all(workers.map(w => w.ended));
  for (const r of results) assert.equal(r.code, 0, r.stderr);
  return results.map(r => JSON.parse(r.stdout));
}

test('concurrent same-key pure proposals agree on the one stored deadline; cached retry does not call factory', async () => {
  const dir = home(), answers = await together(dir, 'same', 8);
  assert.equal(new Set(answers).size, 1); assert.equal(json(file(dir))['one-key'], answers[0]);
  assert.equal(stateOf({ home: dir }).untilOf('one-key', () => { throw Error('must not mint again'); }), answers[0]);
  assert.ok(readFileSync(join(dir, 'candidate-factories'), 'utf8').trim().split('\n').length > 1, 'concurrent pure proposals may be discarded; side-effect once is NOT promised');
});

test('independent deadline keys survive concurrent exact-byte CAS conflicts', async () => {
  const dir = home(); await together(dir, 'many', 6); const kept = json(file(dir)); assert.equal(Object.keys(kept).length, 48);
  for (let who = 1; who <= 6; who++) for (let n = 0; n < 8; n++) assert.equal(kept[`${who}-${n}`], who * 100 + n);
});

test('concurrent hold and letGo preserve other agents and legacy metadata, without resurrecting released holds', async () => {
  const dir = home(), state = stateOf({ home: dir }); state.hold('sentinel', { id: 'keep', title: 'untouched' });
  const held = { ...state.held(), 'legacy old': true };
  for (let who = 1; who <= 4; who++) for (let n = 0; n < 8; n++) held[`old remove-${who}-${n}`] = 'legacy';
  writeFileSync(file(dir, settings.held_file), JSON.stringify({ held, legacy_metadata: 'keep' })); await together(dir, 'holds', 4);
  assert.deepEqual(state.held(), { 'sentinel keep': { said: 'untouched' }, 'legacy old': true,
    ...Object.fromEntries(Array.from({ length: 4 }, (_, who) => Array.from({ length: 8 }, (_, n) => [`agent-${who + 1} new-${n}`, { said: `title ${n}` }])).flat()) });
  assert.equal(json(file(dir, settings.held_file)).legacy_metadata, 'keep');
});

test('a live SQLite holder is not stolen; cached reads and separate connection/sign-in files remain independent', async () => {
  const dir = home(); stateOf({ home: dir }).untilOf('retained', () => 123);
  const blocked = await launch(dir, 'block'); blocked.go();
  try {
    await appeared(join(dir, 'entered'));
    const waiting = await launch(dir, 'same', 222); waiting.go();
    const independent = await launch(dir, 'independent', 'fake-only'); independent.go(); const r = await independent.ended; assert.equal(r.code, 0, r.stderr);
    const state = stateOf({ home: dir }); assert.deepEqual(state.connection(), { fake: 'fake-only' }); assert.equal(state.site(), 'https://test.example');
    assert.equal(state.tasksStore(), 'fake-connection'); assert.deepEqual(state.madeKey(), { fake: 'fake-only' });
    assert.deepEqual(json(file(dir)), { retained: 123 }); assert.equal(state.untilOf('retained', () => { throw Error('must not wait'); }), 123);
    writeFileSync(join(dir, 'release'), 'go'); assert.equal((await blocked.ended).code, 0);
    const result = await waiting.ended; assert.equal(result.code, 0, result.stderr); assert.equal(json(file(dir)).blocked, 111); assert.equal(json(file(dir))['one-key'], 222);
  } finally { blocked.child.kill(); }
});

for (const mode of ['crash-after-lock', 'crash-before-state', 'crash-after-state']) test(`${mode}: kernel releases helper exclusion; only published JSON survives`, async () => {
  const dir = home(), child = await launch(dir, mode); child.go(); const r = await child.ended; assert.equal(r.signal, 'SIGKILL');
  const state = stateOf({ home: dir }); assert.equal(state.untilOf('crash-key', () => 900), mode === 'crash-after-state' ? 700 : 900);
  assert.equal(existsSync(`${file(dir)}.new`), false); assert.equal(existsSync(`${file(dir)}.writers`), false);
});

test('legacy JSON, prototype-named keys, private modes and finite retention survive', () => {
  const dir = home(), rules = { ...settings, direct_calls: { ...settings.direct_calls, until_most: 3 } }, state = stateOf({ home: dir, rules });
  mkdirSync(folder(dir), { recursive: true, mode: 0o755 }); writeFileSync(file(dir), '{ "legacy-key" : 123 }', { mode: 0o644 });
  writeFileSync(`${file(dir)}.new`, '{"uncommitted":999}'); assert.equal(state.untilOf('legacy-key', () => 456), 123);
  assert.equal(state.untilOf('__proto__', () => 500), 500); assert.equal(state.untilOf('__proto__', () => 600), 500);
  for (let n = 0; n < 4; n++) state.untilOf('bounded-' + n, () => n);
  assert.deepEqual(Object.keys(json(file(dir))), ['bounded-1', 'bounded-2', 'bounded-3']); assert.equal(json(file(dir)).uncommitted, undefined);
  // Existing production hold bound remains200; seed the boundary rather than spawning205 helper processes.
  writeFileSync(file(dir, settings.held_file), JSON.stringify({ held: Object.fromEntries(Array.from({ length: 200 }, (_, n) => ['agent task-' + n, true])) }));
  state.hold('agent', { id: 'task-200', title: 'new' }); assert.equal(Object.keys(state.held()).length, 200); assert.equal(state.held()['agent task-0'], undefined);
  assert.equal(statSync(folder(dir)).mode & 0o777, 0o700);
  for (const path of [file(dir), `${file(dir)}.coordination.sqlite`, file(dir, settings.held_file)]) assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('corrupt/type/UTF8 state refuses intact; a failed pure factory performs no helper publication', () => {
  const dir = home(), state = stateOf({ home: dir }); mkdirSync(folder(dir), { recursive: true });
  for (const bad of [Buffer.from('{broken'), Buffer.from('null'), Buffer.from('[]'), Buffer.from('{"key":"wrong"}'), Buffer.from([123, 34, 255, 34, 58, 49, 125])]) {
    writeFileSync(file(dir), bad); assert.throws(() => state.untilOf('key', () => 1), /Local command state/); assert.deepEqual(readFileSync(file(dir)), bad);
  }
  writeFileSync(file(dir), '{}'); assert.throws(() => state.untilOf('key', () => { throw Error('factory failed'); }), /factory failed/); assert.equal(state.untilOf('key', () => 42), 42);
  for (const bad of ['null', '{}', '{"held":[]}']) {
    writeFileSync(file(dir, settings.held_file), bad); assert.throws(() => state.hold('a', { id: 'b' }), /Local command state/);
    assert.throws(() => state.letGo('a', 'b'), /Local command state/); assert.equal(readFileSync(file(dir, settings.held_file), 'utf8'), bad);
  }
});

test('symlinked history/coordination refuses; target bytes remain untouched', () => {
  const dir = home(), state = stateOf({ home: dir }); mkdirSync(folder(dir), { recursive: true });
  const other = home(), target = join(other, 'private.json'); writeFileSync(target, '{"held":{"keep":true}}'); symlinkSync(target, file(dir, settings.held_file));
  assert.throws(() => state.hold('a', { id: 'b' }), /Local command state/); assert.equal(readFileSync(target, 'utf8'), '{"held":{"keep":true}}');
  symlinkSync(target, `${file(dir)}.coordination.sqlite`); assert.throws(() => state.untilOf('new', () => 1), /Local command state/);
  assert.equal(readFileSync(target, 'utf8'), '{"held":{"keep":true}}');
});

test('configured SQLite wait refuses a live holder without timeout takeover', async () => {
  const dir = home(), blocked = await launch(dir, 'block'); blocked.go();
  try {
    await appeared(join(dir, 'entered')); const waiting = await launch(dir, 'same', 222, { writer_wait_ms: 120, helper_timeout_ms: 2000 }); waiting.go();
    const result = await waiting.ended; assert.notEqual(result.code, 0); assert.match(result.stderr, /is busy; its active writer was not replaced/);
    assert.equal(existsSync(file(dir)), false); writeFileSync(join(dir, 'release'), 'go'); assert.equal((await blocked.ended).code, 0);
    assert.equal(stateOf({ home: dir }).untilOf('blocked', () => 999), 111);
  } finally { blocked.child.kill(); }
});

test('corrupt coordination bytes cannot replace state; an immutable cached deadline remains readable', () => {
  const dir = home(), state = stateOf({ home: dir }); mkdirSync(folder(dir), { recursive: true });
  writeFileSync(file(dir), '{"retained":123}'); writeFileSync(`${file(dir)}.coordination.sqlite`, 'not a SQLite database', { mode: 0o600 });
  assert.equal(state.untilOf('retained', () => { throw Error('cached factory'); }), 123);
  assert.throws(() => state.untilOf('new', () => 456), /state transaction/);
  assert.deepEqual(json(file(dir)), { retained: 123 });
  assert.equal(readFileSync(`${file(dir)}.coordination.sqlite`, 'utf8'), 'not a SQLite database');
});

test('parallel simple-state publishers preserve private files and reject oversize intact', async () => {
  const dir = home(); await together(dir, 'independent', 6); const state = stateOf({ home: dir }), before = readFileSync(file(dir, settings.connection.file));
  assert.equal(typeof state.connection().fake, 'string'); assert.throws(() => state.keepConnection({ fake: 'x'.repeat(settings.local_state.max_bytes) }), /byte bound/);
  assert.deepEqual(readFileSync(file(dir, settings.connection.file)), before);
  for (const name of [settings.connection.file, settings.site_file, settings.made_key_file, settings.tasks.store.file]) assert.equal(statSync(file(dir, name)).mode & 0o777, 0o600);
});

test('stale live-PID claims and4096dead claims have no coordination authority; SQLite holds no application rows', async () => {
  const dir = home(), state = stateOf({ home: dir }); assert.equal(state.untilOf('retained', () => 123), 123);
  const claims = `${file(dir)}.writers`; mkdirSync(claims); const stale = join(claims, `${process.pid}.${randomUUID()}.json`);
  writeFileSync(stale, JSON.stringify({ pid: process.pid, ticket: 1 }));
  for (let n = 0; n < 4096; n++) writeFileSync(join(claims, `2147483647.${randomUUID()}.json`), '{"pid":2147483647,"ticket":null}');
  assert.equal(state.untilOf('retained', () => 999), 123); assert.equal(state.untilOf('new-key', () => 456), 456); assert.equal(readdirSync(claims).length, 4097);
  const inspect = await launch(dir, 'helper-inspect', `${file(dir)}.coordination.sqlite`); inspect.go(); const r = await inspect.ended;
  assert.equal(r.code, 0, r.stderr); assert.deepEqual(JSON.parse(r.stdout), []);
});

test('DATA validates actual nondefault byte/wait/helper/retry policy and bounded retention', () => {
  const dir = home(), rules = { ...settings, local_state: { max_bytes: 256, writer_wait_ms: 80, helper_timeout_ms: 2000, cas_attempts: 3 }, direct_calls: { ...settings.direct_calls, until_most: 3 } };
  const state = stateOf({ home: dir, rules }); for (let n = 0; n < 4; n++) state.untilOf('key-' + n, () => n);
  assert.deepEqual(Object.keys(json(file(dir))), ['key-1', 'key-2', 'key-3']); state.keepConnection({ fake: 'short' }); const before = readFileSync(file(dir, settings.connection.file));
  assert.throws(() => state.keepConnection({ fake: 'x'.repeat(rules.local_state.max_bytes) }), /byte bound/); assert.deepEqual(readFileSync(file(dir, settings.connection.file)), before);
  for (const local_state of [null, { ...rules.local_state, max_bytes: 0 }, { ...rules.local_state, writer_wait_ms: NaN }, { ...rules.local_state, helper_timeout_ms: 80 }, { ...rules.local_state, cas_attempts: 0 }])
    assert.throws(() => stateOf({ home: dir, rules: { ...settings, local_state } }), /policy/);
});

test('helper compares exact JSON bytes, rejects stale basis, and has bounded coordination storage', async () => {
  const dir = home(); mkdirSync(folder(dir), { recursive: true }); writeFileSync(file(dir), '{ "before" : true }\n');
  const child = await launch(dir, 'helper-cas-control', file(dir)); child.go(); const result = await child.ended;
  assert.equal(result.code, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout), [{ exchanged: false }, { exchanged: true }, { exchanged: false }]);
  assert.deepEqual(json(file(dir)), { after: true });
  assert.deepEqual(readdirSync(folder(dir)).sort(), [settings.direct_calls.until_file, `${settings.direct_calls.until_file}.coordination.sqlite`].sort());
  assert.ok(statSync(`${file(dir)}.coordination.sqlite`).size <= settings.local_state.max_bytes);
});

test('nondefault CAS retry bound refuses repeated changes without losing peer writes', async () => {
  const dir = home(); mkdirSync(folder(dir), { recursive: true }); writeFileSync(file(dir), '{"retained":123}');
  const child = await launch(dir, 'forced-conflicts', '', { cas_attempts: 2, in_process: false }); child.go(); const result = await child.ended;
  assert.equal(result.code, 0, result.stderr); const answer = JSON.parse(result.stdout);
  assert.equal(answer.conflicts, 2); assert.match(answer.words, /changed too often/);
  assert.deepEqual(json(file(dir)), { retained: 123, 'peer-1': 1, 'peer-2': 2 });
});

for (const mode of ['lost-reply', 'failed-provider']) test(`${mode}: no private data is exposed; an unknown publication is read back on retry`, async () => {
  // The child's transport is what these exercise: a reply lost or a provider failed (local_state.in_process false).
  const dir = home(), child = await launch(dir, mode, '', { in_process: false }); child.go(); const r = await child.ended; assert.equal(r.code, 0, r.stderr);
  const answer = JSON.parse(r.stdout); assert.equal(answer.refused, true); assert.equal(answer.status, 4); assert.doesNotMatch(answer.words, /PRIVATE/);
  if (mode === 'lost-reply') {
    assert.deepEqual(stateOf({ home: dir }).connection(), { fake: 'PRIVATE-STATE' });
    assert.deepEqual(json(join(dir, 'transport-check')), { existingNode: true, flag: '--experimental-sqlite', noValuesInArgv: true, inputUsed: true });
  } else assert.equal(stateOf({ home: dir }).connection(), null);
});

test('measure actual cached and uncached synchronous cost without a performance promise', t => {
  const dir = home(), state = stateOf({ home: dir }), start = performance.now();
  for (let n = 0; n < 5; n++) state.untilOf('measure-' + n, () => n);
  const published = performance.now(); for (let n = 0; n < 100; n++) assert.equal(state.untilOf('measure-0', () => { throw Error('cached factory'); }), 0);
  const end = performance.now(); t.diagnostic(JSON.stringify({ node: process.version, platform: process.platform, uncached_calls: 5, uncached_total_ms: published - start, cached_calls: 100, cached_total_ms: end - published }));
});
