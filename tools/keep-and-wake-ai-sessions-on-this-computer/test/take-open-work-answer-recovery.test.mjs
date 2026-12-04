// Recovery uses the worker's kept answer and the original claim; no replacement AI recomputes finished work.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { recoverOwnedRuns, resultFileOf, startedRecords } from '../harness/take-open-work.mjs';
import shared from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-04T07:40:00.000Z';
const ID = 'record:calendar-task:already-produced-answer';
const ME = 'ai:fixture-original-worker';
const world = t => {
  const folder = tempFolder(join(tmpdir(), 'kept-answer-recovery-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const settings = { ...shared, state_folder: folder };
  const records = startedRecords(folder);
  mkdirSync(join(folder, 'results'), { recursive: true });
  const file = resultFileOf(settings, ID);
  writeFileSync(file, JSON.stringify({ result: { answer: 'already done' }, evidence: 'The requested exact answer is retained.' }));
  records.claim({ handoff_id: ID, agent_id: ME, mode: 'claim', request_key: 'original-take', taken_at: NOW,
    started_at: NOW, pid: 2_000_000_000, result_file: file, log: join(folder, 'original.log'), executor_starts: 1 });
  const state = { handoff_id: ID, state: 'taken', taken_by: ME, taken_at: NOW,
    outcome: 'Return the requested answer', asks: { submit: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } } } };
  const calls = [];
  let fault = null;
  const call = Object.assign(async (path, body) => {
    calls.push([path, body]);
    if (fault) { const action = fault; fault = null; action(path, body); }
    assert.notEqual(path, '/handoffs/take', 'no new claim is needed to deliver the already-produced answer');
    if (path === '/handoffs/answer') state.answer = body.answer;
    if (path === '/handoffs/plan') state.acceptance = body.acceptance;
    if (path === '/handoffs/finish') state.state = 'finished';
    if (path === '/handoffs/release') state.state = 'open';
    return { handoff: { ...state } };
  }, { tasks: true });
  const recover = () => recoverOwnedRuns({ settings, call, now: () => new Date(NOW) });
  return { folder, settings, records, file, state, calls, call, recover, fault: action => { fault = action; } };
};

test('a disappeared worker finishes from its checked kept result without being run again', async t => {
  const w = world(t);
  await w.recover();
  assert.equal(w.state.state, 'finished');
  assert.deepEqual(w.state.answer, { answer: 'already done' });
  assert.equal(w.calls.filter(([path]) => path === '/handoffs/finish').length, 1);
  assert.equal(w.calls.filter(([path]) => path === '/handoffs/release').length, 0);
  assert.equal(w.records.all().get(ID).finished_at, NOW);
  const kept = readFileSync(w.file, 'utf8');
  await w.recover();
  assert.equal(w.calls.filter(([path]) => path === '/handoffs/finish').length, 1);
  assert.equal(readFileSync(w.file, 'utf8'), kept);
});

for (const state of ['finished', 'withdrawn', 'taken']) test(`an original result never overwrites ${state === 'taken' ? 'a replacement claim' : state} work`, async t => {
  const w = world(t);
  w.state.state = state;
  if (state === 'taken') w.state.taken_at = '2026-12-04T07:41:00.000Z';
  await w.recover();
  assert.equal(w.calls.some(([path]) => ['/handoffs/answer', '/handoffs/plan', '/handoffs/finish', '/handoffs/release'].includes(path)), false);
  assert.equal(w.state.answer, undefined);
});

test('a failed final read retains the original result and claim until the existing recovery pass can finish it', async t => {
  const w = world(t);
  w.fault(path => { assert.equal(path, '/handoffs/read'); throw new Error('temporary account failure'); });
  await w.recover();
  assert.equal(w.state.state, 'taken');
  assert.equal(w.records.all().get(ID).answer_pending, true);
  assert.equal(w.calls.some(([path]) => path === '/handoffs/release'), false);
  await w.recover();
  assert.equal(w.state.state, 'finished');
  assert.equal(w.records.all().get(ID).answer_pending, false);
});

test('an accepted finish whose reply was lost is read back without sending or executing the work again', async t => {
  const w = world(t);
  let finishCalls = 0;
  const call = Object.assign(async (path, body) => {
    const response = await w.call(path, body);
    if (path === '/handoffs/finish') { finishCalls += 1; throw new Error('reply lost after accepted finish'); }
    return response;
  }, { tasks: true });
  await recoverOwnedRuns({ settings: w.settings, call, now: () => new Date(NOW) });
  assert.equal(w.state.state, 'finished');
  assert.equal(w.records.all().get(ID).answer_pending, true);
  await recoverOwnedRuns({ settings: w.settings, call, now: () => new Date(NOW) });
  assert.equal(finishCalls, 1);
  assert.equal(w.records.all().get(ID).released_at, NOW);
  assert.equal(w.calls.some(([path]) => path === '/handoffs/release'), false);
});

test('an incomplete answer is retained as evidence but never accepted as the outcome', async t => {
  const w = world(t);
  writeFileSync(w.file, '{incomplete');
  await w.recover();
  assert.equal(w.state.state, 'open');
  assert.equal(w.calls.some(([path]) => path === '/handoffs/finish'), false);
  assert.equal(readFileSync(w.file, 'utf8'), '{incomplete');
});

test('a different saved consumer acceptance is preserved and is never replaced by answer-present', async t => {
  const w = world(t);
  w.state.acceptance = { outcome: 'Original live product outcome', target: { type: 'product', id: 'actual-product' }, rules: [{ path: 'live', equals: true }] };
  const original = JSON.stringify(w.state.acceptance);
  await w.recover();
  assert.equal(w.calls.some(([path]) => ['/handoffs/answer', '/handoffs/plan', '/handoffs/finish'].includes(path)), false);
  assert.equal(JSON.stringify(w.state.acceptance), original);
});

test('original obligations and declared finish refusals take the existing bounded release path instead of endless delivery retries', async t => {
  const obligations = world(t);
  obligations.state.obligations = [{ id: 'real-consumer', outcome: 'The actual product works' }];
  await obligations.recover();
  assert.equal(obligations.calls.some(([path]) => ['/handoffs/answer', '/handoffs/plan', '/handoffs/finish'].includes(path)), false);
  assert.equal(obligations.records.all().get(ID).answer_pending, false);
  assert.equal(obligations.state.state, 'open');
  const refused = world(t);
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/finish') throw Object.assign(new Error('The shared task rule refused this finish.'), { refused: true });
    return refused.call(path, body);
  }, { tasks: true });
  await recoverOwnedRuns({ settings: refused.settings, call, now: () => new Date(NOW) });
  assert.equal(refused.records.all().get(ID).answer_pending, false);
  assert.equal(refused.state.state, 'open');
});

test('only a known successful chat exit may deliver a retained explicitly requested reply after coordinator loss', async t => {
  const w = world(t);
  w.state.asks.submit = { type: 'object', required: ['reply'], properties: { reply: { type: 'string' } } };
  const out = join(w.folder, 'original.out');
  writeFileSync(out, 'The actual requested reply.');
  w.records.update(ID, { mode: 'turn', turn_context: { source_id: 'claude-code:new', fresh: true,
    session: 'the-original-session', out, computer: 'Fixture' } });
  await w.recover();
  assert.equal(w.calls.some(([path]) => path === '/handoffs/finish'), false, 'unknown exit text is not completion evidence');
  w.state.state = 'taken';
  w.records.update(ID, { code: 0, released_at: undefined, release_pending: false });
  await w.recover();
  assert.equal(w.state.state, 'finished');
  assert.equal(w.state.answer.reply, 'The actual requested reply.');
  assert.equal(w.state.answer.in, 'claude-code:the-original-session');
});
