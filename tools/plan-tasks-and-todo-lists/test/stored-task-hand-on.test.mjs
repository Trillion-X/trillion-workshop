// The stored adapter must read every hand-on recipient through the existing table owner,
// then keep the task and its history in the same guarded write. All records below are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { moveStoredTask } from '../do-work/move-a-stored-task.mjs';
import { recordsInTables, readFor, runTaskMove } from '../run-a-task-move.mjs';
import { takeATask, changeATask } from '../task-moves.mjs';
import { storeTables } from './store-tables.mjs';

const actor = 'ai:stored-handoff-maker';
const recipient = 'ai:stored-handoff-reviewer';
const event = 'a'.repeat(128) + ':fix-the-target:' + 'b'.repeat(64);
const id = 'record:calendar-task:step-' + event;
const take = { database: 'existing_task_database', as: actor, id, claim_key: 'stored-handoff-take' };
const now = () => new Date('2026-12-12T10:01:00Z');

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
  let beforeWrite, afterWrite;
  const calls = [];
  const runSql = async (sql, params) => {
    calls.push({ sql, params: structuredClone(params) });
    const guarded = sql.startsWith('with guard_');
    if (guarded && beforeWrite) { const change = beforeWrite; beforeWrite = null; await change(db); }
    const result = await db.query(sql, params);
    if (guarded && afterWrite) { const change = afterWrite; afterWrite = null; await change(db); }
    return result.rows;
  };
  const resource = recordsInTables(runSql);
  const original = { title: 'Review the original change', status: 'To do', priority: 'medium', assignees: [actor],
    sent_by: 'ai:original-requester', sent_at: '2026-12-12T10:00:00Z',
    asks: { do: 'Read the complete change and preserve its exact evidence.', checks: [], submit: { required: ['found', 'open'] } },
    told_as: { source: 'workflow-step-answered', event_id: event, payload: { run: 'original-run', step: 'fix-the-target' } },
    original_evidence: { head: 'c'.repeat(40), values: ['preserve', 17, null] } };
  const people = [actor, recipient].map(person => ({ id: person, type: 'user', value: {
    name: person, kind: 'chat', can: ['read', 'code'], live: { seen_at: '2026-12-12T10:00:00Z' } }, expected: null }));
  await resource('@own-records', 'records:write', { records: [{ id, type: 'calendar-task', value: original, expected: null }, ...people] });
  const deps = { runSql, recordsInTables, readFor, runTaskMove, takeATask, changeATask, now };
  const claimed = await moveStoredTask(take, deps);
  assert.equal(claimed.claimed, true);
  const hand = { ...take, action: 'hand-on', claim_key: 'stored-handoff-transfer', assignees: [recipient],
    taken_at: claimed.taken_at, because: 'The registered reviewer owns this review.' };
  const read = target => resource('@own-records', 'records:read', { id: target ?? id });
  const history = async () => (await db.query('select kind, superseded_because from task_changes order by id')).rows
    .map(row => ({ kind: row.kind, evidence: JSON.parse(row.superseded_because) }));
  return { db, calls, resource, deps, original, hand, claimed, read, history,
    beforeNextWrite: change => { beforeWrite = change; }, afterNextWrite: change => { afterWrite = change; } };
}

test('stored hand-on reads a registered recipient, preserves the original native ask and records one guarded transfer', async t => {
  const f = await fixture(t), before = await f.read();
  assert.ok(id.length > 200);
  const result = await moveStoredTask(f.hand, f.deps);
  assert.equal(result.moved, true);
  assert.equal(result.written_record_verified, true);
  const after = await f.read();
  assert.deepEqual(after.assignees, [recipient]);
  assert.equal(after.status, 'To do');
  assert.equal(after.taken_by, undefined);
  assert.equal(after.taken_at, undefined);
  for (const field of ['asks', 'told_as', 'original_evidence', 'take_request', 'sent_by', 'sent_at']) assert.deepEqual(after[field], before[field], field);
  assert.equal(after.released_taken_at, f.claimed.taken_at);
  assert.equal(after.handed_on.by, actor);
  const history = await f.history();
  assert.deepEqual(history.map(row => row.kind), ['take', 'hand-on']);
  assert.equal(history[1].evidence.by, actor);
  assert.equal(history[1].evidence.request_key, f.hand.claim_key);
  assert.equal(history[1].evidence.before.details.asks.do, f.original.asks.do);
  assert.equal(history[1].evidence.after.details.asks.do, f.original.asks.do);
  const replay = await moveStoredTask(f.hand, f.deps);
  assert.equal(replay.moved, true);
  assert.equal((await f.history()).length, 2, 'the same logical transfer cannot append history twice');
});

test('stored hand-on keeps exact claim, move-rule, registration and assignee validation', async t => {
  const f = await fixture(t), before = await f.read();
  for (const [patch, reason] of [
    [{ taken_at: '2026-12-12T09:00:00Z' }, /exact current claim/],
    [{ as: recipient }, /rule for "hand-on"/],
    [{ assignees: ['ai:no-existing-record'] }, /not among the records handed in/],
    [{ assignees: [recipient, recipient] }, /named twice/],
    [{ assignees: [null] }, /assignee/],
  ]) {
    await assert.rejects(moveStoredTask({ ...f.hand, ...patch }, f.deps), reason);
    assert.deepEqual(await f.read(), before);
    assert.equal((await f.history()).length, 1);
  }
});

test('stored hand-on refuses a recipient removed or changed before the atomic task and history write', async t => {
  for (const mutation of ['delete', 'change']) {
    const f = await fixture(t), before = await f.read();
    f.beforeNextWrite(db => mutation === 'delete'
      ? db.query('delete from users where id=$1', [recipient])
      : db.query("update users set live = '{\"seen_at\":\"2026-12-12T10:02:00Z\"}' where id=$1", [recipient]));
    const result = await moveStoredTask(f.hand, f.deps);
    assert.equal(result.moved, false, mutation);
    assert.equal(result.kept, false, mutation);
    assert.equal(result.reason, 'changed');
    assert.deepEqual(await f.read(), before);
    assert.equal((await f.history()).length, 1);
  }
});

test('stored hand-on preserves intervening task and acting-user changes under the same write guards', async t => {
  for (const target of ['task', 'actor']) {
    const f = await fixture(t), before = await f.read();
    f.beforeNextWrite(db => target === 'task'
      ? db.query("update calendar_tasks set details=jsonb_set(details,'{new_evidence}','\"Keep this later evidence\"') where id=$1", [id])
      : db.query("update users set live = '{\"seen_at\":\"2026-12-12T10:02:00Z\"}' where id=$1", [actor]));
    const result = await moveStoredTask(f.hand, f.deps);
    assert.equal(result.moved, false, target);
    assert.equal(result.reason, 'changed');
    const after = await f.read();
    assert.deepEqual(after.assignees, before.assignees);
    assert.equal(after.taken_at, before.taken_at);
    assert.deepEqual(after.asks, before.asks);
    if (target === 'task') assert.equal(after.new_evidence, 'Keep this later evidence');
    assert.equal((await f.history()).length, 1);
  }
});

test('stored hand-on uses the real recipient record type and never fabricates a user row', async t => {
  const f = await fixture(t);
  const taskRecipient = 'record:calendar-task:existing-recipient';
  await f.resource('@own-records', 'records:write', { records: [{ id: taskRecipient, type: 'calendar-task',
    value: { title: 'A stored record that can receive work', status: 'To do' }, expected: null }] });
  const before = await f.read(taskRecipient);
  const result = await moveStoredTask({ ...f.hand, assignees: [taskRecipient] }, f.deps);
  assert.equal(result.moved, true);
  assert.deepEqual((await f.read()).assignees, [taskRecipient]);
  assert.deepEqual(await f.read(taskRecipient), before);
  assert.equal((await f.db.query('select count(*) as n from users where id=$1', [taskRecipient])).rows[0].n, 0);
});

test('empty and self hand-on preserve existing owner semantics with no duplicate recipient reads or guards', async t => {
  for (const assignees of [[], [actor]]) {
    const f = await fixture(t);
    const result = await moveStoredTask({ ...f.hand, assignees }, f.deps);
    assert.equal(result.moved, true);
    assert.deepEqual((await f.read()).assignees, assignees);
    assert.equal((await f.history()).length, 2);
  }
});

test('a hand-on write whose task changes before readback is not a verified current transfer', async t => {
  const f = await fixture(t);
  f.afterNextWrite(db => db.query("update calendar_tasks set status='Not needed' where id=$1", [id]));
  const result = await moveStoredTask(f.hand, f.deps);
  assert.equal(result.kept, true);
  assert.equal(result.moved, false);
  assert.equal(result.written_record_verified, false);
  assert.equal(result.reason, 'task-changed-before-readback');
  assert.equal((await f.history()).length, 2);
});

test('the owner answers record type only when asked and preserves existing value and metadata reads', async t => {
  const f = await fixture(t);
  const value = await f.read(recipient);
  assert.deepEqual(await f.resource('@own-records', 'records:read', { id: recipient, with_type: true }), { type: 'user', value });
  assert.deepEqual(await f.resource('@own-records', 'records:read', { id: recipient, with_metadata: true }), { value });
  const taskValue = await f.read();
  const metadata = await f.resource('@own-records', 'records:read', { id, with_metadata: true });
  assert.deepEqual(metadata.value, taskValue);
  assert.equal(typeof metadata.changed_at, 'string');
  assert.equal(metadata.type, undefined);
  assert.equal(await f.resource('@own-records', 'records:read', { id: 'ai:absent', with_type: true }), null);
});
