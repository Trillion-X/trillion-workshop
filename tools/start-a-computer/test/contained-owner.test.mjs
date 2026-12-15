import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRequest, readEngineInspectionScope } from '../do-work/start-a-computer.mjs';
import { runContainedOwner, checkedOwnerInput } from '../do-work/contained-row-owner.mjs';
import { connectRowClient, rowStatementQuery } from '../do-work/contained-row-client.mjs';
import { createInspectionCaller } from '../do-work/contained-inspection-call.mjs';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { openBearerDoor } from '../../records-door/read-data/records-door.mjs';

const RENDERER = 'cd412189c5a1a2720305752170beaf90f79e57fe', BASE = 'b'.repeat(40), OLD = 'a'.repeat(40), NEW = 'c'.repeat(40);
const HASH = '1'.repeat(64), NEXT = '2'.repeat(64), FILE = `1f:${'3'.repeat(64)}`;
const scope = { kind: 'engine-slot', unit: 'engine.service', incumbent: { unit: 'engine-a.service', pid: 21, invocation: 'a'.repeat(32) } };
const row = () => ({ _what: 'Synthetic infrastructure computer.', name: 'example-box', address: '192.0.2.7', os: 'linux', arch: 'x86_64', runs: { rendered_from_workshop: BASE, units: [
  { unit: 'engine.service', template: 'tools/keep-an-engine-on-a-computer/serve-computer.service', user: 'engine', builds: '/srv/engine/builds', program: 'engine',
    source: { commit: OLD, prebuilt: { blake3: HASH } }, slots: { a: { health_listen: '127.0.0.1:8001' }, b: { health_listen: '127.0.0.1:8002' } }, settings: { doors: [{ accepts_hosts: ['engine.example.test'] }] } },
  { unit: 'front.service', prepare: 'tools/keep-a-caddy-front-door-on-a-computer/prepare-a-caddy-site.mjs', site: { site_file: 'single-name-front-door', engine_routes: ['tools/keep-an-engine-on-a-computer/caddy-route-engine.caddy'], engine_paths: ['/.well-known/oauth-protected-resource'], pools: { engine: { listen: ['127.0.0.1:8001', '127.0.0.1:8002'] } }, door_host: 'engine.example.test' } },
] } });
const inputOf = operation => ({ operation, credential_name: 'synthetic-row-connection', ssh_credential_name: 'synthetic-host-key',
  host: { ssh_port: 22, admin_user: 'root', host_key: 'ssh-ed25519 AAAA' }, source_bundle: '/native/source.bundle', source_identity: FILE,
  renderer_commit: RENDERER, baseline_commit: BASE,
  ...(operation === 'apply' && { artifact: `1f:${NEXT}`, artifact_identity: `1f:${NEXT}` }),
  request: { computer: 'example-box', workshop_commit: RENDERER, scope, edits: operation === 'inspect' ? [] : [
    { at: 'runs.units[unit=engine.service].source.commit', from: OLD, to: NEW },
    { at: 'runs.units[unit=engine.service].source.prebuilt.blake3', from: HASH, to: NEXT },
  ] } });
const totals = () => ({ started: new Date().toISOString(), stopped: new Date().toISOString(), sent: 4, ok: 4, failed: 0, retried: 0, slow: 0, resource_checked: 4 });
function world(t, { failure, siteChanges = false } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'contained-owner-test-')); t.after(() => rmSync(folder, { recursive: true, force: true }));
  let stored = row(), version = 1, reads = 0; const events = [], calls = [], written = [], routes = [], namedCalls = [];
  const incumbent = { ...scope.incumbent, commit: OLD, blake3: HASH }, candidate = { unit: 'engine-b.service', pid: 0, invocation: '0'.repeat(32), commit: NEW, blake3: NEXT };
  const preparation = { protocol: 1, incumbent, candidate, previous_selection: { commit: OLD, blake3: HASH } };
  const store = { read: async () => { events.push('read'); reads++; return { computer: structuredClone(stored), rowVersion: String(version), siteSetting: siteChanges && reads > 1 ? '{"changed":true}' : null }; },
    write: async (_name, computer) => { events.push('write'); written.push(structuredClone(computer)); stored = structuredClone(computer); version++; return { read_back_equal: true }; } };
  const hold = async (_name, options) => { events.push('hold'); assert.match(options.holder.holder_nonce, /^[0-9a-f]{64}$/); return {
    holder: { since: new Date().toISOString() }, retaken: [], beginEffects: async () => events.push('effects'), check: async () => events.push('check'), release: async () => events.push('release'),
  }; };
  const answerPhase = async (tool, input, { key }) => {
    calls.push({ tool, input: structuredClone(input), key }); events.push(input.phase);
    if (tool === 'tool:measure-an-engine-apply') return input.phase === 'start' ? { started: true, session_id: input.session_id, source_identity: input.source_identity } : totals();
    assert.equal(input.before_identity, makeHashCodeHexFromJson(input.snapshots.before));
    assert.equal(input.after_identity, makeHashCodeHexFromJson(input.snapshots.after));
    assert.equal(input.host.address, stored.address);
    assert.equal(input.source_bundle, FILE, 'a local materialized path never crosses authority boundaries');
    if (input.phase === 'inspect') return { inspected: true, changed: false, matches: true, slots: [] };
    if (input.phase === 'prepare') return preparation;
    if (input.phase === 'preflight') return { incumbent, candidate };
    assert.equal(input.phase, 'apply');
    assert.equal(stored.runs.units[0].source.commit, NEW, 'the actual row CAS precedes remote apply');
    if (failure === 'unknown') return { exit: 1, receipt: null };
    if (failure === 'known') return { exit: 2, receipt: { row_apply_protocol: 1, apply_not_started: true, error: 'synthetic checked refusal', prebuilt_retained: preparation } };
    return { exit: 0, receipt: { row_apply_protocol: 1, written: [], restarted: [], engine_scope: { unit: scope.unit, incumbent,
      candidate: { ...candidate, pid: 22, invocation: 'c'.repeat(32) }, prebuilt_preparation: preparation } } };
  };
  const door = { run: (...args) => { routes.push('ordinary-run'); return answerPhase(...args); } };
  const inspectionCall = createInspectionCaller({ toolsResource: '@tools', callOnce: async (method, envelope, key, address, retryTransport, retryBusy) => {
    routes.push('named-call'); namedCalls.push(structuredClone(envelope));
    assert.equal(method, 'tools:run'); assert.equal(address, '@tools'); assert.equal(retryTransport, false); assert.equal(retryBusy, false);
    assert.equal(envelope.until, envelope.input.session_deadline_ms);
    const value = await answerPhase(envelope.tool, envelope.call.arguments, { key });
    return { tool: envelope.tool, result: { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] } };
  } });
  const source = { isAncestor: async (older, newer) => older === BASE && newer === RENDERER, archive: async (_commit, tree) => { events.push('archive'); mkdirSync(tree, { recursive: true }); } };
  const checkProtocol = async () => ({ ROW_APPLY_RESULT_PROTOCOL: 1, ROW_ENGINE_SCOPE_PROTOCOL: 1, ROW_ENGINE_PREBUILT_PROTOCOL: 1,
    readRequest, readEngineInspectionScope, prepareScopedEngine() { throw new Error('local SSH must never run'); }, checkScopedEngine() { throw new Error('local SSH must never run'); } });
  return { events, calls, written, routes, namedCalls, stored: () => stored, deps: { store, hold, door, inspectionCall, source, checkProtocol, wait: async () => {}, newFolder: () => { const p = join(folder, 'run'); mkdirSync(p, { recursive: true }); return p; } } };
}

test('plan uses the actual canonical dry-run path and performs no hold, archive, preflight, probe, write or SSH', async t => {
  const w = world(t); const answer = await runContainedOwner(inputOf('plan'), w.deps);
  assert.equal(answer.code, 0); assert.equal(answer.dry_run, true);
  assert.equal(answer.changes.length, 2); assert.deepEqual(w.events, ['read']); assert.equal(w.calls.length, 0); assert.equal(w.written.length, 0);
});

test('apply retains canonical hold, preparation, two preflights, CAS, exact receipt and probe order', async t => {
  const w = world(t), answer = await runContainedOwner(inputOf('apply'), w.deps);
  assert.equal(answer.code, 0); assert.equal(answer.row_written, true); assert.equal(answer.probe.resource_checked, 4);
  assert.equal(w.stored().runs.rendered_from_workshop, BASE, 'a scoped release never rewrites the whole-render pin');
  assert.deepEqual(w.events.filter(x => !['check', 'archive'].includes(x)), ['hold', 'read', 'prepare', 'preflight', 'start', 'effects', 'preflight', 'write', 'apply', 'stop', 'release']);
  assert.equal(new Set(w.calls.map(call => call.key)).size, w.calls.length);
  const phases = w.calls.filter(call => call.tool === 'tool:run-a-held-engine-phase');
  assert.equal(new Set(phases.map(call => call.input.session_id)).size, 1);
  assert.ok(phases.every(call => call.input.session_deadline_ms === phases[0].input.session_deadline_ms));
  assert.ok(w.routes.every(route => route === 'ordinary-run')); assert.equal(w.namedCalls.length, 0, 'apply retains its existing native run replay path');
});

test('unknown remote apply preserves the edited row for readback, stops the probe and releases the canonical hold', async t => {
  const w = world(t, { failure: 'unknown' });
  await assert.rejects(runContainedOwner(inputOf('apply'), w.deps), error => error.apply_outcome === 'unknown_needs_readback');
  assert.equal(w.written.length, 1); assert.equal(w.stored().runs.units[0].source.commit, NEW);
  assert.ok(w.events.indexOf('stop') > w.events.indexOf('apply')); assert.equal(w.events.at(-1), 'release');
});

test('a canonical verified pre-start refusal puts the exact row back and preserves the whole-render pin', async t => {
  const w = world(t, { failure: 'known' }), answer = await runContainedOwner(inputOf('apply'), w.deps);
  assert.equal(answer.code, 2); assert.equal(answer.row_put_back, true); assert.equal(w.written.length, 2); assert.deepEqual(w.stored(), row());
});

test('inspect verifies the current deployed engine and real-probe contract without hold, edits or deployment', async t => {
  const w = world(t), answer = await runContainedOwner(inputOf('inspect'), w.deps);
  assert.equal(answer.read_only, true); assert.equal(answer.row_written, false); assert.equal(answer.matches, true);
  assert.deepEqual(w.events, ['read', 'archive', 'inspect', 'start', 'stop', 'read']);
  assert.equal(w.written.length, 0); assert.deepEqual(w.stored(), row());
  assert.deepEqual(w.routes, ['named-call', 'named-call', 'named-call']);
  assert.deepEqual(w.namedCalls.map(call => call.call.name), ['held-engine-phase', 'engine-probe-phase', 'engine-probe-phase']);
  assert.deepEqual(w.namedCalls[1].input, w.namedCalls[2].input, 'probe start and stop reach the same immutable native session');
  assert.equal(Object.hasOwn(w.namedCalls[1].input, 'phase'), false); assert.equal(Object.hasOwn(w.namedCalls[1].input, 'call_id'), false);
});

test('concurrent owner site-setting drift prevents inspect from claiming a stable match', async t => {
  const w = world(t, { siteChanges: true }), answer = await runContainedOwner(inputOf('inspect'), w.deps);
  assert.equal(answer.matches, false); assert.equal(answer.row_stable, false);
});

test('incumbent discovery follows the same read-only owner and named transport without inventing an identity', async t => {
  const w = world(t), input = inputOf('inspect'); delete input.request.scope;
  input.request.scope = { kind: 'engine-slot', unit: scope.unit };
  const answer = await runContainedOwner(input, w.deps);
  assert.equal(answer.read_only, true); assert.equal(answer.matches, true); assert.equal(answer.row_written, false);
  assert.equal(w.written.length, 0); assert.deepEqual(w.events, ['read', 'archive', 'inspect', 'start', 'stop', 'read']);
  const inspected = w.calls.find(call => call.input.phase === 'inspect');
  assert.equal(Object.hasOwn(inspected.input.request.scope, 'incumbent'), false);
  assert.deepEqual(inspected.input.snapshots.before, inspected.input.snapshots.after);
});

test('the actual records-door seam unwraps named MCP results and never retries busy or unknown answers', async t => {
  for (const answer of ['success', 429, 503, 'unknown']) {
    const w = world(t), folder = mkdtempSync(join(tmpdir(), 'inspection-door-test-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'descriptor.json');
    writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:9/synthetic', capability: 'SYNTHETIC-ONLY', resource: '@own-records', tools_resource: '@tools' }));
    const fd = openSync(file, 'r'); let calls = 0, waits = 0;
    let bearer;
    try {
      bearer = openBearerDoor({ descriptor: fd, wait: async () => { waits++; }, fetchImpl: async (_url, options) => {
        calls++; const sent = JSON.parse(options.body).params.arguments.input;
        assert.equal(sent.call.name, calls === 1 ? 'held-engine-phase' : 'engine-probe-phase');
        assert.equal(sent.call.arguments.phase, ['inspect', 'start', 'stop'][calls - 1]);
        assert.equal(sent.until, sent.input.session_deadline_ms);
        if (answer === 'success') {
          const phase = sent.call.arguments.phase;
          const value = phase === 'inspect' ? { inspected: true, changed: false, matches: true, slots: [] }
            : phase === 'start' ? { started: true, session_id: sent.input.session_id, source_identity: sent.input.source_identity }
              : totals();
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { tool: sent.tool,
            result: { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] } } } }),
            { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (typeof answer === 'number') return new Response('', { status: answer });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true,
          structuredContent: { code: 'current_source_unavailable', outcome: 'unknown' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      } });
    } finally { closeSync(fd); }
    w.deps.inspectionCall = createInspectionCaller(bearer);
    if (answer === 'success') {
      const result = await runContainedOwner(inputOf('inspect'), w.deps);
      assert.equal(result.read_only, true); assert.equal(result.matches, true); assert.equal(calls, 3);
    } else {
      await assert.rejects(runContainedOwner(inputOf('inspect'), w.deps), error => error.name === 'InspectionCallError'
        && error.safeMessage.includes('held-engine-phase/inspect') && error.safeMessage.includes('no retry was made'));
      assert.equal(calls, 1);
    }
    assert.equal(waits, 0); assert.equal(w.written.length, 0); assert.equal(w.calls.length, 0);
  }
});

test('inspect retains no ordinary row connection during source, SSH or public-probe work', async t => {
  const w = world(t); let active = 0, opened = 0;
  const sql = rowStatementQuery(onError => connectRowClient(() => {
    const client = new EventEmitter(); opened++;
    client.connect = async () => { active++; };
    client.query = async () => ({ fields: [], rows: [], rowCount: 0 });
    client.end = async () => { active--; };
    return client;
  }, onError));
  const read = w.deps.store.read;
  w.deps.store.read = async name => { await sql('SELECT synthetic_snapshot', [name]); return read(name); };
  for (const name of ['isAncestor', 'archive']) {
    const original = w.deps.source[name];
    w.deps.source[name] = async (...args) => { assert.equal(active, 0, name); return original(...args); };
  }
  const remote = w.deps.inspectionCall;
  w.deps.inspectionCall = async (...args) => { assert.equal(active, 0, 'remote phase'); return remote(...args); };
  const answer = await runContainedOwner(inputOf('inspect'), w.deps);
  assert.equal(answer.matches, true); assert.equal(answer.row_stable, true);
  assert.equal(opened, 2); assert.equal(active, 0); assert.equal(w.written.length, 0);
});

test('an arbitrary command, native context, source revision or wrong row baseline cannot enter the owner', async t => {
  for (const key of ['command', 'sql', 'context', 'admission']) assert.throws(() => checkedOwnerInput({ ...inputOf('plan'), [key]: 'unexpected' }), /unsupported fields/);
  assert.throws(() => checkedOwnerInput({ ...inputOf('plan'), renderer_commit: 'e'.repeat(40) }), /not approved/);
  const w = world(t); await assert.rejects(runContainedOwner({ ...inputOf('plan'), baseline_commit: 'f'.repeat(40) }, w.deps), /baseline changed/);
  assert.equal(w.calls.length, 0); assert.equal(w.written.length, 0);
});

test('canonical apply and hold bytes remain identical to the current source baseline', () => {
  const blob = file => { const b = readFileSync(new URL(file, import.meta.url)); return createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex'); };
  // Scoped planning and carrier verification extend the apply owner from blob 74450aef. The hold owner is unchanged.
  // This assertion proves preservation, not independent review or production admission of a renderer.
  // Dec 15 2026 (from 4b75c268): the apply's probe counts a plan's slot switch as a start, now that a plan names it in `switched`.
  assert.equal(blob('../do-work/apply-a-computer-row.mjs'), '399a01569ac59df7f9b7ced021cc76a2a788cc4e');
  assert.equal(blob('../do-work/hold-a-computer-row.mjs'), '365a8ed86fb2c9bd492dc052aa50080522ca5464');
});
