// The dedicated task taker is retired. Exercise the existing canonical task owner instead.
// All records are synthetic, and returned proposals are never applied to a live store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { taskRules, giveATask, takeATask } from '../../plan-tasks-and-todo-lists/task-moves.mjs';
import { taskCaller, takerCard } from '../harness/take-open-work.mjs';

const NOW = '2026-12-04T16:00:00.000Z';
const context = { now: () => new Date(NOW) };
const actor = 'ai:synthetic-actual-requester';
const rules = taskRules();
const give = priority => giveATask({ input: {
  as: actor, key: 'priority-fixture', title: 'Synthetic task', priority, records: []
} }, context);

test('canonical task owner preserves declared priority words and defaults missing priority', async () => {
  assert.deepEqual(rules.priorities, ['urgent', 'high', 'medium', 'low']);
  for (const priority of rules.priorities) {
    const result = await give(priority);
    assert.equal(result.task.priority, priority);
    assert.deepEqual(result.effects, { saved: false, started: false });
  }
  for (const priority of [undefined, null]) assert.equal((await give(priority)).task.priority, rules.default_priority);
});

test('canonical task owner rejects undeclared priority on new tasks instead of inventing urgency', async () => {
  for (const priority of ['other', 'Urgent', '', '3', '1', '99', 3, 1, 99, -1]) {
    await assert.rejects(give(priority), /priority must be one of/);
  }
});

test('canonical take proposes highest declared priority even when an unknown legacy row is older', async () => {
  const records = ['3', 'low', 'high', 'urgent'].map((priority, i) => ({
    id: 'record:calendar-task:priority-' + i, type: rules.task_kind,
    value: { title: 'Synthetic ' + priority, status: rules.start, assignees: [actor],
      priority, sent_by: 'ai:synthetic-giver', sent_at: i === 0 ? '2026-12-01T00:00:00.000Z' : NOW }
  }));
  const before = structuredClone(records);
  const result = await takeATask({ input: { as: actor, records }, task: { request_key: 'priority-actual-owner' } }, context);
  assert.equal(result.taken.id, records[3].id);
  assert.equal(result.taken.priority, 'urgent');
  assert.deepEqual(records, before, 'canonical proposals do not mutate supplied records');
});

test('retired priority adapter and identity generator refuse before reading input', () => {
  const unreadable = new Proxy({}, { get() { assert.fail('retired route read input'); } });
  for (const fn of [taskCaller, takerCard]) {
    assert.throws(() => fn(unreadable, unreadable), /Dedicated task taker retired/);
  }
});
