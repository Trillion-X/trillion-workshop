// A page's tool run goes through the Mac app's own page channel when the page is opened inside the app (on loopback no
// door pass is served there), and through the door's tools:run in any other browser, which has no such channel.
// The app carries the tool, its input and the run key to the engine's tools:run, where the owner's grants decide.
import test from 'node:test';
import assert from 'node:assert/strict';

const { runWorkshopTool } = await import('../show/workspace/workshop-tool-api.ts');

function withAppChannel(answer) {
  const asked = [];
  globalThis.webkit = { messageHandlers: { localScreenAnswer: { postMessage: async request => (asked.push(request), answer(request)) } } };
  return asked;
}

test.afterEach(() => { delete globalThis.webkit; });

test('a refused nested operation keeps the receipt and does not invite an automatic retry', async () => {
  for (const code of ['current_workspace_rights_refused', 'tools_tool_capability_not_granted']) {
    const error = JSON.stringify({ code, outcome: 'not_started', error: 'The native side refused the request.' });
    withAppChannel(({ input }) => ({ tool: input.tool, exit_code: 1, error }));
    await assert.rejects(runWorkshopTool('tool:example'), failure => {
      assert.equal(failure.status, 403);
      assert.equal(failure.code, code);
      assert.equal(failure.ran.error, error);
      assert.doesNotMatch(failure.message, /native side|[{}]/);
      return true;
    });
  }
});

test('an uncertain outcome never becomes a permission decision', async () => {
  const error = JSON.stringify({ code: 'tools_run_outcome_unknown', outcome: 'unknown' });
  withAppChannel(({ input }) => ({ tool: input.tool, exit_code: null, error }));
  await assert.rejects(runWorkshopTool('tool:example'), failure =>
    failure.status === undefined && failure.ran.error === error && !failure.message.includes('{'));
});

test('inside the app, an allowed tool answers through the page channel with its tool, input and run key', async () => {
  const doorCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => { doorCalls.push(args); throw new Error('the door was called inside the app'); };
  try {
    const asked = withAppChannel(({ input }) => ({ tool: input.tool, exit_code: 0, replayed: false, result: { screen: input.input.screen } }));
    const ran = await runWorkshopTool('tool:describe-a-screen-from-its-reads', { screen: 'get-started' }, 'screen:key-1');
    assert.deepEqual(asked, [{ action: 'tools.run', input: { tool: 'tool:describe-a-screen-from-its-reads', input: { screen: 'get-started' }, request_key: 'screen:key-1' } }]);
    assert.deepEqual(ran.result, { screen: 'get-started' });
    assert.equal(doorCalls.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('inside the app, a tool the owner may not run is refused: the channel says why and no result comes back', async () => {
  withAppChannel(() => { throw new Error('This account may not run that tool.'); });
  await assert.rejects(runWorkshopTool('tool:a-tool-this-owner-may-not-run', {}), /may not run that tool/);
  withAppChannel(({ input }) => ({ tool: input.tool, exit_code: 1, replayed: false, error: 'Not granted.' }));
  await assert.rejects(runWorkshopTool('tool:a-tool-this-owner-may-not-run', {}), /Not granted\./);
});

test('a plain browser page has no channel: the run goes to the door, which answers only with a pass', async () => {
  const doorCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    doorCalls.push({ url: String(url), init });
    return new Response(JSON.stringify({ error: 'sign_in_required' }), { status: 401, headers: { 'content-type': 'application/json' } });
  };
  try {
    assert.equal(globalThis.webkit, undefined);
    await assert.rejects(runWorkshopTool('tool:describe-a-screen-from-its-reads', { screen: 'get-started' }, 'screen:key-2'));
    assert.ok(doorCalls.length >= 1, 'the door was not asked');
    assert.ok(doorCalls.every(call => call.url.endsWith('/work/api/door/tools:run')), JSON.stringify(doorCalls.map(call => call.url)));
    assert.equal(doorCalls[0].init.headers['idempotency-key'], 'screen:key-2');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('an uncertain outcome neither promises the work is unchanged nor schedules a new call', async () => {
  const { readRecovery } = await import('../../say-why-a-call-failed/show/workspace/finished-run.mjs');
  const error = JSON.stringify({ code: 'tools_run_outcome_unknown', outcome: 'unknown' });
  const calls = withAppChannel(({ input }) => ({ tool: input.tool, exit_code: null, error }));
  await assert.rejects(runWorkshopTool('tool:example'), failure => {
    assert.equal(failure.outcome, 'unknown');
    assert.deepEqual(readRecovery(failure), {});
    return true;
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(readRecovery({ status: 503, outcome: 'unknown' }), {});
  assert.ok(readRecovery({ status: 403 }).kept);
  assert.equal(readRecovery({ status: 403 }).again, undefined);
  for (const status of [408, 429, 503]) assert.ok(readRecovery({ status }).again.after.length);
});
