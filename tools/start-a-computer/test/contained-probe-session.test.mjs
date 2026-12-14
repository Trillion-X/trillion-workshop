// The bounded helper's process lifecycle is part of its evidence: a restarted
// process cannot report another process's samples, and a close during startup
// must stop the eventual child once. All sources, probes and streams here are
// local stand-ins; no credential, network, database or deployment is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createProbe } from '../do-work/contained-probe.mjs';
import { rememberedCalls, serveSession } from '../do-work/contained-session.mjs';

const identity = '1f:' + 'a'.repeat(64);
const sourceCommit = 'cd412189c5a1a2720305752170beaf90f79e57fe';
const fixture = () => ({
  session_id: 'example-probe-session-123',
  session_deadline_ms: Date.now() + 60_000,
  source_bundle: '/private/example-renderer.bundle',
  source_identity: identity,
  renderer_commit: sourceCommit,
  baseline_commit: 'b'.repeat(40),
  urls: ['https://example.com/.well-known/oauth-protected-resource'],
  expected_resource: 'https://example.com/mcp',
});
const asked = (start, phase, extra = {}) => ({ ...start, source_bundle: identity, phase, call_id: phase, ...extra });
const source = async () => ({ folder: '/unused-probe-test-source', archive: async () => {} });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const measured = { sent: 5, ok: 5, failed: 0, retried: 0, resource_checked: 5 };

test('the contained metadata owner keeps explicit fixed probe limits without caller-controlled settings', async () => {
  const start = fixture();
  let selected;
  const probe = createProbe(start, { loadSource: source, beginProbe: async input => {
    selected = input;
    return { stop: async () => measured };
  } });
  try {
    for (const extra of [{ every_ms: 1 }, { max_in_flight: 100 }]) {
      await assert.rejects(probe.call(asked(start, 'start', { ...extra, call_id: `bad-${Object.keys(extra)[0]}` })), /Probe phase has unsupported fields/);
      assert.equal(selected, undefined, 'an undeclared setting must not begin a probe');
    }
    assert.equal((await probe.call(asked(start, 'start'))).started, true);
    assert.equal(selected.everyMs, 50);
    assert.equal(selected.maxInFlight, 3);
    assert.deepEqual(selected.urls, start.urls);
    assert.equal(selected.expectedResource, start.expected_resource);
    assert.equal(selected.deadlineMs, 12000);
    assert.deepEqual(await probe.call(asked(start, 'stop')), measured);
  } finally { await probe.close(); }
});

test('closing during probe startup refuses success and stops the eventual child exactly once', { timeout: 1000 }, async () => {
  const start = fixture(), entered = deferred(), starting = deferred();
  let stops = 0;
  const probe = createProbe(start, {
    loadSource: source,
    beginProbe: async () => { entered.resolve(); return starting.promise; },
  });
  const pending = probe.call(asked(start, 'start'));
  await entered.promise;
  const closing = probe.close();
  const cancelled = assert.rejects(pending, /cancelled during startup/);
  starting.resolve({ stop: async () => { stops += 1; return measured; } });
  await Promise.all([closing, cancelled]);
  await probe.close();
  assert.equal(stops, 1);
  await assert.rejects(probe.call(asked(start, 'stop')), /ended/);
});

test('a replacement process refuses stop while the original process keeps its own measurement', async () => {
  const start = fixture();
  let begins = 0, stops = 0;
  const dependencies = { loadSource: source, beginProbe: async () => {
    begins += 1;
    return { stop: async () => { stops += 1; return measured; } };
  } };
  const original = createProbe(start, dependencies), replacement = createProbe(start, dependencies);
  try {
    assert.equal((await original.call(asked(start, 'start'))).started, true);
    await assert.rejects(replacement.call(asked(start, 'stop')), /did not start the observation/);
    assert.equal(stops, 0);
    assert.deepEqual(await original.call(asked(start, 'stop')), measured);
    assert.equal(begins, 1);
    assert.equal(stops, 1);
  } finally {
    await original.close(); await replacement.close();
  }
  assert.equal(stops, 1);
});

test('a recreated process cannot renew the original absolute deadline', async () => {
  const start = fixture();
  let loads = 0, begins = 0;
  const replacement = createProbe(start, {
    now: () => start.session_deadline_ms,
    loadSource: async () => { loads += 1; return source(); },
    beginProbe: async () => { begins += 1; return { stop: async () => measured }; },
  });
  try {
    await assert.rejects(replacement.call(asked(start, 'start')), /observation ended/);
    assert.equal(loads, 0);
    assert.equal(begins, 0);
  } finally { await replacement.close(); }

  const expired = { ...fixture(), session_deadline_ms: Date.now() - 1 };
  const past = createProbe(expired, { loadSource: source, beginProbe: async () => { begins += 1; } });
  try { await assert.rejects(past.call(asked(expired, 'start')), /deadline is expired/); }
  finally { await past.close(); }
  assert.equal(begins, 0);
});

test('later calls cannot rebind the source, target, or absolute deadline of a live observation', async () => {
  const start = fixture();
  let begins = 0, stops = 0;
  const probe = createProbe(start, { loadSource: source, beginProbe: async () => {
    begins += 1;
    return { stop: async () => { stops += 1; return measured; } };
  } });
  try {
    await probe.call(asked(start, 'start'));
    const changes = [
      { source_identity: '1f:' + 'c'.repeat(64) },
      { source_bundle: '/some-other/materialized-file' },
      { renderer_commit: 'c'.repeat(40) },
      { urls: ['https://another.example/.well-known/oauth-protected-resource'] },
      { expected_resource: 'https://another.example/mcp' },
      { session_deadline_ms: start.session_deadline_ms + 1000 },
    ];
    for (const [i, changed] of changes.entries()) {
      await assert.rejects(probe.call(asked(start, 'stop', { call_id: `rebound-${i}`, ...changed })), /session cannot change/);
    }
    assert.equal(begins, 1);
    assert.equal(stops, 0);
    assert.deepEqual(await probe.call(asked(start, 'stop')), measured);
  } finally { await probe.close(); }
  assert.equal(stops, 1);
});

function protocolStreams() {
  const input = new PassThrough(), output = new PassThrough();
  const replies = new Map(), waiting = new Map();
  let pending = '';
  output.on('data', bytes => {
    pending += bytes.toString('utf8');
    const lines = pending.split('\n'); pending = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      const response = JSON.parse(line);
      replies.set(response.id, response);
      waiting.get(response.id)?.(response);
      waiting.delete(response.id);
    }
  });
  return { input, output, replies,
    send: request => input.write(JSON.stringify(request) + '\n'),
    reply: id => replies.has(id) ? Promise.resolve(replies.get(id)) : new Promise(resolve => waiting.set(id, resolve)),
  };
}

test('the MCP session initializes, serves its fixed tool, and cleans up once on EOF', { timeout: 1000 }, async () => {
  const streams = protocolStreams();
  let closes = 0;
  const calls = [];
  const running = serveSession({ name: 'example-phase', contract: { job: 'Test one fixed phase.' },
    input: streams.input, output: streams.output, milliseconds: 500,
    call: async input => { calls.push(input); return { doubled: input.number * 2 }; },
    close: async () => { closes += 1; },
  });
  try {
    streams.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const initialized = await streams.reply(1);
    assert.equal(initialized.result.protocolVersion, '2025-06-18');
    assert.equal(initialized.result.serverInfo.name, 'example-phase');
    streams.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    streams.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual((await streams.reply(2)).result.tools.map(tool => tool.name), ['example-phase']);
    streams.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'example-phase', arguments: { number: 7 } } });
    const answered = await streams.reply(3);
    assert.deepEqual(answered.result.structuredContent, { doubled: 14 });
    assert.deepEqual(JSON.parse(answered.result.content[0].text), { doubled: 14 });
    assert.deepEqual(calls, [{ number: 7 }]);
  } finally { streams.input.end(); await running; }
  assert.equal(closes, 1);
  assert.equal(streams.replies.size, 3);
});

test('EOF begins cleanup while an unfinished call is still waiting', { timeout: 1000 }, async () => {
  const streams = protocolStreams(), entered = deferred(), finish = deferred();
  let closes = 0;
  const running = serveSession({ name: 'example-phase', contract: { job: 'Test cleanup order.' },
    input: streams.input, output: streams.output, milliseconds: 500,
    call: async () => { entered.resolve(); return finish.promise; },
    close: async () => { closes += 1; finish.resolve({ cancelled: true }); },
  });
  streams.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'example-phase', arguments: {} } });
  await entered.promise;
  streams.input.end();
  await running;
  assert.equal(closes, 1);
  assert.deepEqual((await streams.reply(1)).result.structuredContent, { cancelled: true });
});

test('remembered phase keys execute once for concurrent or later retries and reject changed arguments', async () => {
  const finish = deferred();
  let executions = 0;
  const call = rememberedCalls(async input => { executions += 1; await finish.promise; return { value: input.value }; });
  const input = { call_id: 'phase-1', value: 7 };
  const first = call(input), concurrent = call(structuredClone(input));
  await Promise.resolve();
  assert.equal(executions, 1);
  await assert.rejects(call({ ...input, value: 8 }), /already used for other arguments/);
  finish.resolve();
  assert.deepEqual(await Promise.all([first, concurrent]), [{ value: 7 }, { value: 7 }]);
  assert.deepEqual(await call(structuredClone(input)), { value: 7 });
  assert.equal(executions, 1);
});

test('an uncertain phase rejection stays remembered and is never executed again under its key', async () => {
  let executions = 0;
  const call = rememberedCalls(async () => { executions += 1; throw new Error('Unconfirmed phase.'); });
  const input = { call_id: 'uncertain-phase', phase: 'apply' };
  await assert.rejects(call(input), /Unconfirmed phase/);
  await assert.rejects(call(structuredClone(input)), /Unconfirmed phase/);
  assert.equal(executions, 1);
});
