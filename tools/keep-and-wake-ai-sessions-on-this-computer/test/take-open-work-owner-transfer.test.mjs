// The retired dedicated worker is not an acceptance surface. Exercise the existing
// canonical task move and physical SQL store; all data is synthetic and in-memory.
// Historical automatic-worker fixtures remain in Git, including the old recovery policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { recordsInTables, runTaskMove } from '../../plan-tasks-and-todo-lists/run-a-task-move.mjs';
import { takeATask, changeATask, finishATask } from '../../plan-tasks-and-todo-lists/task-moves.mjs';
import { runPass, recoverOwnedRuns, taskCaller } from '../harness/take-open-work.mjs';

const NOW = '2026-12-04T12:00:00.000Z';
const OLD = '2026-12-04T08:00:00.000Z';
const ID = 'record:calendar-task:synthetic-original-outcome';
const OLD_OWNER = 'ai:synthetic-original-owner';
const ME = 'ai:synthetic-authorized-actor';
const CONSUMER = 'user:synthetic-consumer';
const original = () => ({ status: 'In progress', title: 'Restore the original consumer', description: 'Finish only remaining work.',
  outcome: 'The real consumer is ready and installed', assignees: [OLD_OWNER, ME], sent_by: 'person:original-giver', sent_at: OLD,
  taken_by: OLD_OWNER, taken_at: OLD, priority: 'urgent', source: { kind: 'user-conversation', ref: 'chat:original-instructions' },
  obligations: [{ id: 'install', outcome: 'The consumer is installed' }],
  acceptance: { outcome: 'The real consumer is ready and installed', target: { type: 'user', id: CONSUMER },
    rules: [{ id: 'outcome', path: 'ready', equals: [true] }, { id: 'install', path: 'installed', equals: [true] }] },
  evidence: 'Earlier work is kept.' });
const finishCheck = task => ({ target: task.acceptance.target, outcome: task.outcome, checked_at: NOW,
  evidence: [{ ref: CONSUMER, observation: 'Synthetic consumer ready.' }],
  obligations: task.obligations.map(part => ({ ...part, evidence: [{ ref: CONSUMER, observation: 'Synthetic consumer installed.' }] })) });

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`create table calendar_tasks (id text primary key, title text, description text, status text, priority text, assignees jsonb,
    sent_by text, sent_at text, taken_by text, taken_at text, finished_by text, finished_at text, outcome text, result text, summary text,
    details jsonb, plain_title text, made_at timestamptz, changed_at timestamptz, notes text);
    create table users (id text primary key, name text, kind text, can jsonb, live jsonb, details jsonb, moved_from jsonb);
    create table task_changes (id bigint generated always as identity primary key, task_id text, at timestamptz, kind text, status text, title text, superseded_because text);`);
  const sql = async (statement, params) => (await db.query(statement, params)).rows;
  const direct = recordsInTables(sql);
  const get = id => direct('@own-records', 'records:read', { id });
  const put = async (id, type, value) => {
    const before = await get(id);
    await direct('@own-records', 'records:write', { records: [{ id, type, value, expected: before ? { type, value: before } : null }] });
  };
  await put(OLD_OWNER, 'user', { kind: 'chat', can: ['code'], live: { seen_at: OLD, minutes: 60 } });
  await put(ME, 'user', { kind: 'chat', can: ['code'] });
  await put(CONSUMER, 'user', { kind: 'consumer', ready: false, installed: false });
  await put(ID, 'calendar-task', original());
  await db.query('update calendar_tasks set changed_at = $2::timestamptz, notes = $3 where id = $1', [ID, OLD, 'Preserve physical history.']);
  const replies = new Map();
  let race, lose = false;
  const tools = { take: takeATask, change: changeATask, finish: finishATask };
  const resource = async (address, method, input, key) => {
    if (method === 'tools:run') {
      const identity = JSON.stringify(input);
      if (replies.has(key)) {
        const held = replies.get(key);
        assert.equal(identity, held.identity, 'A replay must carry the same original request');
        return structuredClone(held.answer);
      }
      const answer = { exit_code: 0, result: await tools[input.tool]({ input: input.input, task: { request_key: key } }, { now: () => new Date(NOW) }) };
      replies.set(key, { identity, answer: structuredClone(answer) });
      return answer;
    }
    if (method === 'records:write' && race) { const act = race; race = null; await act(); }
    const answer = await direct(address, method, input);
    if (method === 'records:write' && lose) { lose = false; throw new Error('Lost reply after commit'); }
    return answer;
  };
  const read = { ids: [{ id: ID, type: 'calendar-task' }, { id: ME, type: 'user' }, { id: OLD_OWNER, type: 'user' }, { id: CONSUMER, type: 'user' }] };
  const move = (tool, input, key, extra = {}) => runTaskMove(resource, { tool, input: { id: ID, as: ME, ...input }, key, read, ...extra });
  const guard = async () => [{ id: ID, type: 'calendar-task', value: await get(ID), changed_at: OLD }, { id: OLD_OWNER, type: 'user', value: await get(OLD_OWNER) }];
  const history = { by: ME, kind: 'take' };
  return { db, get, put, move, guard, history, race: fn => { race = fn; }, lose: () => { lose = true; },
    task: () => get(ID), historyRows: () => sql('select * from task_changes order by id') };
}

test('canonical guarded transfer keeps original obligations, physical notes and one history row', async t => {
  const w = await fixture(t);
  const r = await w.move('take', {}, 'transfer', { guards: await w.guard(), history: w.history });
  assert.equal(r.kept, true);
  const task = await w.task();
  assert.equal(task.taken_by, ME);
  for (const field of ['source','outcome','obligations','acceptance','evidence','assignees']) assert.deepEqual(task[field], original()[field]);
  const [row] = await w.historyRows();
  const h = JSON.parse(row.superseded_because);
  assert.equal(h.before.taken_by, OLD_OWNER);
  assert.equal(h.after.taken_by, ME);
  assert.equal(h.before.notes, 'Preserve physical history.');
  assert.equal(h.after.notes, h.before.notes);
  assert.equal((await w.historyRows()).length, 1);
});

for (const race of ['heartbeat', 'timestamp', 'stop', 'finished', 'newer-claim']) {
  test('guarded canonical write refuses concurrent ' + race, async t => {
    const w = await fixture(t), guards = await w.guard();
    w.race(async () => {
      if (race === 'heartbeat') await w.put(OLD_OWNER, 'user', { kind: 'chat', can: ['code'], live: { seen_at: NOW, minutes: 60 } });
      else if (race === 'timestamp') await w.db.query('update calendar_tasks set changed_at=$2::timestamptz where id=$1', [ID, NOW]);
      else await w.put(ID, 'calendar-task', { ...await w.task(), ...(race === 'stop' ? { user_stop: { requested: true, no_automatic_resume: true }, status: 'Not needed' } : race === 'finished' ? { status: 'Done' } : { taken_at: NOW }) });
    });
    const r = await w.move('take', {}, 'racing-transfer', { guards, history: w.history });
    assert.equal(r.kept, false);
    assert.equal(r.reason, 'changed');
    assert.equal((await w.task()).taken_by, OLD_OWNER);
    assert.equal((await w.historyRows()).length, 0);
  });
}

test('history insertion failure rolls back the guarded transfer', async t => {
  const w = await fixture(t), guards = await w.guard();
  await w.db.exec('drop table task_changes');
  await assert.rejects(w.move('take', {}, 'no-history', { guards, history: w.history }), /task_changes/);
  assert.equal((await w.task()).taken_by, OLD_OWNER);
  assert.equal((await w.task()).taken_at, OLD);
});

test('lost acknowledgement cannot duplicate a conditional transfer or its history', async t => {
  const w = await fixture(t), guards = await w.guard();
  let prepared;
  w.lose();
  await assert.rejects(w.move('take', {}, 'lost-transfer', { guards, history: w.history, onPrepared: r => { prepared = r; } }), /Lost reply/);
  const held = await w.task();
  assert.equal(held.taken_by, ME);
  assert.equal((await w.historyRows()).length, 1);
  const replay = await w.move('take', {}, 'lost-transfer', { prepared });
  assert.equal(replay.kept, false, 'old conditional proposal is no longer applicable; read the current receipt');
  assert.equal((await w.task()).take_request.key, held.take_request.key);
  assert.equal((await w.historyRows()).length, 1);
  await assert.rejects(w.move('take', {}, 'different-key', { prepared }), /exact tool, input and request key/);
});

test('an explicitly stopped task does not allow a canonical take', async t => {
  const w = await fixture(t);
  await w.put(ID, 'calendar-task', { ...await w.task(), status: 'Not needed' });
  await assert.rejects(w.move('take', {}, 'stop'), /cannot be given|does not hold/);
  assert.equal((await w.task()).status, 'Not needed');
});

test('the actual canonical successor cannot finish before all saved consumer rules hold', async t => {
  const w = await fixture(t);
  assert.equal((await w.move('take', {}, 'take-for-finish', { guards: await w.guard(), history: w.history })).kept, true);
  const current = await w.task(), check = finishCheck(current);
  await assert.rejects(w.move('finish', { as: OLD_OWNER, taken_at: OLD, result: 'Late', check }, 'late-finish'), /rule for "finish"/i);
  await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
  await assert.rejects(w.move('finish', { taken_at: current.taken_at, result: 'Partial', check }, 'partial-finish'), /not checked/);
  await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: true });
  assert.equal((await w.move('finish', { taken_at: current.taken_at, result: 'Ready and installed', check }, 'finish-checked')).kept, true);
  const done = await w.task();
  assert.equal(done.status, 'Done');
  assert.ok(done.check.consumer.identity);
  assert.deepEqual(done.acceptance, original().acceptance);
});

test('retired recovery and runner refuse before touching supplied input or history', async () => {
  const unreadable = new Proxy({}, { get() { assert.fail('Retired route read input'); } });
  await assert.rejects(runPass(unreadable), /Dedicated task taker retired/);
  await assert.rejects(recoverOwnedRuns(unreadable), /Dedicated task taker retired/);
  assert.throws(() => taskCaller(unreadable, unreadable), /Dedicated task taker retired/);
});
