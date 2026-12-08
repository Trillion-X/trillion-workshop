// Preserve the shared row-store filtering checks independently of the retired task worker.
// All data is synthetic; no account calls, claims or worker launches occur.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { takesUnassigned, takerCard, taskCaller, tasksThisWorkerMayTake } from '../harness/take-open-work.mjs';
import { recordsInTables } from '../../plan-tasks-and-todo-lists/run-a-task-move.mjs';
import base from '../harness/take-open-work.json' with { type: 'json' };

const NOW = new Date('2026-11-24T08:00:00.000Z');
const ENGINE_STEPS = [{ 'told_as.source': ['workflow-step-answered'], for: ['anyone', 'ai'], 'asks.submit': true, 'asks.checks': false }];
const settingsFor = (take_unassigned_when = []) => ({ ...base, computer_name: 'Reads Fixture', tasks_store: 'tasks-store', 
  triage: undefined, work_mcp: undefined, tasks: { ...base.tasks, take_unassigned_when } });
const meOf = () => 'ai:synthetic-direct-actor';
async function readMatching(direct, settings) {
  const work = [];
  for (const status of ['To do', 'In progress', 'Waiting']) {
    let after = null;
    do {
      const page = await direct('@own-records', 'records:list', { type: 'calendar-task', where: { status },
        matching: tasksThisWorkerMayTake(settings, [meOf()]), limit: 50, ...(after ? { after } : {}) });
      work.push(...page.records.map(row => ({ handoff_id: row.id })));
      after = page.next ?? null;
    } while (after);
  }
  return { work };
}

async function store() {
  const db = new PGlite();
  await db.exec(`create table calendar_tasks (id text primary key, title text, description text, status text, priority text, assignees jsonb,
    sent_by text, sent_at text, taken_by text, taken_at text, finished_by text, finished_at text, outcome text, result text, summary text,
    details jsonb, plain_title text, made_at timestamptz, changed_at timestamptz);`);
  const statements = [];
  const direct = recordsInTables(async (sql, params) => {
    statements.push(sql);
    return (await db.query(sql, params)).rows;
  });
  const add = (id, status, { assignees = [], taken_by = null, sent_by = null, details = {} } = {}) => db.query(
    'insert into calendar_tasks (id, title, status, assignees, taken_by, sent_by, details) values ($1, $1, $2, $3::jsonb, $4, $5, $6::jsonb)', [id, status, JSON.stringify(assignees), taken_by, sent_by, JSON.stringify(details)]);
  const caller = settings => readMatching(direct, settings);
  return { db, add, statements, caller };
}

async function crowd(db, others) {
  // 2,000 handed to nobody, 700 to other named agents, 300 in progress under other agents: 3,000 tasks, none for this worker.
  await db.query(`insert into calendar_tasks (id, title, status, assignees, details)
    select 'calendar-task:nobody-' || g, 'n', 'To do', '[]'::jsonb, '{"for": "person"}'::jsonb from generate_series(1, 2000) g`);
  await db.query(`insert into calendar_tasks (id, title, status, assignees, details)
    select 'calendar-task:named-' || g, 'n', 'To do', jsonb_build_array($1::text || g), '{}'::jsonb from generate_series(1, 700) g`, [others]);
  await db.query(`insert into calendar_tasks (id, title, status, assignees, taken_by, details)
    select 'calendar-task:busy-' || g, 'n', 'In progress', jsonb_build_array($1::text || g), $1::text || g, '{}'::jsonb from generate_series(1, 300) g`, [others]);
}

const step = (extra = {}) => ({ told_as: { source: 'workflow-step-answered' }, for: 'anyone', asks: { do: 'Say ready', submit: { type: 'object' }, checks: [] }, ...extra });

test('the shared store filters 3,000 unrelated tasks from the synthetic direct actor, in a few statements', async () => {
  const settings = settingsFor();
  const me = meOf(settings);
  const { db, add, statements, caller } = await store();
  await crowd(db, 'ai:someone-else-');
  await add('calendar-task:assigned-1', 'To do', { assignees: [me] });
  await add('calendar-task:assigned-2', 'To do', { assignees: ['ai:another', me] });
  await add('calendar-task:held', 'In progress', { assignees: [me], taken_by: me });
  await add('calendar-task:held-unnamed', 'In progress', { taken_by: me });
  await add('calendar-task:parked', 'Waiting', { assignees: [me], details: { continuation: { owner: me, after: '2026-11-25T08:00:00.000Z' } } });
  await add('calendar-task:turn', 'To do', { details: { source: { kind: 'chat', ref: 'claude-code:abc' } } });

  const { work } = await caller(settings);
  assert.deepEqual(work.map(task => task.handoff_id).sort(), ['calendar-task:assigned-1', 'calendar-task:assigned-2', 'calendar-task:held', 'calendar-task:held-unnamed', 'calendar-task:parked', 'calendar-task:turn']);
  assert.ok(statements.length <= 8, `${statements.length} statements for 6 own tasks among 3,006`);
  assert.ok(statements.every(sql => /where /.test(sql) && /@>/.test(sql)), 'every read is filtered by the store');

  // The same pass without the filter reads all of them a page at a time: the crowd is large enough to show the difference.
  const unfiltered = [];
  let after = null;
  do {
    const sql = `select id from calendar_tasks where status = $1 ${after ? 'and id > $2' : ''} order by id limit 101`;
    const rows = (await db.query(sql, after ? ['To do', after] : ['To do'])).rows;
    unfiltered.push(rows.length);
    after = rows.length > 100 ? rows[99].id : null;
  } while (after);
  assert.ok(unfiltered.length >= 20, `${unfiltered.length} pages without the filter`);
  await db.close();
});

test('tasks that name nobody are read only when a shape of tasks.take_unassigned_when fits them (and the shipped list reads none)', async () => {
  const shipped = settingsFor();
  assert.deepEqual(base.tasks.take_unassigned_when, []);
  const { db, add, caller } = await store();
  await crowd(db, 'ai:someone-else-');
  await add('calendar-task:step-a', 'To do', { details: step() });
  await add('calendar-task:step-b', 'To do', { details: step({ for: 'ai' }) });
  await add('calendar-task:step-checked', 'To do', { details: step({ asks: { do: 'x', submit: { type: 'object' }, checks: [{ id: 'c' }] } }) });
  await add('calendar-task:step-person', 'To do', { details: step({ for: 'person' }) });
  await add('calendar-task:plain', 'To do', { details: {} });
  assert.deepEqual((await caller(shipped)).work, []);
  const declared = settingsFor(ENGINE_STEPS);
  const { work } = await caller(declared);
  assert.deepEqual(work.map(task => task.handoff_id).sort(), ['calendar-task:step-a', 'calendar-task:step-b']);
  await db.close();
});

test('the store\'s filter is the rule plan() applies: a model of it over varied tasks reads the same ids', async () => {
  const shapes = [...ENGINE_STEPS, { for: ['person'], 'told_as.source': false }, { sent_by: ['ai:sender'] }];
  const settings = settingsFor(shapes);
  const me = meOf(settings);
  const { db, add, caller } = await store();
  const cases = [
    { assignees: [me] }, { assignees: ['ai:other'] }, { assignees: ['ai:other', me] }, { assignees: [] }, { taken_by: me, assignees: ['ai:other'] },
    { taken_by: 'ai:other', assignees: [] }, { details: step() }, { details: step({ for: 'person' }) }, { details: { for: 'person' } },
    { details: { for: 'person', told_as: { source: 'workflow-step-answered' } } }, { details: { for: 'person', told_as: { source: '' } } },
    { details: { for: 'person', told_as: {} } }, { details: { for: 'person', told_as: null } }, { details: { continuation: { owner: me } } },
    { details: { continuation: { owner: 'ai:other' } } }, { details: { source: { kind: 'chat', ref: 'claude-code:x' } } }, { details: { source: { kind: 'chat', ref: '' } } },
    { details: { source: { kind: 'mail', ref: 'm' } } }, { assignees: ['ai:other'], details: { source: { kind: 'chat', ref: 'claude-code:x' } } },
    { details: step({ asks: { do: 'x', submit: false, checks: [] } }) }, { details: step({ asks: { do: 'x', submit: {}, checks: [] } }) },
    { details: step({ asks: { do: 'x', submit: { type: 'object' } } }) }, { details: step({ asks: { do: 'x', submit: { type: 'object' }, checks: null } }) },
    { sent_by: 'ai:sender' }, { sent_by: 'ai:sender', assignees: ['ai:other'] }, { sent_by: 'ai:stranger' },
  ];
  for (const [at, row] of cases.entries()) await add(`calendar-task:case-${String(at).padStart(2, '0')}`, 'To do', row);
  // Fields the store keeps in columns are read as columns: a column value is the value plan() reads at the same path.
  const valueOf = (row, at) => ({ id: `calendar-task:case-${String(at).padStart(2, '0')}`, status: 'To do', assignees: row.assignees ?? [], taken_by: row.taken_by ?? undefined, sent_by: row.sent_by ?? undefined, ...(row.details ?? {}) });
  const model = task => {
    const nobody = task.assignees.length === 0;
    const turn = task.source?.kind === settings.turns.source_kind && typeof task.source.ref === 'string' && task.source.ref !== '';
    return task.assignees.includes(me) || task.taken_by === me || task.continuation?.owner === me || (nobody && (turn || takesUnassigned(task, shapes)));
  };
  const expected = cases.map(valueOf).filter(model).map(task => task.id).sort();
  const { work } = await caller(settings);
  assert.deepEqual(work.map(task => task.handoff_id).sort(), expected);
  assert.ok(expected.length > 8 && expected.length < cases.length, 'the cases include some read and some left');
  await db.close();
});

test('the shared store filters explicitly declared actor shapes without claiming any task', async () => {
  const STEPS = { 'told_as.source': ['wf-step-answered', 'workflow-step-answered'] };
  const settings = { ...settingsFor(), tasks: { ...base.tasks, take_unassigned_when: [], acts_for: [{ id: 'person-account' }, { id_ends_with: '-on-macbook-pro-4', when: STEPS }] } };
  const { db, add, caller } = await store();
  await crowd(db, 'ai:someone-else-');
  await add('calendar-task:step-chat', 'To do', { assignees: ['ai:claude-code-0a95cb9afc5c-on-macbook-pro-4'], details: step({ told_as: { source: 'wf-step-answered' } }) });
  await add('calendar-task:step-person', 'To do', { assignees: ['person-account'], details: step() });
  await add('calendar-task:step-elsewhere', 'To do', { assignees: ['ai:codex-1234567890ab-on-another-mac'], details: step() });
  await add('calendar-task:step-nobody', 'To do', { details: step() });
  await add('calendar-task:handed-between-chats', 'To do', { assignees: ['ai:codex-899639754521-on-macbook-pro-4'] });
  const tasks = caller(settings);
  const { work } = await tasks;
  assert.deepEqual(work.map(task => task.handoff_id).sort(), ['calendar-task:step-chat', 'calendar-task:step-person']);
  await db.close();
});

test('the alternatives name every way a worker acts on a task, and refuse a shape that is not a list of values, true or false', () => {
  const alternatives = tasksThisWorkerMayTake({ turns: { source_kind: 'chat' }, tasks: { take_unassigned_when: [{ for: ['anyone'] }, {}] } }, ['ai:a', 'ai:a', 'user:a']);
  assert.equal(alternatives.length, 2 * 3 + 1 + 2, 'each distinct id is named once per way, then the turns, then each shape');
  assert.deepEqual(alternatives[0], { assignees: { contains: ['ai:a'] } });
  assert.deepEqual(alternatives.at(-1), { assignees: { holds: false } }, 'the shape {} fits every task that names nobody');
  assert.deepEqual(tasksThisWorkerMayTake({ tasks: {} }, ['ai:a']).length, 3, 'with no turns and no shapes only its own tasks are read');
  assert.throws(() => tasksThisWorkerMayTake({ tasks: { take_unassigned_when: [{ for: 'anyone' }] } }, ['ai:a']), /for must be a list of values, true or false/);
  assert.throws(() => tasksThisWorkerMayTake({ tasks: { take_unassigned_when: { for: ['anyone'] } } }, ['ai:a']), /must be a list of task shapes/);
});

 test('retired identity and task adapter cannot access even the synthetic inputs', () => {
  const trap = new Proxy({}, { get() { assert.fail('retired adapter accessed input'); } });
  for (const fn of [taskCaller, takerCard]) assert.throws(() => fn(trap, trap), /Dedicated task taker retired/);
});
