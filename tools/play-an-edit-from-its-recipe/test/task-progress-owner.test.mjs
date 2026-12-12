import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { ALL_VERSION_RUNS_SQL, CHECKS_SQL, VERSION_SQL, stagesOf } from '../do-work/play-an-edit.mjs';

// Bounded canonical snapshot read 2026-12-12: the run waits for a human/agent step while its actual task is being worked.
// The task's accepted audience evidence and later take are real records, not statuses inferred from a workflow definition.
const run = '1797062612-63985446268000-workflow_make-one-piece-of-content-from-audience-to-publish';
const workflow = 'workflow:make-one-piece-of-content-from-audience-to-publish';
const prefix = value => `record:calendar-task:step-wf-${value}:`;
const titleTask = prefix(run) + 'titles-and-hooks';
const audienceTask = prefix(run) + 'audience';
const claimant = 'ai:chatgpt-63afea118293-video-a';
const head = '1f:6a5b294e736905fd53c96862ee5b60503c6e1c4bf7f150053b6f4442ed25a52d';
const piece = 'dec04-forehand-inside-out-release';
const evidence = 'Prepared audience answer: 1f:d8cd3f1242011973f8644d9efeb7123f0e6509f3fbfd1a4f3657f65c824c35d6; 36701 bytes; saved and read back exactly.';
const observedRun = { run_id: run, workflow, status: 'paused', waiting: ['titles-and-hooks'],
  started_at: '2026-12-12T08:03:32.000Z', updated_at: '2026-12-12T17:31:14.873Z',
  request: `Dec 4 short thing:ethos:piece:${piece} enters at the top of the content workflow` };

async function fixture({ extraRuns = [], named = [run] } = {}) {
  const db = new PGlite();
  await db.exec(`
    create table calendar_tasks (id text primary key, title text, plain_title text, plain_detail text, parent_id jsonb,
      status text, waiting_on text, made_at timestamptz, changed_at timestamptz, evidence text, assignees jsonb, taken_by text);
    create table task_changes (id serial primary key, task_id text, at timestamptz, kind text, status text, title text);
    create table task_statuses (name text, mark text, tone text, counts_as_done boolean, closed boolean, place integer);
    create table task_shows (task_id text, ref text, label text, made_at timestamptz);
    create table task_facts (id serial primary key, task_id text, kind text, said text, number numeric, of_number numeric, at timestamptz);
    create table task_fact_kinds (name text, label text, place integer, tone text);
    insert into task_statuses values ('To do','todo',null,false,false,1),('In progress','doing',null,false,false,2),
      ('Waiting','unknown',null,false,false,3),('Done','done',null,true,true,4),('Not started','todo',null,false,false,5);
    insert into task_fact_kinds values ('next','Next',1,null);
  `);
  const addTask = async ({ id, title = id, parent = null, status = 'In progress', waiting = null, proof = null, actor = null, at = '2026-12-12T20:28:47.227Z' }) => {
    await db.query('insert into calendar_tasks values ($1,$2,$2,null,$3,$4,$5,$6,$6,$7,$8,$9)',
      [id, title, parent == null ? null : JSON.stringify([parent]), status, waiting, at, proof, JSON.stringify(actor ? [actor] : []), actor]);
    await db.query('insert into task_changes(task_id,at,kind,status) values ($1,$2,$3,$4)', [id, at, 'take', status]);
  };
  await addTask({ id: titleTask, title: 'Titles and hooks', actor: claimant });
  await addTask({ id: audienceTask, title: 'Audience research', status: 'Done', actor: 'ai:chatgpt-7c14dbe54da4-on-cloud', proof: evidence, at: '2026-12-12T09:42:10.175Z' });
  await db.query('insert into task_changes(task_id,at,kind,status) values ($1,$2,$3,$4)', [titleTask, '2026-12-12T17:30:37.479Z', 'made', 'To do']);
  await db.query('insert into task_shows values ($1,$2,$3,$4)', [audienceTask, 'https://example.test/kept-audience-evidence', 'Audience evidence', '2026-12-12T09:42:10.175Z']);
  await db.query('insert into task_facts(task_id,kind,said,at) values ($1,$2,$3,$4)', [titleTask, 'next', 'Finish the original titles and hooks answer', '2026-12-12T20:28:47.227Z']);
  const calls = [];
  const ask = async (database, sql, params) => {
    calls.push({ database, sql, params });
    if (sql === VERSION_SQL) return [{ id: head, piece_id: `thing:ethos:piece:${piece}`, note: {}, made_at: '2026-12-12T02:22:17.878Z' }];
    if (sql === CHECKS_SQL) return [];
    if (sql === ALL_VERSION_RUNS_SQL) return named.map(r => ({ r }));
    if (sql.startsWith('with named as')) return [{ data: { runs: [observedRun, ...extraRuns], answered: [],
      definitions: [{ recipe: workflow, steps: [{ id: 'audience' }, { id: 'titles-and-hooks' }, { id: 'script' }, { id: 'edit', names: ['workflow:make-one-piece-edit'] }] }],
      statuses: (await db.query('select * from task_statuses order by place')).rows } }];
    // The production task-page SQL, including its owner-constrained CTEs, runs unchanged in PostgreSQL here.
    if (database === 'shared_runs') return (await db.query(sql, params)).rows;
    throw new Error('Unexpected database read: ' + database);
  };
  const read = (clientAccess = null) => stagesOf({ database: 'ethos_for_who_runs_it', runsDatabase: 'shared_runs', piece, version: head, clientAccess }, ask);
  return { db, addTask, calls, read };
}

test('the actual task state, claimant, evidence and recorded history survive a paused workflow projection', async () => {
  const f = await fixture();
  try {
    const data = await f.read();
    const task = data.tasks.find(t => t.id === titleTask);
    assert.ok(task, 'the original calendar task is kept under its stable identity');
    assert.equal(task.status, 'In progress'); assert.equal(task.taken_by, claimant);
    assert.deepEqual(task.assignees, [claimant]);
    assert.equal(data.tasks.find(t => t.id === audienceTask).evidence, evidence);
    assert.equal(data.tasks.some(t => t.id === `stage:${run}:titles-and-hooks`), false, 'there is no second synthetic Waiting row for the same task');
    const taskChanges = data.changes.filter(c => c.task === titleTask);
    assert.deepEqual(taskChanges.map(c => [new Date(c.at).toISOString(),c.kind,c.status]), [
      ['2026-12-12T17:30:37.479Z','made','To do'], ['2026-12-12T20:28:47.227Z','take','In progress']]);
    assert.equal(taskChanges.some(c => Date.parse(c.at) === Date.parse(observedRun.updated_at)), false, 'a run update is not invented as this task transition');
    assert.equal(data.shows[0].task, audienceTask); assert.equal(data.facts[0].task, titleTask);
    assert.equal(data.fact_kinds[0].name, 'next');
    assert.equal(data.tasks.find(t => t.id === `stage:${run}:script`).status, 'Not started', 'unmaterialized stages remain visible');
  } finally { await f.db.close(); }
});

test('the existing client run boundary constrains native tasks, history, shows and facts before they leave SQL', async () => {
  const foreign = '88-99-workflow_other-client', similar = run + '-other';
  const f = await fixture({ extraRuns: [{ ...observedRun, run_id: foreign, request: observedRun.request }] });
  try {
    for (const id of [prefix(foreign) + 'titles-and-hooks', prefix(similar) + 'titles-and-hooks']) {
      await f.addTask({ id, title: 'FOREIGN SECRET', proof: 'FOREIGN SECRET', actor: 'FOREIGN SECRET' });
      await f.db.query('insert into task_shows values ($1,$2,$3,$4)', [id, 'https://example.test/FOREIGN-SECRET', 'FOREIGN SECRET', '2026-12-12T20:28:47.227Z']);
      await f.db.query('insert into task_facts(task_id,kind,said,at) values ($1,$2,$3,$4)', [id, 'next', 'FOREIGN SECRET', '2026-12-12T20:28:47.227Z']);
    }
    const data = await f.read({ client: 'pursuit:ethos', database: 'ethos_for_who_runs_it', team: 'team-of-ethos' });
    assert.ok(data.tasks.some(t => t.id === titleTask));
    assert.equal(JSON.stringify(data).includes('FOREIGN'), false);
    assert.equal(data.tasks.some(t => t.id === `run:${foreign}`), false);
    const taskRead = f.calls.find(c => c.sql.includes('scoped_tasks'));
    assert.deepEqual(taskRead.params, [[run]], 'only the already-authorized run is sent to the owner reader');
    const direct = (await f.db.query(taskRead.sql, taskRead.params)).rows;
    assert.equal(JSON.stringify(direct).includes('FOREIGN'), false, 'foreign rows are never returned for later client-side filtering');
  } finally { await f.db.close(); }
});

test('native parent links, waits and nested identities are preserved without guessing hierarchy from step names', async () => {
  const f = await fixture();
  try {
    const child = prefix(run) + 'titles-and-hooks#again';
    await f.addTask({ id: child, parent: titleTask, waiting: 'The original provider receipt', proof: 'The provider has not answered', actor: claimant });
    const data = await f.read();
    const row = data.tasks.find(t => t.id === child);
    assert.ok(row);
    assert.equal(row.parent, titleTask); assert.equal(row.waiting_on, 'The original provider receipt');
    assert.equal(row.evidence, 'The provider has not answered');
    assert.equal(data.tasks.filter(t => t.id === child).length, 1);
    assert.equal(data.tasks.find(t => t.id === titleTask).parent, `run:${run}`, 'a native row without an owner parent stays in its known run');
  } finally { await f.db.close(); }
});

test('a run nested under a materialized native stage keeps a real parent when the synthetic stage is replaced', async () => {
  const editRun = '44-55-workflow_make-one-piece-edit';
  const f = await fixture({ named: [run, editRun], extraRuns: [{ ...observedRun, run_id: editRun, workflow: 'workflow:make-one-piece-edit' }] });
  try {
    const editTask = prefix(run) + 'edit';
    await f.addTask({ id: editTask, title: 'Edit the original timeline', actor: claimant });
    const data = await f.read();
    assert.equal(data.tasks.find(t => t.id === `run:${editRun}`).parent, editTask);
    assert.equal(data.tasks.some(t => t.id === `stage:${run}:edit`), false);
    const ids = new Set(data.tasks.map(t => t.id));
    assert.ok(data.tasks.every(t => t.parent === null || ids.has(t.parent)), 'no deleted synthetic parent leaves an orphan');
  } finally { await f.db.close(); }
});

test('native and synthetic history are ordered by the same UTC instant in every database time zone, retaining microseconds', async () => {
  const f = await fixture();
  try {
    await f.db.query('insert into task_changes(task_id,at,kind,status) values ($1,$2,$3,$4)', [titleTask, '2026-12-12T17:31:14.873001Z', 'status', 'Waiting']);
    await f.db.query('insert into task_changes(task_id,at,kind,status) values ($1,$2,$3,$4)', [titleTask, '2026-12-12T17:31:14.873002Z', 'status', 'In progress']);
    const project = data => data.changes.map(c => [c.task, c.at, c.kind, c.status]);
    await f.db.exec("set time zone 'UTC'");
    const baseline = project(await f.read());
    for (const zone of ['America/Chicago', 'Asia/Kathmandu', 'Pacific/Auckland']) {
      await f.db.exec("set time zone '" + zone + "'");
      assert.deepEqual(project(await f.read()), baseline, zone + ' must not change the ordering or identities');
    }
    const stage = baseline.findIndex(c => c[0] === 'stage:' + run + ':script' && c[2] === 'made');
    const before = baseline.findIndex(c => c[0] === titleTask && c[1] === '2026-12-12T17:31:14.873001Z');
    const after = baseline.findIndex(c => c[0] === titleTask && c[1] === '2026-12-12T17:31:14.873002Z');
    assert.ok(stage >= 0 && before > stage && after > before);
    const timestamps = baseline.map(c => c[1]);
    assert.deepEqual(timestamps, [...timestamps].sort(), 'mixed native and synthetic timestamps sort chronologically');
  } finally { await f.db.close(); }
});
