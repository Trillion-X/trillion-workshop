// A read refused because nothing of the signed-in person's is reachable yet (the engine's original_workspace_source_unavailable:
// no computer connected, nothing shared) draws the screen's empty state with their AI offered, never "could not load";
// every other refusal still draws the failed state. Brian, Dec 16 2026: the proof account saw "Your media/lists/calendar
// could not load" on app.trillionxpursuits.com, where an account with no records must see the honest empty state.
import assert from 'node:assert/strict';
import test from 'node:test';
import { finishedRun } from '../show/workspace/finished-run.mjs';
import words from '../show/workspace/failure-words.json' with { type: 'json' };

async function failureModule() {
  const { build } = await import('esbuild');
  const { outputFiles: [bundle] } = await build({
    stdin: { contents: "export { failedState, refusal, nothingReachable } from './failure';", resolveDir: new URL('../show/workspace/', import.meta.url).pathname, loader: 'ts' },
    bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent', jsx: 'automatic',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  return import('data:text/javascript;base64,' + Buffer.from(bundle.text).toString('base64'));
}

// The refusal as the page's door hands it on (account-door.ts: status 400, refused.code; api.ts readJson keeps refused).
const refusedWith = code => Object.assign(new Error(words.refused), { status: 400, outcome: 'not_started', refused: { code } });

test('nothing reachable is the empty state, with no retry and the AI offered', async () => {
  const { failedState, refusal, nothingReachable } = await failureModule();
  for (const code of words.nothing_reachable_codes) {
    const error = refusedWith(code);
    assert.equal(nothingReachable(error), true);
    for (const state of [failedState(error, () => {}, 'Your media could not load'), refusal('Your lists could not load')(error, () => {})]) {
      assert.equal(state.status, 'empty');
      assert.equal(state.title, words.asks.nothing_reachable.title);
      assert.equal(state.icon, words.asks.nothing_reachable.icon);
      assert.equal(state.ask.words, words.asks.nothing_reachable.prompt);
      assert.equal('retry' in state, false);
      assert.doesNotMatch(state.title, /could not load/);
    }
  }
});

test('every other refusal still fails with the screen title and Try again', async () => {
  const { failedState, nothingReachable } = await failureModule();
  for (const error of [refusedWith('tools_tool_capability_not_granted'), refusedWith('original_input_refused'),
    Object.assign(new Error('x'), { status: 503 }), new Error('plain'), null]) {
    assert.equal(nothingReachable(error), false);
    const state = failedState(error, () => {}, 'Your calendar could not load');
    assert.equal(state.status, 'failed');
    assert.equal(state.title, 'Your calendar could not load');
    assert.equal(state.retry.label, words.retry);
  }
});

test('a run refused inside a finished answer keeps its code as refused.code, as the door does', () => {
  const error = JSON.stringify({ code: 'original_workspace_source_unavailable', outcome: 'not_started', detail: 'nothing reachable' });
  assert.throws(() => finishedRun({ tool: 'tool:run-sql-in-my-database', exit_code: 1, error }),
    thrown => thrown.refused?.code === 'original_workspace_source_unavailable');
  assert.throws(() => finishedRun({ tool: 'tool:x', exit_code: 1, error: 'plain words' }), thrown => thrown.refused === undefined);
});
