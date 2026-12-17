// One batch of tasks a workflow makes is kept through the real produced-task owner and table store, each with its one made
// history row; the same rows given again give nothing new, and a take of whatever is next of that list follows its order.
// All records below are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { confirmStatements, checkedInput, giveTheTasksAWorkflowMakes, taskKeyOf } from '../do-work/give-the-tasks-a-workflow-makes.mjs';
import { recordsInTables, readFor, runTaskMove } from '../run-a-task-move.mjs';
import { prepareProducedTask, takeATask } from '../task-moves.mjs';
import { storeTables } from './store-tables.mjs';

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
  // Every other table the task rules keep records in (task-moves.json rows_in_tables), made from the rules themselves.
  await db.exec(storeTables());
  const runSql = async (sql, params) => (await db.query(sql, params)).rows;
  let clock = Date.parse('2026-12-13T12:00:00Z');
  const commit = statements => db.transaction(async tx => {
    for (const { sql, params } of statements) await tx.query(sql, params);
  });
  const deps = { runSql, commit, recordsInTables, prepareProducedTask, rules, now: () => new Date(clock) };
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

test('replay preserves the current claim and rejects changed work before giving siblings', async t => {
  const { db, deps, later } = await fixture(t);
  const task = { ...rows[0], input: { request: 'A', depends_on: ['one', 'two'] } };
  const give = tasks => giveTheTasksAWorkflowMakes({ database: 'tasks', workflow, tasks }, deps);
  await give([task]);
  await db.exec("update calendar_tasks set status='In progress', taken_by='person:owner'; delete from task_changes");
  later();
  for (const changed of [{ input: { ...task.input, request: 'private B' } }, { input: { ...task.input, depends_on: ['two', 'one'] } },
    { outcome: 'other' }, { title: 'other' }, { description: 'other' }]) {
    await assert.rejects(give([rows[1], { ...task, ...changed }]), e => /different work/.test(e.message) && !e.message.includes('private B'));
  }
  assert.equal((await db.query('select * from task_changes')).rows.length, 0);
  const same = await give([{ ...task, input: { depends_on: ['one', 'two'], request: 'A' } }]);
  assert.equal(same.already_there, 1);
  assert.deepEqual((await db.query('select status,taken_by from calendar_tasks')).rows, [{ status: 'In progress', taken_by: 'person:owner' }]);
  await db.exec("update calendar_tasks set status='Done', details=details-'source'");
  await assert.rejects(give([task]), /different work/);
});

test('a changed or missing task or history between giving and reading cannot be confirmed', async t => {
  const { db, deps } = await fixture(t);
  for (const statement of ["update calendar_tasks set outcome='changed'", 'delete from calendar_tasks', 'delete from task_changes']) {
    await db.exec('delete from calendar_tasks; delete from task_changes');
    const commit = async statements => {
      await deps.commit(statements);
      await db.exec(statement);
    };
    await assert.rejects(giveTheTasksAWorkflowMakes({ database: 'tasks', workflow, tasks: [rows[0]] }, { ...deps, commit }), /different work|confirm/);
  }
});

test('the last of 500 obligations is checked without a per-task replay lookup', async t => {
  const { db, deps } = await fixture(t);
  const tasks = Array.from({ length: 500 }, (_, i) => ({ key: 'k' + i, input: { i } }));
  const input = { database: 'tasks', workflow, tasks };
  await giveTheTasksAWorkflowMakes(input, deps);
  let queries = 0;
  const runSql = (...args) => { queries++; return deps.runSql(...args); };
  assert.equal((await giveTheTasksAWorkflowMakes(input, { ...deps, runSql })).already_there, 500);
  assert.equal(queries, 1);
  tasks[499].input.i++;
  await assert.rejects(giveTheTasksAWorkflowMakes(input, deps), /different work/);
  assert.equal((await db.query('select count(*)::int n from task_changes')).rows[0].n, 500);
});

test('two missing-history repairs recheck after locking and duplicate history fails closed', async t => {
  const { db, deps } = await fixture(t);
  const give = () => giveTheTasksAWorkflowMakes({ database: 'tasks', workflow, tasks: rows }, deps);
  await give();
  await db.exec('delete from task_changes');
  await Promise.all([give(), give()]);
  assert.equal((await db.query('select * from task_changes')).rows.length, rows.length);
  await db.exec('insert into task_changes (task_id, kind) select task_id, kind from task_changes limit 1');
  await assert.rejects(give(), /duplicate task receipts/);
});

test('the installed local SQL transaction response must confirm every statement in order', () => {
  const one = { statement: 0, rows: [{ id: 'test' }] }, two = { statement: 1, rows: [] };
  const answer = statements => ({ exit_code: 0, result: { statements } });
  confirmStatements(answer([one, two]), 2);
  for (const changed of [null, answer([one]), answer([two, one]), answer([one, one]),
    answer([one, { ...two, error: 'refused' }]), { ...answer([one, two]), exit_code: 1 }]) {
    assert.throws(() => confirmStatements(changed, 2), /confirm/);
  }
});

test('a truncated preflight never becomes permission to create the missing rows', async t => {
  const { deps } = await fixture(t);
  let calls = 0;
  const runSql = async () => { calls++; return []; };
  await assert.rejects(giveTheTasksAWorkflowMakes({ database: 'tasks', workflow, tasks: rows }, { ...deps, runSql }), /incomplete/);
  assert.equal(calls, 1);
});
