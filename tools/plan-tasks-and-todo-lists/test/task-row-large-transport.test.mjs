// The existing door has a finite body. A small canonical move must not send its unchanged evidence three times.
// Real PostgreSQL still compares and locks the complete original and keeps complete before/after history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { recordsInTables } from '../run-a-task-move.mjs';
import { takeATask } from '../task-moves.mjs';
import { storeTables } from './store-tables.mjs';

const ID = 'record:calendar-task:large-existing-original', WORKER = 'ai:existing-worker';
const NOW = '2026-12-04T12:00:00.000Z', LIMIT = 1_114_112;

async function fixture(t) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`create table calendar_tasks (id text primary key, title text, description text, status text, priority text, assignees jsonb,
    sent_by text, sent_at text, taken_by text, taken_at text, finished_by text, finished_at text, outcome text, result text, summary text,
    details jsonb, plain_title text, made_at timestamptz, changed_at timestamptz, notes text);
    create table users (id text primary key, name text, kind text, can jsonb, live jsonb, details jsonb, moved_from jsonb);
    create table task_changes (id bigint generated always as identity primary key, task_id text, at timestamptz,
      kind text, status text, title text, superseded_because text);`);
  // Every other table the task rules keep records in (task-moves.json rows_in_tables), made from the rules themselves.
  await db.exec(storeTables());
  let beforeWrite = null, loseReply = false, bounded = false;
  const statements = [];
  const sql = async (text, params) => {
    const bytes = Buffer.byteLength(JSON.stringify({ credential_name: 'existing-store', sql: text, params }));
    statements.push({ text, params, bytes });
    if (bounded && bytes > LIMIT) throw new Error('The existing door body limit refused this operation before execution.');
    if (text.startsWith('with guard_') && beforeWrite) { const action = beforeWrite; beforeWrite = null; await action(); }
    const rows = (await db.query(text, params)).rows;
    if (text.startsWith('with guard_') && loseReply) { loseReply = false; throw new Error('The write reply was lost after acceptance.'); }
    return rows;
  };
  const rows = recordsInTables(sql);
  const evidence = { identity: 'existing-files-identity', retained: 'e'.repeat(540_433), earlier_effect: { answer: ['kept', 3], untouched: true } };
  await rows('@own-records', 'records:write', { records: [
    { id: WORKER, type: 'user', expected: null, value: { kind: 'cli', can: ['any'], live: { seen_at: NOW, minutes: 60 } } },
    { id: ID, type: 'calendar-task', expected: null, value: { status: 'To do', title: 'Complete the same original',
      description: 'Use retained effects and finish only remaining obligations.', outcome: 'The original consumer works',
      assignees: [WORKER], sent_by: 'person:original-giver', sent_at: NOW, evidence_packet: evidence,
      obligations: [{ id: 'verify', outcome: 'Verify the actual consumer' }],
      acceptance: { outcome: 'The original consumer works', target: { type: 'user', id: 'user:consumer' },
        rules: [{ id: 'outcome', path: 'ready', equals: [true] }, { id: 'verify', path: 'verified', equals: [true] }] } } },
  ] });
  await db.query('update calendar_tasks set notes=$2 where id=$1', [ID, 'A physical column not owned by the task move.']);
  const read = () => rows('@own-records', 'records:read', { id: ID, with_metadata: true });
  const prepare = async key => {
    const current = await read(), actor = await rows('@own-records', 'records:read', { id: WORKER });
    const answer = await takeATask({ input: { as: WORKER, id: ID, records: [
      { id: ID, type: 'calendar-task', value: current.value }, { id: WORKER, type: 'user', value: actor },
    ] }, task: { request_key: key } }, { now: () => new Date(NOW) });
    return { answer, current, actor };
  };
  const keep = prepared => rows('@own-records', 'records:write', { records: prepared.answer.keep,
    guards: [{ id: ID, type: 'calendar-task', value: prepared.current.value, changed_at: prepared.current.changed_at },
      { id: WORKER, type: 'user', value: prepared.actor }], history: { kind: 'take', by: WORKER, request_key: 'large-original-take' } });
  return { db, rows, read, prepare, keep, statements, evidence, bound: () => { bounded = true; },
    race: action => { beforeWrite = action; }, lose: () => { loseReply = true; } };
}

test('a guarded canonical claim carries unchanged large evidence once and keeps every original/history field', async t => {
  const f = await fixture(t), prepared = await f.prepare('large-original-take'); f.bound();
  assert.ok(prepared.answer.keep.length);
  await f.keep(prepared);
  const statement = f.statements.findLast(row => row.text.startsWith('with guard_'));
  assert.ok(statement.bytes < LIMIT, `the exact claim body is ${statement.bytes} bytes`);
  assert.equal(statement.params.filter(value => typeof value === 'string' && value.includes(f.evidence.retained)).length, 1);
  assert.match(statement.text, /for update/); assert.match(statement.text, /for share/);
  const after = await f.read();
  assert.equal(after.value.status, 'In progress'); assert.equal(after.value.taken_by, WORKER);
  for (const name of ['evidence_packet', 'outcome', 'obligations', 'acceptance', 'sent_by', 'assignees'])
    assert.deepEqual(after.value[name], prepared.current.value[name], name);
  const history = (await f.db.query('select superseded_because from task_changes')).rows.map(row => JSON.parse(row.superseded_because));
  assert.equal(history.length, 1);
  assert.equal(history[0].before.details.evidence_packet.retained, f.evidence.retained);
  assert.equal(history[0].after.details.evidence_packet.retained, f.evidence.retained);
  assert.equal(history[0].after.notes, history[0].before.notes);
});

test('a lost accepted large-claim reply is resolved from the same request without a duplicate take or history', async t => {
  const f = await fixture(t), prepared = await f.prepare('same-retained-key'); f.bound(); f.lose();
  await assert.rejects(f.keep(prepared), /reply was lost/);
  const recovered = await f.prepare('same-retained-key');
  assert.equal(recovered.answer.taken.id, ID);
  assert.deepEqual(recovered.answer.keep ?? [], []);
  assert.equal((await f.db.query('select count(*) as n from task_changes')).rows[0].n, 1);
});

test('another owner or an explicit stop racing a large move still defeats the full original CAS', async t => {
  for (const stop of [false, true]) {
    const f = await fixture(t), prepared = await f.prepare('racing-large-take'); f.bound();
    f.race(() => stop
      ? f.db.query("update calendar_tasks set details=details || '{\"user_stop\":true}'::jsonb,changed_at=clock_timestamp() where id=$1", [ID])
      : f.db.query("update calendar_tasks set status='In progress',taken_by='ai:another-live-worker',taken_at=$2,changed_at=clock_timestamp() where id=$1", [ID, NOW]));
    await assert.rejects(f.keep(prepared), error => error.code === 'original_command_conflict');
    const current = await f.read();
    assert.equal(stop ? current.value.user_stop : current.value.taken_by, stop ? true : 'ai:another-live-worker');
    assert.equal((await f.db.query('select count(*) as n from task_changes')).rows[0].n, 0);
    assert.deepEqual(current.value.evidence_packet, f.evidence);
  }
});

test('details delta preserves null and nested data, removes only declared absent keys and retains SQL-like key text literally', async t => {
  const f = await fixture(t), before = await f.read();
  await f.rows('@own-records', 'records:write', { records: [{ id: ID, type: 'calendar-task',
    expected: { type: 'calendar-task', value: before.value },
    value: { ...before.value, removed_later: 'old', nullable: 'was text', nested: { a: 1, b: 2 } } }] });
  const old = await f.read(), value = { ...old.value, nullable: null, nested: { b: 3 }, "strange'; drop table calendar_tasks; --": ['literal'] };
  delete value.removed_later;
  f.bound();
  await f.rows('@own-records', 'records:write', { records: [{ id: ID, type: 'calendar-task', value,
    expected: { type: 'calendar-task', value: old.value } }],
    guards: [{ id: ID, type: 'calendar-task', value: Object.fromEntries(Object.entries(old.value).reverse()), changed_at: old.changed_at }],
    history: { kind: 'edit', by: WORKER } });
  const current = await f.read(); assert.deepEqual(current.value, value);
  const statement = f.statements.findLast(row => row.text.startsWith('with guard_'));
  assert.equal(statement.params.filter(item => typeof item === 'string' && item.includes(f.evidence.retained)).length, 1);
});

test('an original that itself exceeds the existing door is refused intact rather than truncated or silently externalized', async t => {
  const f = await fixture(t), before = await f.read();
  await f.rows('@own-records', 'records:write', { records: [{ id: ID, type: 'calendar-task',
    expected: { type: 'calendar-task', value: before.value }, value: { ...before.value, evidence_packet: { retained: 'b'.repeat(LIMIT + 1) } } }] });
  const prepared = await f.prepare('too-large-original'); f.bound();
  await assert.rejects(f.keep(prepared), /body limit.*before execution/);
  assert.equal((await f.read()).value.status, 'To do');
  assert.equal((await f.read()).value.evidence_packet.retained.length, LIMIT + 1);
});
