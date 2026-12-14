// One batch of tasks a workflow makes is kept through the real produced-task owner and table store, each with its one made
// history row; the same rows given again give nothing new, and a take of whatever is next of that list follows its order.
// All records below are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { checkedInput, giveTheTasksAWorkflowMakes, taskKeyOf } from '../do-work/give-the-tasks-a-workflow-makes.mjs';
import { recordsInTables, readFor, runTaskMove } from '../run-a-task-move.mjs';
import { prepareProducedTask, takeATask } from '../task-moves.mjs';

const rules = JSON.parse(readFileSync(new URL('../task-moves.json', import.meta.url)));
const workflow = 'workflow:pull-in-a-creator';
const rows = ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map((key, place) => ({ key, title: `Pull in ${key}`, input: { handle: key, rank: place + 1 } }));

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`create table calendar_tasks (id text primary key, title text, description text, status text, priority text,
    assignees jsonb, sent_by text, sent_at text, taken_by text, taken_at text, finished_by text, finished_at text,
    outcome text, result text, summary text, details jsonb, made_at timestamptz, changed_at timestamptz);
    create table users (id text primary key, name text, kind text, can jsonb, live jsonb, details jsonb);
    create table task_changes (id bigint generated always as identity primary key, task_id text, at timestamptz,
    kind text, status text, title text, superseded_because text);`);
  const runSql = async (sql, params) => (await db.query(sql, params)).rows;
  let clock = Date.parse('2026-12-13T12:00:00Z');
  const deps = { runSql, recordsInTables, prepareProducedTask, rules, now: () => new Date(clock) };
  return { db, runSql, deps, later: () => { clock += 60_000; } };
}

test('five rows give five tasks in list order, each with one made row, read back from the store', async t => {
  const { db, deps } = await fixture(t);
  const answer = await giveTheTasksAWorkflowMakes({ database: 'tasks', workflow, list: 'the five test creators', tasks: rows }, deps);
  assert.deepEqual({ asked: answer.asked, given: answer.given, already_there: answer.already_there, kept: answer.kept, with_made_row: answer.with_made_row },
    { asked: 5, given: 5, already_there: 0, kept: 5, with_made_row: 5 });
  const { rows: kept } = await db.query(`select id, status, sent_by, sent_at, assignees, details from calendar_tasks order by sent_at`);
  assert.deepEqual(kept.map(row => row.id), rows.map(row => `record:calendar-task:${taskKeyOf(workflow, row.key)}`), 'sent_at follows the list order');
  for (const [place, row] of kept.entries()) {
    assert.equal(row.status, 'To do');
    assert.equal(row.sent_by, null, 'a task a workflow makes names nobody as its giver');
    assert.deepEqual(row.assignees, [], 'anyone may take it');
    assert.deepEqual(row.details.source, { kind: 'workflow', ref: workflow });
    assert.deepEqual(row.details.input, rows[place].input, 'the row\'s input is the task\'s input');
  }
  const { rows: made } = await db.query(`select task_id, kind, status, superseded_because from task_changes`);
  assert.equal(made.length, 5);
  assert.ok(made.every(row => row.kind === 'made' && row.status === 'To do' && JSON.parse(row.superseded_because).tool === 'tool:give-the-tasks-a-workflow-makes'));
});

test('the same rows given again give nothing new and no second made row; a new row among them is given', async t => {
  const { db, deps, later } = await fixture(t);
  await giveTheTasksAWorkflowMakes({ database: 'tasks', workflow, tasks: rows }, deps);
  later();
  const again = await giveTheTasksAWorkflowMakes({ database: 'tasks', workflow, tasks: [...rows, { key: 'foxtrot' }] }, deps);
  assert.deepEqual({ given: again.given, already_there: again.already_there, kept: again.kept, with_made_row: again.with_made_row },
    { given: 1, already_there: 5, kept: 6, with_made_row: 6 });
  const { rows: [{ count }] } = await db.query(`select count(*)::int as count from task_changes`);
  assert.equal(count, 6);
});

test('a made row lost after the tasks were kept is completed when the batch is given again', async t => {
  const { db, deps } = await fixture(t);
  await giveTheTasksAWorkflowMakes({ database: 'tasks', workflow, tasks: rows }, deps);
  await db.query(`delete from task_changes where task_id like '%charlie'`);
  const again = await giveTheTasksAWorkflowMakes({ database: 'tasks', workflow, tasks: rows }, deps);
  assert.deepEqual({ given: again.given, with_made_row: again.with_made_row }, { given: 0, with_made_row: 5 });
});

test('a take of whatever is next of that list takes its first row, not a more urgent task of another list', async t => {
  const { deps, runSql } = await fixture(t);
  await giveTheTasksAWorkflowMakes({ database: 'tasks', workflow: 'workflow:other-work', tasks: [{ key: 'urgent', priority: 'urgent' }] }, deps);
  await giveTheTasksAWorkflowMakes({ database: 'tasks', workflow, tasks: rows }, deps);
  const resource = recordsInTables(runSql);
  const taker = 'ai:puller-one';
  await resource('@own-records', 'records:write', { records: [{ id: taker, type: 'user', value: { name: taker, kind: 'chat', live: { seen_at: new Date().toISOString() } }, expected: null }] });
  const rest = async (address, method, call) => ({ result: await takeATask({ input: call.input, task: {} }) });
  const through = recordsInTables(runSql, { rest });
  const first = await runTaskMove(through, { tool: 'tool:take-a-task', input: { as: taker }, key: 'take-first',
    read: { tasks: { statuses: ['To do'], matching: [{ sent_by: { in: [workflow] } }, { 'source.ref': { in: [workflow] } }] }, ids: [{ type: 'user', id: taker }] } });
  assert.equal(first.result.taken.id, `record:calendar-task:${taskKeyOf(workflow, 'alpha')}`);
  const records = await readFor(through, { tasks: { statuses: ['To do'], matching: [{ 'source.ref': { in: ['workflow:other-work'] } }] } });
  assert.deepEqual(records.map(record => record.id), ['record:calendar-task:other-work.urgent'], 'the other list waits, untouched');
});

test('only a bounded batch of named tasks for one workflow is accepted', () => {
  assert.throws(() => checkedInput({ database: 'tasks', workflow, tasks: rows, sql: 'select 1' }), /No record, SQL/);
  assert.throws(() => checkedInput({ database: 'tasks', workflow: 'pull-in-a-creator', tasks: rows }), /workflow must be/);
  assert.throws(() => checkedInput({ database: 'tasks', workflow, tasks: [] }), /1 to 500/);
  assert.throws(() => checkedInput({ database: 'tasks', workflow, tasks: [{ key: 'a' }, { key: 'a' }] }), /its own key/);
  assert.throws(() => checkedInput({ database: 'tasks', workflow, tasks: Array.from({ length: 501 }, (_, i) => ({ key: `k${i}` })) }), /1 to 500/);
});
