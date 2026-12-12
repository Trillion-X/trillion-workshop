// The former dedicated worker is retired. Exercise the canonical task owner directly.
// All records are synthetic. Proposals are never applied to an account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { changeATask, finishATask } from '../../plan-tasks-and-todo-lists/task-moves.mjs';
import { runPass, taskCaller, takerCard } from '../harness/take-open-work.mjs';

const OLD = '2026-11-24T08:00:00.000Z';
const CURRENT = '2026-11-24T08:01:00.000Z';
const NOW = '2026-11-24T08:02:00.000Z';
const id = 'record:calendar-task:synthetic-claim-return';
const actor = 'ai:synthetic-actual-requester';
const other = 'ai:synthetic-other';
const target = { type: 'user', id: 'user:synthetic-consumer' };
const outcome = 'The consumer is ready';
const context = { now: () => new Date(NOW) };

const task = (over = {}) => ({
  title: outcome, description: outcome, outcome, status: 'In progress',
  assignees: [actor], sent_by: 'ai:synthetic-giver', sent_at: OLD,
  taken_by: actor, taken_at: CURRENT, priority: 'medium',
  acceptance: { outcome, target, rules: [{ id: 'outcome', path: 'ready', equals: [true] }] },
  ...over
});
const records = (value, ready = true) => [
  { id, type: 'calendar-task', value },
  { id: target.id, type: target.type, value: { ready } }
];
const check = { outcome, target, checked_at: NOW, evidence: [{ ref: target.id, observation: 'Synthetic consumer ready.' }] };
const finish = (rows, as = actor, taken_at = CURRENT) =>
  finishATask({ input: { id, as, taken_at, result: 'Ready', check, records: rows },
    task: { request_key: 'synthetic-claim-return-finish' } }, context);

test('canonical finish proposes checked Done only for the exact current claim and observed consumer', async () => {
  const rows = records(task());
  const before = structuredClone(rows);
  const result = await finish(rows);
  assert.equal(result.moved, true);
  assert.equal(result.task.status, 'Done');
  assert.equal(result.task.finished_by, actor);
  assert.equal(result.task.check.taken_at, CURRENT);
  assert.ok(result.task.check.consumer.identity);
  assert.deepEqual(rows, before, 'preparation does not mutate the stored task');
});

test('a late finish from a prior claim of the same actor cannot alter a newer claim', async () => {
  const rows = records(task({ answer: { word: 'newer-owner-answer' } }));
  const before = structuredClone(rows);
  await assert.rejects(finish(rows, actor, OLD), /exact current claim/);
  assert.deepEqual(rows, before);
});

test('a late finish from a different actor cannot alter the current claim', async () => {
  const rows = records(task({ taken_by: other, assignees: [other], answer: { word: 'newer-owner-answer' } }));
  const before = structuredClone(rows);
  await assert.rejects(finish(rows));
  assert.deepEqual(rows, before);
});

test('current consumer proof remains mandatory even when the claim is correct', async () => {
  const rows = records(task(), false);
  const before = structuredClone(rows);
  await assert.rejects(finish(rows), /requested outcome is not checked/);
  assert.deepEqual(rows, before);
});

test('old claim cannot release a newer claim through the canonical move owner', async () => {
  const rows = records(task());
  const before = structuredClone(rows);
  await assert.rejects(changeATask({ input: { id, as: actor, action: 'release', taken_at: OLD, records: rows } }, context), /exact current claim/);
  assert.deepEqual(rows, before);
});

test('retired claim-return route refuses before any supplied input is read', async () => {
  const unreadable = new Proxy({}, { get() { assert.fail('retired route read input'); } });
  await assert.rejects(runPass(unreadable), /Dedicated task taker retired/);
  for (const fn of [taskCaller, takerCard]) assert.throws(() => fn(unreadable, unreadable), /Dedicated task taker retired/);
});
