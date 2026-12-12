import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeHashCodeHexFromBytes, makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { engineScopeForEdit } from '../do-work/start-a-computer.mjs';
import { createWorker, requestIdentity, sshRunner } from '../do-work/contained-ssh-worker.mjs';

const renderer = 'cd412189c5a1a2720305752170beaf90f79e57fe', baseline = 'b'.repeat(40), old = 'a'.repeat(40), next = 'c'.repeat(40);
const sourceIdentity = `1f:${'3'.repeat(64)}`, oldHash = '1'.repeat(64), bytes = Buffer.from('synthetic prebuilt executable\n'), artifactIdentity = makeHashCodeHexFromBytes(bytes);
const publicScope = { kind: 'engine-slot', unit: 'engine.service', incumbent: { unit: 'engine-a.service', pid: 21, invocation: 'a'.repeat(32) } };
function snapshots() {
  const before = { _what: 'Synthetic computer.', name: 'example-box', address: '192.0.2.7', os: 'linux', arch: 'x86_64', runs: { rendered_from_workshop: baseline, units: [
    { unit: 'engine.service', template: 'tools/keep-an-engine-on-a-computer/serve-computer.service', user: 'engine', builds: '/srv/engine/builds', program: 'engine',
      source: { commit: old, prebuilt: { blake3: oldHash } }, slots: { a: { health_listen: '127.0.0.1:8001' }, b: { health_listen: '127.0.0.1:8002' } }, settings: { doors: [{ accepts_hosts: ['engine.example.test'] }] } },
  ] } };
  const after = structuredClone(before); after.runs.units[0].source = { commit: next, prebuilt: { blake3: artifactIdentity.slice(3) } };
  return { before, after, site_setting: null };
}
const makeRequest = snapshot => ({ machine: { address: snapshot.after.address }, computer_row: structuredClone(snapshot.after), scope: engineScopeForEdit(snapshot.before, snapshot.after, publicScope) });

function world(t, { gate = true, inspection = false, forged = false, stale = false, expiresWhileVerifying = false } = {}) {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'contained-worker-test-')); t.after(() => rmSync(folder, { recursive: true, force: true }));
  const tree = join(folder, 'tree'), entry = join(tree, 'tools/start-a-computer/do-work/start-a-computer.mjs'); mkdirSync(dirname(entry), { recursive: true });
  const canonical = new URL('../do-work/start-a-computer.mjs', import.meta.url).href, slots = new URL('../do-work/render-what-a-computer-runs.mjs', import.meta.url).href;
  // The approved renderer boundary is injected by trusted test code. The actual
  // canonical row/scope/hydration functions still reject arbitrary row changes.
  writeFileSync(entry, `import { readFileSync } from 'node:fs';
export { readEngineScope, readEngineInspectionScope, engineScopeForEdit, engineScopeSiteFile, sourceOf, readRequest, computerRowApplyExit, computerRowApplyReceipt, computerRowApplyFailure } from ${JSON.stringify(canonical)};
export const ROW_APPLY_RESULT_PROTOCOL=1,ROW_ENGINE_SCOPE_PROTOCOL=1,ROW_ENGINE_PREBUILT_PROTOCOL=1;
const proof = request => ({protocol:1,incumbent:{...request.scope.incumbent,commit:request.scope.rollback.commit,blake3:request.scope.rollback.prebuilt.blake3},candidate:{unit:'engine-b.service',pid:0,invocation:'00000000000000000000000000000000',commit:request.computer_row.runs.units[0].source.commit,blake3:request.computer_row.runs.units[0].source.prebuilt.blake3},previous_selection:null});
export async function prepareScopedEngine(request,{run,store}) { const hash=request.computer_row.runs.units[0].source.prebuilt.blake3; if(readFileSync(store+'/'+hash,'utf8')!==${JSON.stringify(bytes.toString())})throw new Error('artifact missing from canonical store'); await run(request.machine,'fixed-prepare'); return proof(request); }
export async function checkScopedEngine(request,{run}) { await run(request.machine,'fixed-read'); const p=proof(request);return {incumbent:p.incumbent,candidate:p.candidate}; }
export async function applyAComputerRow(request,{run}) { await run(request.machine,'fixed-apply');return {written:[],restarted:[],engine_scope:{unit:request.scope.unit,...proof(request)}}; }
`);
  writeFileSync(join(dirname(entry), 'render-what-a-computer-runs.mjs'), `export { withSlots } from ${JSON.stringify(slots)};\n`);
  const artifact = join(folder, 'artifact'), key = join(folder, 'key'); writeFileSync(artifact, bytes); writeFileSync(key, 'synthetic-key\n');
  const snapshot = snapshots(), canonicalIdentity = makeHashCodeHexFromJson(snapshot.before);
  if (forged) snapshot.before.runs.units[0].files = [{ path: '/etc/shadow', text: 'caller guess' }];
  if (inspection) snapshot.after = structuredClone(snapshot.before);
  const request = inspection ? { machine: { address: snapshot.after.address }, computer_row: structuredClone(snapshot.after),
    scope: { kind: 'engine-slot', unit: publicScope.unit, rollback: snapshot.before.runs.units[0].source } } : makeRequest(snapshot);
  let clock = Date.now();
  const start = { session_id: 'synthetic-deployment-0001', session_deadline_ms: clock + (expiresWhileVerifying ? 5000 : 60000), source_bundle: '/native/source.bundle', source_identity: sourceIdentity,
    renderer_commit: renderer, baseline_commit: baseline, artifact, artifact_identity: artifactIdentity,
    host: { address: '192.0.2.7', ssh_port: 22, admin_user: 'root', host_key: 'ssh-ed25519 AAAA' }, credential_name: 'synthetic-row-connection', ssh_credential_name: 'synthetic-ssh-key',
    computer: 'example-box', holder_nonce: 'd'.repeat(64), before_identity: makeHashCodeHexFromJson(snapshot.before), after_identity: makeHashCodeHexFromJson(snapshot.after),
    request_identity: requestIdentity(request), snapshots: snapshot };
  if (inspection) { delete start.artifact; delete start.artifact_identity; delete start.holder_nonce; }
  const observations = [], commands = [];
  const door = { run: async (tool, input, options) => {
    observations.push({ tool, input, options });
    if (expiresWhileVerifying) { assert.equal(input.deadline_ms, start.session_deadline_ms); clock = start.session_deadline_ms + 1; }
    if (input.operation === 'snapshot') {
      assert.equal(tool, 'tool:verify-a-computer-row-hold'); assert.equal(Object.hasOwn(input, 'holder_nonce'), false);
      assert.equal(input.site_identity, makeHashCodeHexFromJson(null));
      return { read_only: true, row_matches: gate && !stale && input.row_identity === canonicalIdentity, checked_at: new Date(expiresWhileVerifying ? clock : Date.now()).toISOString() };
    }
    const wanted = commands.includes('fixed-read') && input.row_identity === start.after_identity ? start.after_identity : start.before_identity;
    assert.equal(tool, 'tool:verify-a-computer-row-hold'); assert.equal(input.site_identity, makeHashCodeHexFromJson(null));
    assert.ok([start.before_identity, start.after_identity].includes(input.row_identity));
    return { held: gate, row_matches: gate && input.row_identity === wanted, checked_at: new Date(expiresWhileVerifying ? clock : Date.now()).toISOString() };
  } };
  const loadSource = async () => ({ folder, archive: async (_pin, destination) => { assert.equal(destination, join(folder, 'renderer')); await import('node:fs').then(fs => fs.symlinkSync(tree, destination, 'dir')); } });
  const runFactory = (_host, actualKey, _known, options) => {
    assert.equal(actualKey, key);
    assert.equal(options.deadline, start.session_deadline_ms); assert.equal(typeof options.now, 'function');
    return async (_machine, command) => {
      await options.before(); commands.push(command);
      if (inspection) {
        const unit = /'([^']+\.service)'$/.exec(command)?.[1];
        if (command.startsWith('systemctl show ') && unit) {
          const active = unit === 'engine-a.service';
          return Object.entries({ Id: unit, LoadState: 'loaded', ActiveState: active ? 'active' : 'inactive', SubState: active ? 'running' : 'dead',
            UnitFileState: active ? 'enabled' : 'disabled', MainPID: active ? 21 : 0, InvocationID: active ? 'a'.repeat(32) : '', NeedDaemonReload: 'no', Job: 0 })
            .map(([key, value]) => `${key}=${value}`).join('\n');
        }
        if (command.startsWith('readlink -- ')) return old;
        if (command.startsWith('test -x ') && command.includes('b3sum')) return oldHash;
        if (command === 'readlink -f -- /proc/21/exe') return `/srv/engine/builds/${old}/engine`;
        assert.fail(`unexpected inspection command: ${command}`);
      }
      return '';
    };
  };
  const worker = createWorker(start, { keyFile: key, door, loadSource, runFactory, now: () => expiresWhileVerifying ? clock : Date.now() });
  const call = (phase, call_id, change = {}) => ({ ...start, source_bundle: sourceIdentity, ...(start.artifact && { artifact: artifactIdentity }), phase, call_id, request, ...change });
  return { start, request, worker, call, commands, observations };
}

test('direct inspection proves the current canonical snapshot before every host read without claiming a hold', async t => {
  const w = world(t, { inspection: true }), result = await w.worker(w.call('inspect', 'inspect'));
  assert.equal(result.matches, true); assert.equal(result.incumbent.pid, 21);
  assert.equal(w.observations.length, w.commands.length); assert.ok(w.observations.every(x => x.input.operation === 'snapshot'));
  assert.equal(new Set(w.observations.map(x => x.options.key)).size, w.observations.length);
});

test('caller-consistent forged file paths and stale direct-helper snapshots are refused before SSH', async t => {
  for (const option of [{ forged: true }, { stale: true }]) await t.test(JSON.stringify(option), async t => {
    const w = world(t, { inspection: true, ...option });
    assert.equal(w.start.before_identity, makeHashCodeHexFromJson(w.start.snapshots.before));
    assert.equal(w.start.after_identity, makeHashCodeHexFromJson(w.start.snapshots.after));
    await assert.rejects(w.worker(w.call('inspect', 'inspect')), /current canonical row snapshot/);
    assert.equal(w.commands.length, 0); assert.equal(w.observations.length, 1);
  });
});

test('a fresh otherwise-valid proof returned after the absolute session deadline never launches SSH', async t => {
  for (const inspection of [true, false]) await t.test(inspection ? 'snapshot' : 'hold', async t => {
    const w = world(t, { inspection, expiresWhileVerifying: true });
    await assert.rejects(w.worker(w.call(inspection ? 'inspect' : 'prepare', 'deadline')), /deadline passed while verifying/);
    assert.equal(w.commands.length, 0); assert.equal(w.observations.length, 1);
    assert.equal(w.observations[0].input.deadline_ms, w.start.session_deadline_ms);
  });
});

test('the real runner rechecks the absolute deadline after the proof hook continuation and before spawn', async () => {
  let clock = 9, spawned = 0;
  const run = sshRunner({ address: '192.0.2.7', ssh_port: 22, admin_user: 'root', host_key: 'ssh-ed25519 AAAA' }, '/synthetic/key', '/synthetic/known_hosts', {
    proxy: null, deadline: 10, now: () => clock,
    before: async () => { assert.ok(clock < 10); queueMicrotask(() => { clock = 11; }); },
    spawnImpl: () => { spawned++; assert.fail('expired runner spawned SSH'); },
  });
  await assert.rejects(run({ address: '192.0.2.7' }, 'fixed-read'), /deadline passed before SSH could launch/);
  assert.equal(spawned, 0);
});

test('each phase command proves the live row hold afresh, with row identity switched only for apply', async t => {
  const w = world(t), preparation = await w.worker(w.call('prepare', 'prepare'));
  const request = { ...w.request, prebuilt_preparation: preparation };
  await w.worker(w.call('preflight', 'preflight', { request }));
  const answer = await w.worker(w.call('apply', 'apply', { request }));
  assert.equal(answer.exit, 0); assert.deepEqual(w.commands, ['fixed-prepare', 'fixed-read', 'fixed-apply']);
  assert.deepEqual(w.observations.map(x => x.input.row_identity), [w.start.before_identity, w.start.before_identity, w.start.after_identity]);
  assert.equal(new Set(w.observations.map(x => x.options.key)).size, 3);
});

test('an absent live hold causes no SSH command and the same failed phase is never replayed', async t => {
  const w = world(t, { gate: false }), call = w.call('prepare', 'prepare');
  await assert.rejects(w.worker(call), /live row hold/); await assert.rejects(w.worker(call), /live row hold/);
  assert.equal(w.commands.length, 0); assert.equal(w.observations.length, 1);
});

test('a successful phase replay returns its first receipt, but its call key cannot authorize changed arguments', async t => {
  const w = world(t), call = w.call('prepare', 'prepare'), first = await w.worker(call);
  assert.deepEqual(await w.worker(call), first); assert.equal(w.commands.length, 1);
  await assert.rejects(w.worker({ ...call, phase: 'apply' }), /already used/); assert.equal(w.commands.length, 1);
});

test('later phases must retain the actual preparation receipt, not a caller-authored or missing substitute', async t => {
  const w = world(t), preparation = await w.worker(w.call('prepare', 'prepare'));
  await assert.rejects(w.worker(w.call('preflight', 'missing')), /exact preparation/);
  const changed = { ...preparation, previous_selection: { commit: 'e'.repeat(40), blake3: '4'.repeat(64) } };
  await assert.rejects(w.worker(w.call('preflight', 'changed', { request: { ...w.request, prebuilt_preparation: changed } })), /exact preparation/);
  assert.deepEqual(w.commands, ['fixed-prepare']);
});

test('a replacement process cannot execute apply without its own preparation and successful preflight', async t => {
  const w = world(t); await assert.rejects(w.worker(w.call('apply', 'apply')), /successful preparation and preflight/);
  assert.equal(w.commands.length, 0); assert.equal(w.observations.length, 0);
});

test('a caller cannot substitute another hydrated row, baseline, host, command or account context', async t => {
  const w = world(t);
  const request = structuredClone(w.request); request.computer_row.runs.units[0].builds = '/srv/other/builds';
  await assert.rejects(w.worker(w.call('prepare', 'forged-row', { request })), /bound owner request/);
  await assert.rejects(w.worker(w.call('prepare', 'forged-baseline', { baseline_commit: old })), /cannot change baseline_commit/);
  await assert.rejects(w.worker(w.call('prepare', 'forged-host', { host: { ...w.start.host, address: '192.0.2.8' } })), /cannot change host/);
  for (const key of ['command', 'context', 'admission']) await assert.rejects(w.worker(w.call('prepare', 'forged-'+key, { [key]: 'unexpected' })), /unsupported fields/);
  assert.equal(w.commands.length, 0); assert.equal(w.observations.length, 0);
});

test('a restarted session cannot reset its original absolute deadline', async t => {
  const w = world(t), expired = { ...w.start, session_deadline_ms: Date.now() - 1 };
  const worker = createWorker(expired, { loadSource: () => { throw new Error('source must not be read'); } });
  await assert.rejects(worker({ ...w.call('prepare', 'late'), session_deadline_ms: expired.session_deadline_ms }), /deadline/);
});
