import test from 'node:test';
import assert from 'node:assert/strict';
import { createInspectionCaller } from '../do-work/contained-inspection-call.mjs';

const NOW = 1700000000000, DEADLINE = NOW + 720000;
const ID = '12345678-1234-1234-1234-123456789abc';
const FILE = `1f:${'1'.repeat(64)}`;
const base = () => ({ session_id: ID, session_deadline_ms: DEADLINE, source_bundle: FILE, source_identity: FILE,
  renderer_commit: 'a'.repeat(40), baseline_commit: 'b'.repeat(40) });
const sshStart = () => ({ ...base(), host: { address: '192.0.2.3', ssh_port: 22, admin_user: 'root', host_key: 'synthetic-host-pin' },
  ssh_credential_name: 'synthetic-ssh-name', credential_name: 'synthetic-row-name', computer: 'synthetic-box', holder_nonce: '2'.repeat(64),
  before_identity: '3'.repeat(64), after_identity: '3'.repeat(64), request_identity: '4'.repeat(64), snapshots: { before: {}, after: {}, site_setting: null } });
const probeStart = () => ({ ...base(), session_id: `${ID}-probe`, urls: ['https://engine.example.test/resource'], expected_resource: { resource: 'https://engine.example.test' } });
const sshInput = start => ({ ...structuredClone(start), phase: 'inspect', call_id: 'inspect-1', request: { scope: { kind: 'engine-slot' } } });
const probeInput = (start, phase) => ({ ...structuredClone(start), phase, call_id: phase });
const sshKey = `${ID}:inspect-1`, probeKey = phase => `${ID}:probe:${phase}`;
const result = (tool, value) => ({ tool, result: { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] } });

function world(answer = async (_method, envelope) => result(envelope.tool, { matches: true }), clock = () => NOW) {
  const calls = [];
  const call = createInspectionCaller({ toolsResource: '@tools', callOnce: async (...args) => { calls.push(structuredClone(args)); return answer(...args); } }, { now: clock });
  return { call, calls };
}
const classified = code => error => error.name === 'InspectionCallError' && error.code === code
  && error.safeMessage === error.message && error.message.length < 200 && error.message.includes('no retry was made');

test('inspection sends one fixed named call with the original absolute deadline and both retry switches off', async () => {
  const w = world(), start = sshStart(), input = sshInput(start);
  assert.deepEqual(await w.call('inspect', start, input, sshKey), { matches: true });
  assert.equal(w.calls.length, 1);
  const [method, envelope, key, address, retryTransport, retryBusy] = w.calls[0];
  assert.equal(method, 'tools:run'); assert.equal(address, '@tools'); assert.equal(key, sshKey);
  assert.equal(retryTransport, false); assert.equal(retryBusy, false);
  assert.deepEqual(envelope, { tool: 'tool:run-a-held-engine-phase', input: start, until: DEADLINE,
    call: { name: 'held-engine-phase', arguments: input } });
});

test('probe start and stop use identical native startup input and never renew the deadline', async () => {
  let now = NOW;
  const w = world(async (_method, envelope) => result(envelope.tool, envelope.call.arguments.phase === 'start'
    ? { started: true, session_id: envelope.input.session_id, source_identity: FILE }
    : { sent: 2, ok: 2, failed: 0 }), () => now);
  const start = probeStart();
  await w.call('probe', start, probeInput(start, 'start'), probeKey('start'));
  now += 310000;
  assert.deepEqual(await w.call('probe', start, probeInput(start, 'stop'), probeKey('stop')), { sent: 2, ok: 2, failed: 0 });
  assert.equal(w.calls.length, 2); assert.deepEqual(w.calls[0][1].input, w.calls[1][1].input);
  assert.ok(w.calls.every(([, envelope]) => envelope.until === DEADLINE && envelope.call.name === 'engine-probe-phase'));
  assert.equal(Object.hasOwn(w.calls[0][1].input, 'phase'), false); assert.equal(Object.hasOwn(w.calls[0][1].input, 'call_id'), false);
});

test('expired, extended and malformed absolute deadlines refuse before transport', async () => {
  for (const deadline of [NOW, NOW - 1, NOW + 720001, NOW + 0.5, '1700000720000']) {
    const w = world(), start = { ...sshStart(), session_deadline_ms: deadline };
    await assert.rejects(w.call('inspect', start, sshInput(start), sshKey), classified('session_deadline_invalid'));
    assert.equal(w.calls.length, 0);
  }
});

test('changed immutable probe startup refuses before a second request', async () => {
  const w = world(async (_method, envelope) => result(envelope.tool, { started: true, session_id: envelope.input.session_id, source_identity: FILE }));
  const start = probeStart(); await w.call('probe', start, probeInput(start, 'start'), probeKey('start'));
  const moved = { ...start, urls: ['https://different.example.test/resource'] };
  await assert.rejects(w.call('probe', moved, probeInput(moved, 'stop'), probeKey('stop')), classified('startup_identity_changed'));
  assert.equal(w.calls.length, 1);
});

test('a phase cannot disagree with its own startup snapshots or add arbitrary fields', async () => {
  for (const change of [input => { input.snapshots.after.changed = true; }, input => { input.command = 'synthetic-forbidden-command'; }]) {
    const w = world(), start = sshStart(), input = sshInput(start); change(input);
    await assert.rejects(w.call('inspect', start, input, sshKey), classified('startup_identity_changed'));
    assert.equal(w.calls.length, 0);
  }
});

test('this read-only boundary refuses effectful phases, unknown tools and changed phase keys', async () => {
  const start = sshStart();
  for (const [kind, input, key] of [
    ['inspect', { ...sshInput(start), phase: 'apply' }, sshKey],
    ['apply', sshInput(start), sshKey], ['__proto__', sshInput(start), sshKey],
    ['inspect', { ...sshInput(start), call_id: 'inspect-2' }, sshKey],
    ['inspect', sshInput(start), `${ID}:different`],
  ]) {
    const w = world(); await assert.rejects(w.call(kind, start, input, key), error => error.name === 'InspectionCallError');
    assert.equal(w.calls.length, 0);
  }
});

test('the native startup projection excludes call-specific fields and undeclared values', async () => {
  for (const change of [start => { start.phase = 'inspect'; }, start => { start.call_id = 'inspect-1'; }, start => { delete start.snapshots; }]) {
    const w = world(), start = sshStart(); change(start);
    await assert.rejects(w.call('inspect', start, sshInput(start), sshKey), classified('startup_fields_invalid'));
    assert.equal(w.calls.length, 0);
  }
});

test('a failed or malformed probe start cannot authorize stop', async () => {
  for (const began of [{ started: false }, { started: true, session_id: 'another-session', source_identity: FILE }]) {
    const w = world(async (_method, envelope) => result(envelope.tool, began)), start = probeStart();
    await w.call('probe', start, probeInput(start, 'start'), probeKey('start'));
    await assert.rejects(w.call('probe', start, probeInput(start, 'stop'), probeKey('stop')), classified('probe_start_unconfirmed'));
    assert.equal(w.calls.length, 1);
  }
  const w = world(), start = probeStart();
  await assert.rejects(w.call('probe', start, probeInput(start, 'stop'), probeKey('stop')), classified('probe_start_unconfirmed'));
  assert.equal(w.calls.length, 0);
});

test('an attempted phase is never issued again, including after an unknown outcome', async () => {
  const secret = 'SYNTHETIC-PRIVATE-DATA';
  const w = world(async () => { throw Object.assign(new Error(secret), { code: 'current_source_unavailable', outcome: 'unknown' }); });
  const start = sshStart();
  await assert.rejects(w.call('inspect', start, sshInput(start), sshKey), classified('native_outcome_unknown'));
  await assert.rejects(w.call('inspect', start, sshInput(start), sshKey), classified('phase_already_attempted'));
  assert.equal(w.calls.length, 1);
});

test('native envelopes must name the exact fixed tool and report no failure', async () => {
  for (const [reply, code] of [
    [null, 'native_envelope_invalid'], [{ tool: 'tool:another-tool', result: {} }, 'native_envelope_invalid'],
    [{ tool: 'tool:run-a-held-engine-phase', error: { message: 'SYNTHETIC-PRIVATE-DATA' } }, 'native_call_refused'],
    [{ tool: 'tool:run-a-held-engine-phase', exit_code: 1, result: {} }, 'native_call_refused'],
  ]) {
    const w = world(async () => reply), start = sshStart();
    await assert.rejects(w.call('inspect', start, sshInput(start), sshKey), error => classified(code)(error) && !error.message.includes('SYNTHETIC-PRIVATE-DATA'));
    assert.equal(w.calls.length, 1);
  }
});

test('MCP refusals remain observable without returning arbitrary server text or sensitive fields', async () => {
  const secret = 'SYNTHETIC-PRIVATE-DATA';
  const w = world(async (_method, envelope) => ({ tool: envelope.tool, result: { isError: true, content: [{ type: 'text', text: secret }], structuredContent: { connection: secret } } }));
  const start = sshStart();
  await assert.rejects(w.call('inspect', start, sshInput(start), sshKey), error => classified('mcp_phase_refused')(error)
    && error.phase === 'held-engine-phase/inspect' && !String(error).includes(secret));
});

test('text, served-run values and malformed MCP data cannot become a successful phase result', async () => {
  for (const value of [null, [], { matches: true }, { content: [{ type: 'text', text: '{"matches":true}' }] },
    { structuredContent: null }, { structuredContent: [] }, { isError: 'false', structuredContent: { matches: true } }]) {
    const w = world(async (_method, envelope) => ({ tool: envelope.tool, result: value })), start = sshStart();
    await assert.rejects(w.call('inspect', start, sshInput(start), sshKey), error => error.name === 'InspectionCallError' && /mcp_/.test(error.code));
  }
});

test('transport refusal classes are bounded and never expose the thrown message', async () => {
  for (const [error, expected] of [
    [Object.assign(new Error('SYNTHETIC-PRIVATE-DATA'), { name: 'AbortError' }), 'transport_aborted'],
    [Object.assign(new TypeError('SYNTHETIC-PRIVATE-DATA'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }), 'transport_timeout'],
    [Object.assign(new Error('SYNTHETIC-PRIVATE-DATA'), { code: 'capability_gone' }), 'native_capability_closed'],
    [Object.assign(new Error('SYNTHETIC-PRIVATE-DATA'), { code: 'transport_unavailable', outcome: 'unknown' }), 'transport_unavailable'],
    [Object.assign(new Error('SYNTHETIC-PRIVATE-DATA'), { code: 'invalid_answer', outcome: 'unknown' }), 'native_answer_invalid'],
    [Object.assign(new Error('SYNTHETIC-PRIVATE-DATA'), { code: 'current_workspace_rights_refused', outcome: 'unknown' }), 'native_authority_refused'],
    [new Error('SYNTHETIC-PRIVATE-DATA'), 'native_call_failed'],
  ]) {
    const w = world(async () => { throw error; }), start = sshStart();
    await assert.rejects(w.call('inspect', start, sshInput(start), sshKey), got => classified(expected)(got)
      && !got.safeMessage.includes('SYNTHETIC-PRIVATE-DATA') && !Object.hasOwn(got, 'cause'));
    assert.equal(w.calls.length, 1);
  }
});

test('captured request and remembered startup are independent of caller mutation during an await', async () => {
  const start = probeStart(), input = probeInput(start, 'start');
  const w = world(async (_method, envelope) => {
    start.urls[0] = 'https://changed.example.test'; input.urls[0] = 'https://changed-again.example.test';
    await Promise.resolve();
    assert.deepEqual(envelope.input.urls, ['https://engine.example.test/resource']);
    assert.deepEqual(envelope.call.arguments.urls, ['https://engine.example.test/resource']);
    return result(envelope.tool, { started: true, session_id: envelope.input.session_id, source_identity: FILE });
  });
  await w.call('probe', start, input, probeKey('start'));
  await assert.rejects(w.call('probe', start, probeInput(start, 'stop'), probeKey('stop')), classified('startup_identity_changed'));
  assert.equal(w.calls.length, 1);
});

test('a missing one-attempt native door cannot fall back to ordinary runs or another address', () => {
  assert.throws(() => createInspectionCaller({}), classified('native_door_missing'));
  assert.throws(() => createInspectionCaller({ callOnce() {}, toolsResource: '' }), classified('native_door_missing'));
  assert.throws(() => createInspectionCaller({ callOnce() {}, toolsResource: null }), classified('native_door_missing'));
  assert.throws(() => createInspectionCaller({ callOnce() {}, toolsResource: 17 }), classified('native_door_missing'));
});

test('an omitted native tools resource retains the existing fixed @tools address', async () => {
  const calls = [];
  const call = createInspectionCaller({ callOnce: async (...args) => {
    calls.push(args); return result(args[1].tool, { matches: true });
  } }, { now: () => NOW });
  const start = sshStart();
  assert.deepEqual(await call('inspect', start, sshInput(start), sshKey), { matches: true });
  assert.equal(calls.length, 1); assert.equal(calls[0][3], '@tools');
});
