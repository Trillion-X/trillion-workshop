// The same original task survives a missing cloud worker. Real canonical moves and PostgreSQL conditional writes
// decide the transfer; a fixture child only stands in for the external AI process, never for consumer acceptance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { recordsInTables, runTaskMove, tasksIn } from '../../plan-tasks-and-todo-lists/run-a-task-move.mjs';
import { changeATask, finishATask, takeATask } from '../../plan-tasks-and-todo-lists/task-moves.mjs';
import { continuationFor, listOpenWork, notTakeable, ownerLiveness, plan, recoverOwnedRuns, recoveryFor, runPass, startedRecords, taskCaller } from '../harness/take-open-work.mjs';
import shared from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-04T12:00:00.000Z';
const OLD = '2026-12-04T08:00:00.000Z';
const ID = 'record:calendar-task:original-outcome';
const OLD_OWNER = 'ai:original-cloud-owner';
const ME = 'ai:take-open-work-fixture';
const CONSUMER = 'user:original-consumer';
const measured = { load_per_core: 0, free_memory_bytes: Infinity };
const original = () => ({ status: 'In progress', title: 'Restore the original consumer', description: 'Read the checkpoint and finish only remaining work.',
  outcome: 'The real consumer is ready and installed', assignees: [OLD_OWNER], sent_by: 'person:original-giver', sent_at: OLD,
  taken_by: OLD_OWNER, taken_at: OLD, priority: 'urgent', source: { kind: 'user-conversation', ref: 'chat:original-instructions' },
  obligations: [{ id: 'install', outcome: 'The consumer is installed' }],
  acceptance: { outcome: 'The real consumer is ready and installed', target: { type: 'user', id: CONSUMER },
    rules: [{ id: 'outcome', path: 'ready', equals: [true] }, { id: 'install', path: 'installed', equals: [true] }] },
  evidence: 'The earlier read and its effect are already kept. Do not repeat them.' });

async function fixture(t, { immutableRuns = false } = {}) {
  const db = new PGlite();
  const folder = tempFolder(join(tmpdir(), 'inactive-owner-transfer-'));
  t.after(async () => { await db.close(); rmSync(folder, { recursive: true, force: true }); });
  await db.exec(`create table calendar_tasks (id text primary key, title text, description text, status text, priority text, assignees jsonb,
    sent_by text, sent_at text, taken_by text, taken_at text, finished_by text, finished_at text, outcome text, result text, summary text,
    details jsonb, plain_title text, made_at timestamptz, changed_at timestamptz, notes text);
    create table users (id text primary key, name text, kind text, can jsonb, live jsonb, details jsonb, moved_from jsonb);
    create table task_changes (id bigint generated always as identity primary key, task_id text, at timestamptz, kind text, status text, title text, superseded_because text);`);
  let time = new Date(NOW), beforeGuard = null, lostKeepReply = false, lostTakeReply = false;
  const toolReplies = new Map();
  const sqls = [], moves = [], launches = [];
  const direct = recordsInTables(async (sql, params) => (await db.query(sql, params)).rows);
  const put = async (id, type, value, at = OLD) => {
    const before = await direct('@own-records', 'records:read', { id });
    await direct('@own-records', 'records:write', { records: [{ id, type, value, expected: before ? { type, value: before } : null }] });
    if (type === 'calendar-task') await db.query('update calendar_tasks set changed_at = $2::timestamptz where id = $1', [id, at]);
  };
  await put(OLD_OWNER, 'user', { kind: 'chat', can: ['code'], live: { seen_at: OLD, minutes: 60 } });
  await put(ME, 'user', { kind: 'cli', can: ['any'], live: { seen_at: NOW, minutes: 60 } });
  await put(CONSUMER, 'user', { kind: 'consumer', ready: false, installed: false });
  await put(ID, 'calendar-task', original(), '2026-12-04 08:00:00.000729+00');
  await db.query('update calendar_tasks set notes = $2 where id = $1', [ID, 'Existing physical columns are retained in the original history.']);
  const settings = { ...shared, tasks_store: 'fixture-task-store', use_ai: 'claude', ai_order: ['claude'], state_folder: folder,
    working_folder: tmpdir(), work_mcp: null, triage: null, retry_unfinished_minutes: [0, 0], max_concurrent: 1,
    headroom: { most_load_per_core: Infinity, least_free_memory_bytes: 0 },
    tasks: { ...shared.tasks, recover_inactive_owners: { kinds: ['chat', 'cli'] }, acts_for: [], recovery_after_seconds: 0 } };
  const tools = { [settings.tasks.take_tool]: takeATask, [settings.tasks.move_tool]: changeATask, [settings.tasks.finish_tool]: finishATask };
  const resource = async (_address, method, input, key) => {
    assert.equal(method, 'tools:run');
    if (input.tool === 'tool:run-sql-in-my-database') {
      const { sql, params } = input.input; sqls.push(sql);
      if (sql.startsWith('with guard_') && beforeGuard) { const act = beforeGuard; beforeGuard = null; await act(); }
      const rows = (await db.query(sql, params)).rows;
      // The row store's clock follows the same controlled clock as the real task moves in this fixture.
      if (/^(?:with guard_.*)?update calendar_tasks /s.test(sql) || sql.startsWith('with guard_') && sql.includes('changed as (update calendar_tasks')) {
        for (const row of rows) await db.query('update calendar_tasks set changed_at = $2::timestamptz where id = $1', [row.id, time.toISOString()]);
      }
      if (sql.startsWith('with guard_') && lostKeepReply) { lostKeepReply = false; throw new Error('reply lost after the guarded take'); }
      return { exit_code: 0, result: { rows } };
    }
    moves.push({ tool: input.tool, input: input.input, key });
    const identity = JSON.stringify(input);
    if (immutableRuns && toolReplies.has(key)) {
      const prior = toolReplies.get(key);
      if (prior.identity !== identity) throw new Error('This request key already names a run of another tool or input. Use a new request key.');
      return structuredClone(prior.answer);
    }
    let answer;
    try { answer = { exit_code: 0, result: await tools[input.tool]({ input: input.input, task: { request_key: key } }, { now: () => time }) }; }
    catch (error) { answer = { state: 'failed', error: error.message }; }
    if (immutableRuns) toolReplies.set(key, { identity, answer: structuredClone(answer) });
    if (input.tool === settings.tasks.take_tool && lostTakeReply) { lostTakeReply = false; throw new Error('Reply lost after the immutable tool request was accepted.'); }
    return answer;
  };
  const raw = Object.assign(async () => { throw new Error('No legacy task or messaging route is allowed.'); }, { resource });
  const currentCall = () => taskCaller(raw, settings, { now: () => time, computer: 'Fixture' });
  const task = () => direct('@own-records', 'records:read', { id: ID });
  const read = async call => (await call('/handoffs/read', { handoff_id: ID })).handoff;
  const take = (call, item, key = 'first-transfer') => call('/handoffs/take', { handoff_id: ID, agent_id: ME, request_key: key,
    ...(item.recovery ? { recovery: item.recovery, acting_for: item.recovery.acting_for } : {}),
    ...(item.continuing ? { continuing: item.continuing, acting_for: item.continuing.acting_for } : {}) });
  const move = (tool, input, key) => runTaskMove(tasksIn(resource, { credential_name: settings.tasks_store }), {
    tool, input, key, read: { ids: [{ id: ID, type: 'calendar-task' }, { id: ME, type: 'user' }, { id: CONSUMER, type: 'user' }] } });
  const child = (action, exitCode = 0) => {
    const events = new EventEmitter(); events.pid = process.pid; events.kill = () => {};
    setImmediate(async () => { try { await action(); events.emit('close', exitCode); } catch (error) { events.emit('error', error); events.emit('close', 1); } });
    return events;
  };
  const pass = (action, exitCode = 0) => runPass({ settings, call: currentCall(), computer: 'Fixture', now: () => time,
    locate: () => '/fixture/native-worker', measure: () => measured, spawnRun: (_program, _args, options) => {
      launches.push({ context: options.env[settings.tasks.execution_context.environment] }); return child(action, exitCode);
    } });
  return { db, direct, settings, put, task, read, take, currentCall, moves, sqls, launches, move, pass, folder,
    now: () => time, advance: ms => { time = new Date(time.getTime() + ms); },
    beforeGuard: action => { beforeGuard = action; }, loseReply: () => { lostKeepReply = true; },
    loseTakeReply: () => { lostTakeReply = true; } };
}

const finishCheck = task => ({ target: task.acceptance.target, outcome: task.outcome, checked_at: NOW,
  evidence: [{ ref: CONSUMER, observation: 'The actual consumer ready value was independently read.' }],
  obligations: task.obligations.map(part => ({ ...part, evidence: [{ ref: CONSUMER, observation: 'The actual installed value was independently read.' }] })) });

test('an uncertain take replays its kept request and old SQL guards after the original task changes', async t => {
  const w = await fixture(t, { immutableRuns: true }), receipts = startedRecords(w.folder);
  await w.put(ID, 'calendar-task', { ...original(), status: 'To do', taken_by: null, taken_at: null, assignees: [ME] });
  w.loseTakeReply();
  const first = await w.pass(() => assert.fail('an uncertain take cannot launch'));
  assert.deepEqual(first.started, []);
  const pending = receipts.one(ID);
  assert.equal(pending.claim_pending, true);
  w.advance(1000);
  await w.put(ID, 'calendar-task', { ...await w.task(), title: 'The corrected original outcome' }, w.now().toISOString());
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(receipts.one(ID).claim_pending, false);
  assert.equal(pending.claim_request.key, pending.request_key);
  assert.equal(pending.claim_request.input.records[0].value.title, original().title);
  assert.equal((await w.task()).title, 'The corrected original outcome');
  assert.equal((await w.task()).status, 'To do', 'the old guarded proposal never replaces the new task');
  const retries = w.moves.filter(move => move.key === pending.request_key);
  assert.equal(retries.length, 2);
  assert.deepEqual(retries[0].input, retries[1].input, 'the actual immutable engine request is identical');
  const next = await w.pass(async () => {});
  assert.deepEqual(next.started, [ID]);
  await Promise.all(next.runs);
  assert.notEqual(receipts.one(ID).request_key, pending.request_key);
  assert.equal(receipts.history().some(receipt => receipt.request_key === pending.request_key && receipt.claim_request), true);
});

test('a take already applied before its reply was lost is recovered from its exact kept identity', async t => {
  const w = await fixture(t, { immutableRuns: true }), receipts = startedRecords(w.folder);
  w.loseReply();
  const first = await w.pass(() => assert.fail('an uncertain write cannot launch'));
  assert.deepEqual(first.started, []);
  const pending = receipts.one(ID), taken = await w.task();
  assert.equal(taken.take_request.key, `${pending.request_key}:take:${ID}`);
  const before = w.moves.filter(move => move.tool === w.settings.tasks.take_tool).length;
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(w.moves.filter(move => move.tool === w.settings.tasks.take_tool).length, before, 'a current exact claim needs no conflicting tool replay');
  assert.equal(receipts.one(ID).taken_at, taken.taken_at);
  assert.equal(receipts.one(ID).claim_pending, false);
  assert.equal(receipts.one(ID).release_pending, false);
  assert.equal((await w.task()).status, 'To do');
});

const oversizedClaim = 'Trillion refused this call before it ran, so nothing happened: This request is larger than the engine door takes: at most 1114112 bytes in one request. Reference: fixture-request-refused.';
const oldPending = () => ({ handoff_id: ID, agent_id: ME, mode: 'turn', started_at: OLD, ended_at: OLD,
  request_key: 'legacy-pending-take', claim_pending: true, worker_finishes: true, executor_starts: 0, refused: oversizedClaim });

test('the actual legacy pre-execution request refusal settles without replay and the same original can be taken', async t => {
  const w = await fixture(t, { immutableRuns: true }), receipts = startedRecords(w.folder);
  await w.put(ID, 'calendar-task', { ...original(), status: 'To do', taken_by: null, taken_at: null, assignees: [ME] });
  receipts.claim(oldPending());
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(receipts.one(ID).claim_pending, false);
  assert.equal(w.moves.length, 0, 'the refused operation is not sent again under a changed request');
  const next = await w.pass(async () => {});
  assert.deepEqual(next.started, [ID]);
  await Promise.all(next.runs);
  assert.notEqual(receipts.one(ID).request_key, 'legacy-pending-take');
});

test('legacy refusal recovery preserves another worker and a newer same-worker claim', async t => {
  for (const actor of [OLD_OWNER, ME]) {
    const w = await fixture(t, { immutableRuns: true }), receipts = startedRecords(w.folder);
    const current = { ...original(), taken_by: actor, taken_at: NOW,
      take_request: { key: `newer-request:take:${ID}`, taken_at: NOW } };
    await w.put(ID, 'calendar-task', current);
    receipts.claim(oldPending());
    await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
    assert.equal(receipts.one(ID).claim_pending, false);
    assert.deepEqual(await w.task(), current);
    assert.equal(w.moves.length, 0, 'no release or claim is sent for another generation');
  }
});

test('an uncertain legacy timeout followed by a key collision remains pending without invented certainty', async t => {
  const w = await fixture(t), receipts = startedRecords(w.folder);
  receipts.claim({ ...oldPending(), refused: 'The connection timed out before its answer arrived.' });
  const call = w.currentCall(), logs = [];
  const ambiguous = Object.assign(async (path, body) => {
    if (path === '/handoffs/take') throw new Error('This request key already names a run of another tool or input. Use a new request key.');
    return call(path, body);
  }, { tasks: true });
  await recoverOwnedRuns({ settings: w.settings, call: ambiguous, now: w.now, log: entry => logs.push(entry) });
  assert.equal(receipts.one(ID).claim_pending, true);
  assert.equal(receipts.one(ID).released_at, undefined);
  assert.match(logs.find(entry => entry.did === 'claim recovery pending').error, /already names a run/);
});

test('a legacy refusal does not settle when the original task cannot be read', async t => {
  const w = await fixture(t), receipts = startedRecords(w.folder);
  receipts.claim(oldPending());
  await w.db.query('delete from calendar_tasks where id = $1', [ID]);
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(receipts.one(ID).claim_pending, true);
  assert.equal(w.moves.length, 0);
});

test('a retained prepared request also settles after a definite pre-execution size refusal', async t => {
  const w = await fixture(t), receipts = startedRecords(w.folder);
  const originalTask = await w.task();
  receipts.claim({ ...oldPending(), claim_request: { tool: w.settings.tasks.take_tool, key: 'legacy-pending-take',
    input: { as: ME, id: ID, records: [{ id: ID, type: 'calendar-task', value: originalTask }] }, guards: [], history: null } });
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(receipts.one(ID).claim_pending, false);
  assert.deepEqual(await w.task(), originalTask);
  assert.equal(w.moves.length, 0);
});

test('a stale cloud, recovery or coordinating AI is eligible on the same original outcome; unknown or live owners are not', async () => {
  const settings = { ...shared, tasks: { ...shared.tasks, recover_inactive_owners: { kinds: ['chat', 'cli'] } } };
  for (const id of [OLD_OWNER, 'ai:recovery-worker', 'ai:coordinating-session']) {
    const record = { id, type: 'user', value: { kind: 'chat', can: ['code'], live: { seen_at: OLD, minutes: 60 } } };
    const owners = await ownerLiveness(settings, [record], new Date(NOW));
    const task = { ...original(), taken_by: id, taken_for: OLD_OWNER };
    const proof = recoveryFor(settings, task, owners, ME, OLD, new Date(NOW));
    assert.equal(proof.owner, id);
    assert.equal(proof.acting_for, OLD_OWNER);
    for (const live of [{ seen_at: NOW, minutes: 60 }, { seen_at: 'unreadable' }, {}, { seen_at: OLD, minutes: -1 }]) {
      const uncertain = await ownerLiveness(settings, [{ ...record, value: { ...record.value, live } }], new Date(NOW));
      assert.equal(recoveryFor(settings, task, uncertain, ME, OLD, new Date(NOW)), null);
    }
  }
});

test('an explicit stop, external wait, blocked task, fresh progress or a newer active holder is never recovered', async () => {
  const settings = { ...shared, tasks: { ...shared.tasks, recover_inactive_owners: { kinds: ['chat'] } } };
  const owners = await ownerLiveness(settings, [{ id: OLD_OWNER, type: 'user', value: { kind: 'chat', can: ['any'], live: { seen_at: OLD } } }], new Date(NOW));
  for (const change of [{ status: 'Not needed' }, { status: 'Waiting', continuation: { owner: 'person:dependency' } },
    { status: 'Blocked' }, { status: 'Done' }, { status: 'Broken' }, { stuck: { words: 'Wait for permission' } },
    { for: 'person:answerer' }, { taken_by: 'ai:new-active-holder' }, { user_stop: true },
    { user_stop: { requested: true, no_automatic_resume: true } },
    { user_stop: { resume_only_on_new_explicit_user_instruction: true, source: 'explicit user message' } },
    { continuation: { cancelled: true } }]) {
    assert.equal(recoveryFor(settings, { ...original(), ...change }, owners, ME, OLD, new Date(NOW)), null);
  }
  assert.equal(recoveryFor(settings, original(), owners, ME, NOW, new Date(NOW)), null);
  assert.equal(recoveryFor(settings, { ...original(), taken_at: '2026-12-04T11:00:00.000Z' }, owners, ME, OLD, new Date(NOW)), null, 'the canonical two-hour claim fence is retained');
  assert.equal(recoveryFor(settings, { ...original(), assignees: ['person:other'], taken_for: undefined }, owners, ME, OLD, new Date(NOW)), null, 'an expired owner grants no unrelated assignment authority');
});

test('kept explicit stop fields defeat ordinary ownership, continuation, canonical take and canonical finish', async t => {
  const w = await fixture(t);
  for (const marker of [{ user_stop: true }, { user_stop: { requested: true, no_automatic_resume: true } },
    { user_stop: { resume_only_on_new_explicit_user_instruction: true, source: 'explicit user message' } },
    { continuation: { cancelled: { by: 'person:original-giver', at: NOW } } }]) {
    await w.put(ID, 'calendar-task', { ...original(), ...marker, assignees: [ME], taken_by: ME });
    const item = await w.read(w.currentCall());
    assert.equal(item.recovery, null); assert.equal(item.continuing, null);
    assert.equal(notTakeable({ ...item, state: 'open' }, NOW, ''), 'the original task is explicitly stopped');
    await assert.rejects(w.take(w.currentCall(), item, `stopped-${JSON.stringify(marker)}`), /explicitly stopped/);
    await assert.rejects(w.move(w.settings.tasks.take_tool, { as: ME, id: ID }, 'canonical-stopped-take'), /rule for "take"/i);
    await assert.rejects(w.move(w.settings.tasks.finish_tool, { as: ME, id: ID, taken_at: OLD, result: 'A stopped result',
      check: finishCheck(await w.task()) }, 'canonical-stopped-finish'), /rule for "finish"/i);
    assert.equal((await w.task()).status, 'In progress');
  }
});

test('the real task store discovers only eligible owner rows and takes as the successor without changing giver, assignees or contract', async t => {
  const w = await fixture(t), call = w.currentCall();
  const listed = await listOpenWork(call, { backoff_seconds: [] });
  assert.deepEqual(listed.work.map(row => row.handoff_id), [ID]);
  assert.match(listed.work[0].recovery.changed_at, /000729/, 'the full stored timestamp is retained');
  const taken = await w.take(call, listed.work[0]);
  assert.equal(taken.handoff.taken_by, ME);
  assert.equal(taken.handoff.taken_for, OLD_OWNER);
  const after = await w.task(), before = original();
  for (const field of ['sent_by', 'assignees', 'source', 'outcome', 'obligations', 'acceptance', 'evidence']) assert.deepEqual(after[field], before[field]);
  assert.ok(w.sqls.some(sql => sql.includes('for share') && sql.includes('changed_at =')));
  assert.ok(w.sqls.some(sql => sql.includes('from calendar_tasks') && sql.includes('for update')));
  assert.equal(w.sqls.some(sql => /^with guard_.*update users /s.test(sql)), false, 'the predecessor identity is a read-only condition');
  const changes = (await w.db.query('select superseded_because from task_changes where task_id = $1', [ID])).rows;
  assert.equal(changes.length, 1);
  const history = JSON.parse(changes[0].superseded_because);
  assert.equal(history.by, ME);
  assert.equal(history.before.taken_by, OLD_OWNER);
  assert.equal(history.before.taken_at, OLD);
  assert.equal(history.after.taken_by, ME);
  assert.deepEqual(history.before.details.acceptance, original().acceptance);
  assert.equal(history.before.notes, 'Existing physical columns are retained in the original history.');
  assert.equal(history.after.notes, history.before.notes);
});

for (const race of ['renewed heartbeat', 'fresh task progress', 'completed by another worker', 'explicit user stop', 'kept user stop marker']) {
  test(`${race} during the actual take defeats its guarded write`, async t => {
    const w = await fixture(t), call = w.currentCall(), item = await w.read(call);
    w.beforeGuard(async () => {
      if (race === 'renewed heartbeat') await w.db.query('update users set live = $2::jsonb where id = $1', [OLD_OWNER, JSON.stringify({ seen_at: NOW, minutes: 60 })]);
      else if (race === 'fresh task progress') await w.db.query('update calendar_tasks set changed_at = $2::timestamptz where id = $1', [ID, NOW]);
      else if (race === 'kept user stop marker') await w.put(ID, 'calendar-task', { ...await w.task(), user_stop: { requested: true, no_automatic_resume: true } }, NOW);
      else await w.put(ID, 'calendar-task', { ...await w.task(), status: race === 'explicit user stop' ? 'Not needed' : 'Done' }, NOW);
    });
    assert.equal((await w.take(call, item)).handoff, null);
    assert.equal((await w.task()).taken_by, OLD_OWNER);
    assert.equal(w.moves.filter(row => row.tool === w.settings.tasks.take_tool).length, 1);
    assert.equal((await w.db.query('select count(*)::int as count from task_changes')).rows[0].count, 0);
  });
}

test('a lost guarded-take response recovers only the original request even after the predecessor renews', async t => {
  const w = await fixture(t), call = w.currentCall(), item = await w.read(call);
  w.loseReply();
  await assert.rejects(w.take(call, item), /reply lost/);
  await w.put(OLD_OWNER, 'user', { kind: 'chat', can: ['code'], live: { seen_at: NOW, minutes: 60 } });
  const replay = await w.take(w.currentCall(), item);
  assert.equal(replay.handoff.taken_by, ME);
  assert.equal(replay.handoff.taken_at, NOW);
  assert.equal(w.sqls.filter(sql => sql.startsWith('with guard_')).length, 1, 'the original accepted take is read back, not repeated');
  assert.equal((await w.db.query('select count(*)::int as count from task_changes')).rows[0].count, 1, 'lost response does not duplicate transfer history');
  await w.put(ID, 'calendar-task', { ...await w.task(), status: 'Done' }, NOW);
  assert.equal((await w.take(w.currentCall(), item)).handoff, null, 'the same request cannot recreate completed work');
});

test('full-original planning preserves provider rest, the one-worker cap and the native consumer-completion contract', async t => {
  const w = await fixture(t), item = await w.read(w.currentCall());
  const args = { open: [item], agents: [], settings: w.settings, started: new Map(), chats: new Map(),
    headroom: measured, agent_id: ME, computer: 'Fixture', now: NOW };
  const job = plan(args).start[0];
  assert.equal(job.mode, 'turn'); assert.equal(job.worker_finishes, true);
  assert.match(job.prompt, /original calendar task/); assert.match(job.prompt, /actual persisted consumer/);
  assert.match(job.prompt, /\{taken_at\}/, 'the real take binds this before execution');
  assert.equal(plan({ ...args, started: new Map([['another', { pid: process.pid }]]) }).start.length, 0);
  assert.equal(plan({ ...args, settings: { ...w.settings, resting: { claude: '2026-12-05T12:00:00.000Z' } } }).start.length, 0);
});

test('a native transcript still making progress prevents transfer despite an old account heartbeat', async t => {
  const w = await fixture(t), owner = 'ai:fixture-native-session-on-local';
  w.settings.tasks.acts_for = [{ id: owner, its_chat: { from_id: '^ai:(?<chat>fixture-native)-(?<session>session)-on-local$' } }];
  w.settings.chats = [...w.settings.chats, { id: 'fixture-native', source_prefix: 'fixture-native:', session_file: join(w.folder, '{session}.jsonl') }];
  await w.put(owner, 'user', { kind: 'cli', can: ['code'], live: { seen_at: OLD, minutes: 60 } });
  await w.put(ID, 'calendar-task', { ...original(), assignees: [owner], taken_by: owner });
  const call = w.currentCall(), item = await w.read(call);
  assert.equal(item.recovery.owner, owner);
  writeFileSync(join(w.folder, 'native-session.jsonl'), '{"kept":"actual native progress"}\n');
  // The transcript timestamp belongs to the same controlled clock as this native session.
  const { utimesSync } = await import('node:fs');
  utimesSync(join(w.folder, 'native-session.jsonl'), new Date(NOW), new Date(NOW));
  const reply = await w.take(call, item);
  assert.equal(reply.handoff, null); assert.match(reply.note, /still making progress/);
  assert.equal((await w.task()).taken_by, owner);
});

test('a failed history write rolls back the original take in the same statement', async t => {
  const w = await fixture(t), call = w.currentCall(), item = await w.read(call);
  await w.db.exec('drop table task_changes');
  await assert.rejects(w.take(call, item), /task_changes/);
  assert.equal((await w.task()).taken_by, OLD_OWNER);
  assert.equal((await w.task()).taken_at, OLD);
});

test('a native successor finishes only after canonical checks of the actual consumer, with no answer-present acceptance', async t => {
  const w = await fixture(t);
  const pass = await w.pass(async () => {
    const current = await w.task();
    assert.equal(current.taken_by, ME);
    const inherited = JSON.parse(w.launches[0].context);
    const receipt = startedRecords(w.folder).one(ID);
    assert.equal(inherited.request_key, receipt.request_key);
    assert.deepEqual(receipt.original_task_context, { protocol: w.settings.tasks.execution_context.protocol, store: w.settings.tasks_store });
    assert.equal(receipt.workflow_context, undefined, 'a full original has no fabricated parent workflow');
    assert.equal(current.take_request.key, `${inherited.request_key}:take:${ID}`);
    await assert.rejects(w.move(w.settings.tasks.finish_tool, { id: ID, as: OLD_OWNER, taken_at: OLD, result: 'A late predecessor result',
      check: finishCheck(current) }, 'late-predecessor-finish'), /rule for "finish"/i);
    await assert.rejects(w.move(w.settings.tasks.finish_tool, { id: ID, as: ME, taken_at: current.taken_at, result: 'Not ready',
      check: finishCheck(current) }, 'premature-finish'), /not checked/);
    await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: true });
    await w.move(w.settings.tasks.finish_tool, { id: ID, as: ME, taken_at: current.taken_at, result: 'The original consumer is ready and installed.',
      check: finishCheck(current) }, 'real-finish');
  });
  const [result] = await Promise.all(pass.runs);
  assert.equal(result.finished, true);
  const done = await w.task();
  assert.equal(done.status, 'Done'); assert.ok(done.check.consumer.identity);
  assert.deepEqual(done.acceptance, original().acceptance);
  assert.equal(done.answer, undefined);
  const second = await w.pass(() => { throw new Error('Completed work must never run twice.'); });
  assert.deepEqual(second.started, []);
});

test('the exact owned continuation retains delegation through release without expiring the task again', async t => {
  const w = await fixture(t), call = w.currentCall(), item = await w.read(call);
  const taken = await w.take(call, item);
  const receipts = startedRecords(w.folder);
  receipts.claim({ handoff_id: ID, agent_id: ME, request_key: 'first-transfer', taken_at: taken.handoff.taken_at,
    acting_for: OLD_OWNER, worker_finishes: true, mode: 'turn', started_at: NOW, ended_at: NOW, executor_starts: 1 });
  await call('/handoffs/release', { handoff_id: ID, agent_id: ME, taken_at: taken.handoff.taken_at, because: 'Continue from the original kept checkpoint.' });
  const released = await w.read(w.currentCall());
  assert.equal(released.recovery, null, 'fresh task progress does not pretend the former owner is newly stale');
  assert.equal(released.continuing.acting_for, OLD_OWNER);
  const proof = released.continuing;
  receipts.rearm(ID);
  receipts.claim({ handoff_id: ID, agent_id: ME, request_key: 'continued-take', claim_pending: true,
    continuing: proof, acting_for: OLD_OWNER, worker_finishes: true, mode: 'turn', started_at: NOW });
  const again = await w.take(w.currentCall(), released, 'continued-take');
  assert.equal(again.handoff.taken_by, ME);
  assert.deepEqual(again.handoff.assignees, [OLD_OWNER]);
  const changed = { ...await w.task(), status: 'To do', continuation: { owner: ME }, released: { by: ME }, assignees: ['person:new-owner'] };
  assert.equal(continuationFor(w.settings, { id: ID, ...changed }, receipts.one(ID), ME), null);
});

for (const assigned of ['same-worker', 'delegated-actor']) {
  test(`a legacy ${assigned} receipt reaches actual canonical completion when the runner upgrades to full-original mode`, async t => {
    const w = await fixture(t), receipts = startedRecords(w.folder);
    if (assigned === 'same-worker') await w.put(ID, 'calendar-task', { ...original(), status: 'To do', taken_by: null, taken_at: null, assignees: [ME] });
    const call = w.currentCall(), item = await w.read(call);
    const taken = await w.take(call, item, 'legacy-original-take');
    const old = { handoff_id: ID, agent_id: ME, request_key: 'legacy-original-take', taken_at: taken.handoff.taken_at,
      ...(assigned === 'delegated-actor' ? { acting_for: OLD_OWNER } : {}), mode: 'turn', started_at: OLD,
      ended_at: OLD, released_at: OLD, executor_starts: 1, attempt: 1 };
    receipts.claim(old);
    await call('/handoffs/release', { handoff_id: ID, agent_id: ME, taken_at: taken.handoff.taken_at,
      because: 'The earlier helper ended. Continue only the remaining original obligations.' });
    const before = await w.task();
    assert.equal((await w.read(w.currentCall())).continuing.worker_finishes, undefined);
    let ran = 0;
    const pass = await w.pass(async () => {
      ran += 1;
      const current = await w.task();
      assert.equal(current.taken_by, ME);
      assert.equal(current.taken_for ?? null, assigned === 'delegated-actor' ? OLD_OWNER : null);
      const kept = receipts.one(ID);
      assert.equal(kept.worker_finishes, true);
      assert.equal(kept.executor_starts, 2, 'the local mode upgrade does not reset the execution budget');
      await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: true });
      await w.move(w.settings.tasks.finish_tool, { id: ID, as: ME, taken_at: current.taken_at,
        result: 'The existing original consumer is independently ready and installed.', check: finishCheck(current) }, 'accepted-upgraded-original');
    });
    assert.equal(pass.started.length, 1);
    const [ended] = await Promise.all(pass.runs);
    assert.equal(ended.finished, true);
    assert.equal(ran, 1);
    const done = await w.task();
    assert.equal(done.status, 'Done');
    for (const field of ['sent_by', 'assignees', 'outcome', 'obligations', 'acceptance']) assert.deepEqual(done[field], before[field]);
    assert.ok(receipts.history().some(row => row.request_key === old.request_key && row.taken_at === old.taken_at));
    assert.equal((await w.pass(() => assert.fail('an accepted original must not run again'))).started.length, 0);
  });
}

test('a refused unstarted take preserves the exact delegated continuation for the next ordinary pass', async t => {
  const w = await fixture(t), receipts = startedRecords(w.folder), call = w.currentCall();
  const taken = await w.take(call, await w.read(call), 'legacy-delegated-take');
  receipts.claim({ handoff_id: ID, agent_id: ME, request_key: 'legacy-delegated-take', taken_at: taken.handoff.taken_at,
    acting_for: OLD_OWNER, mode: 'turn', started_at: OLD, ended_at: OLD, released_at: OLD, executor_starts: 1, attempt: 1 });
  await call('/handoffs/release', { handoff_id: ID, agent_id: ME, taken_at: taken.handoff.taken_at, because: 'Continue the saved original work.' });
  w.beforeGuard(async () => {
    const current = await w.task();
    await w.put(ID, 'calendar-task', { ...current, evidence: `${current.evidence} A concurrent factual note was kept.` }, NOW);
  });
  const refused = await w.pass(() => assert.fail('the changed task must refuse before starting a worker'));
  assert.equal(refused.started.length, 0);
  const receipt = receipts.one(ID);
  assert.equal(receipt.claim_pending, false);
  assert.equal(receipt.pid, undefined);
  assert.equal(receipt.taken_at, undefined);
  assert.equal(receipt.executor_starts, 1);
  const kept = await w.read(w.currentCall());
  assert.equal(kept.continuing.request_key, 'legacy-delegated-take');
  assert.equal(kept.continuing.taken_at, taken.handoff.taken_at);
  assert.equal(kept.continuing.acting_for, OLD_OWNER);
  for (const changed of [{ assignees: ['person:other'] }, { user_stop: true }, { status: 'Done' },
    { take_request: { ...(await w.task()).take_request, key: 'another-generation' } }]) {
    assert.equal(continuationFor(w.settings, { id: ID, ...await w.task(), ...changed }, receipt, ME), null);
  }
  w.advance(1000);
  const continued = await w.pass(async () => {
    const current = await w.task();
    assert.equal(current.taken_for, OLD_OWNER);
    await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: true });
    await w.move(w.settings.tasks.finish_tool, { id: ID, as: ME, taken_at: current.taken_at,
      result: 'The actual original consumer is ready after the safely refused take.', check: { ...finishCheck(current), checked_at: w.now().toISOString() } }, 'finish-after-safe-refusal');
  });
  assert.equal(continued.started.length, 1);
  assert.equal((await Promise.all(continued.runs))[0].finished, true);
  assert.equal((await w.task()).status, 'Done');
  assert.equal(w.launches.length, 1);
  assert.ok(receipts.history().some(row => row.refused && row.continuing?.request_key === 'legacy-delegated-take'));
});

test('a native reply alone never finishes a full original or substitutes a different acceptance', async t => {
  const w = await fixture(t);
  const pass = await w.pass(async () => {});
  const [result] = await Promise.all(pass.runs);
  assert.equal(result.finished, false);
  assert.equal((await w.task()).status, 'To do');
  assert.deepEqual((await w.task()).acceptance, original().acceptance);
  assert.equal(w.moves.some(row => row.tool === w.settings.tasks.finish_tool || row.input.action === 'plan'), false);
});

const waitForNext = async (w, key) => {
  const task = await w.task();
  await w.move(w.settings.tasks.move_tool, { id: ID, as: ME, taken_at: task.taken_at, action: 'wait',
    continuation: { owner: ME, action: 'Finish the remaining original obligation.', after: w.now().toISOString(), reason: 'The completed consumer part is retained; continue the remainder.' } }, key);
};

test('only a newly satisfied unchanged consumer rule earns one allowance; repeated vague waits remain bounded', async t => {
  const w = await fixture(t), receipts = startedRecords(w.folder);
  const first = await w.pass(async () => {
    await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
    await waitForNext(w, 'partial-outcome');
  });
  await Promise.all(first.runs);
  assert.equal(receipts.one(ID).executor_starts, 1);
  assert.equal(receipts.one(ID).execution_ceiling, w.settings.tasks.max_attempts + 1);
  assert.deepEqual(receipts.one(ID).productive_continuation.met, ['outcome']);
  const checkpoint = (await w.task()).continuation_progress;
  assert.deepEqual(checkpoint.achieved, ['outcome']);
  assert.equal(checkpoint.observations.length, 1);
  assert.ok(checkpoint.observations[0].consumer.identity);
  assert.deepEqual((await w.task()).acceptance, original().acceptance);
  for (let i = 1; i <= w.settings.tasks.max_attempts; i++) {
    w.advance(1000);
    const again = await w.pass(async () => {
      const task = await w.task();
      await w.put(ID, 'calendar-task', { ...task, evidence: `A vague checkpoint ${i} is not consumer progress.` }, w.now().toISOString());
      await waitForNext(w, `unchanged-wait-${i}`);
    });
    assert.equal(again.started.length, 1, 'the existing exact continuation is resumed, not rediscovered as stale');
    await Promise.all(again.runs);
    assert.equal(receipts.one(ID).executor_starts, i + 1);
    assert.equal(receipts.one(ID).execution_ceiling, w.settings.tasks.max_attempts + 1);
  }
  w.advance(1000);
  const bounded = await w.pass(() => { throw new Error('An unchanged wait must not reset the bounded attempts.'); });
  assert.deepEqual(bounded.started, []);
  assert.equal((await w.task()).status, 'Waiting');
  assert.deepEqual((await w.task()).continuation_progress, checkpoint);
});

test('a durable productive checkpoint survives a lost reply and grants its exact original receipt only one allowance', async t => {
  const w = await fixture(t), receipts = startedRecords(w.folder);
  const first = await w.pass(async () => {
    await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
    await waitForNext(w, 'partial-before-reply-loss');
    w.loseReply();
  });
  await Promise.all(first.runs);
  assert.equal(receipts.one(ID).progress_pending, true);
  assert.equal(receipts.one(ID).executor_starts, 1);
  assert.equal((await w.task()).continuation_progress.observations.length, 1);
  const recovery = () => recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  await recovery();
  assert.equal(receipts.one(ID).executor_starts, 1);
  assert.equal(receipts.one(ID).execution_ceiling, w.settings.tasks.max_attempts + 1);
  assert.equal(receipts.one(ID).progress_pending, false);
  await recovery();
  assert.equal(receipts.one(ID).executor_starts, 1);
  assert.equal(receipts.one(ID).execution_ceiling, w.settings.tasks.max_attempts + 1);
  assert.equal(receipts.one(ID).execution_allowances.length, 1);
  assert.equal((await w.task()).continuation_progress.observations.length, 1);
});

test('the same consumer rule cannot earn a second allowance after regression and repair', async t => {
  const w = await fixture(t), receipts = startedRecords(w.folder);
  const first = await w.pass(async () => {
    await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
    await waitForNext(w, 'first-progress');
  });
  await Promise.all(first.runs);
  await w.put(CONSUMER, 'user', { kind: 'consumer', ready: false, installed: false });
  w.advance(1000);
  const second = await w.pass(async () => {
    await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
    await waitForNext(w, 'repeated-progress');
  });
  await Promise.all(second.runs);
  assert.equal(receipts.one(ID).executor_starts, 2);
  assert.equal(receipts.one(ID).execution_ceiling, w.settings.tasks.max_attempts + 1);
  assert.equal((await w.task()).continuation_progress.observations.length, 1);
});

test('a consumer changed during checkpoint publication cannot buy another execution', async t => {
  const w = await fixture(t), receipts = startedRecords(w.folder);
  const first = await w.pass(async () => {
    await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
    await waitForNext(w, 'racing-progress');
    w.beforeGuard(() => w.put(CONSUMER, 'user', { kind: 'consumer', ready: false, installed: false }));
  });
  await Promise.all(first.runs);
  assert.equal(receipts.one(ID).executor_starts, 1);
  assert.equal((await w.task()).continuation_progress, undefined);
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(receipts.one(ID).executor_starts, 1);
  assert.equal(receipts.one(ID).progress_pending, false);
});

const interruptedOriginal = async (w, overrides = {}) => {
  const call = w.currentCall(), taken = await w.take(call, await w.read(call));
  const baseline = (await call('/handoffs/consumer-progress', {
    handoff_id: ID, agent_id: ME, taken_at: taken.handoff.taken_at,
  })).progress;
  const receipts = startedRecords(w.folder);
  receipts.claim({ handoff_id: ID, agent_id: ME, request_key: 'first-transfer', taken_at: taken.handoff.taken_at,
    acting_for: OLD_OWNER, worker_finishes: true, mode: 'turn', pid: 2_000_000_000,
    started_at: NOW, ended_at: NOW, code: 143, executor_starts: w.settings.tasks.max_attempts,
    consumer_baseline: baseline, ...overrides });
  return receipts;
};

test('accepted original progress survives an interrupted last attempt and only the remaining obligation runs', async t => {
  const w = await fixture(t), receipts = await interruptedOriginal(w);
  await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(receipts.one(ID).executor_starts, w.settings.tasks.max_attempts);
  assert.equal(receipts.one(ID).execution_ceiling, w.settings.tasks.max_attempts + 1);
  assert.deepEqual((await w.task()).continuation_progress.achieved, ['outcome']);
  assert.equal((await w.task()).status, 'To do');
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(receipts.one(ID).executor_starts, w.settings.tasks.max_attempts);
  assert.equal(receipts.one(ID).execution_allowances.length, 1);
  assert.equal((await w.task()).continuation_progress.observations.length, 1);
  const remaining = await w.pass(async () => {
    const consumer = await w.direct('@own-records', 'records:read', { id: CONSUMER });
    assert.equal(consumer.ready, true, 'the accepted effect is read, not repeated');
    await w.put(CONSUMER, 'user', { ...consumer, installed: true });
    const task = await w.task();
    await w.move(w.settings.tasks.finish_tool, { id: ID, as: ME, taken_at: task.taken_at,
      result: 'The retained consumer is now installed.', check: finishCheck(task) }, 'finish-after-interruption');
  });
  assert.deepEqual(remaining.started, [ID]);
  const [done] = await Promise.all(remaining.runs);
  assert.equal(done.finished, true);
  assert.equal((await w.task()).status, 'Done');
  assert.equal(receipts.one(ID).executor_starts, w.settings.tasks.max_attempts + 1);
});

test('a disappeared original worker with no exit receipt keeps consumer progress before release in the same pass', async t => {
  const w = await fixture(t), receipts = await interruptedOriginal(w, { ended_at: undefined, code: undefined });
  await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(receipts.one(ID).lost, true);
  assert.equal(receipts.one(ID).executor_starts, w.settings.tasks.max_attempts);
  assert.equal(receipts.one(ID).execution_ceiling, w.settings.tasks.max_attempts + 1);
  assert.equal((await w.task()).status, 'To do');
  assert.deepEqual((await w.task()).continuation_progress.achieved, ['outcome']);
});

test('the ordinary nonzero exit path preserves accepted original progress without requiring a prior wait', async t => {
  const w = await fixture(t), receipts = startedRecords(w.folder);
  const pass = await w.pass(async () => {
    await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
  }, 143);
  const [ended] = await Promise.all(pass.runs);
  assert.equal(ended.code, 143);
  assert.equal(ended.finished, false);
  assert.equal(receipts.one(ID).executor_starts, 1);
  assert.equal(receipts.one(ID).execution_ceiling, w.settings.tasks.max_attempts + 1);
  assert.deepEqual((await w.task()).continuation_progress.achieved, ['outcome']);
  assert.equal((await w.task()).status, 'To do');
  assert.equal(w.moves.some(row => row.tool === w.settings.tasks.finish_tool), false);
});

test('interrupted progress never overrides an external wait, explicit stop, changed acceptance or replacement claim', async t => {
  const w = await fixture(t), receipts = await interruptedOriginal(w);
  const held = await w.task();
  await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
  for (const change of [
    { status: 'Waiting', continuation: { owner: 'person:external-dependency', after: NOW, action: 'Wait for the authorized person.', reason: 'External approval remains required.' } },
    { user_stop: true },
    { continuation: { cancelled: true } },
    { acceptance: { ...held.acceptance, rules: [...held.acceptance.rules, { id: 'extra', path: 'extra', equals: [true] }] } },
    { taken_at: '2026-12-04T12:00:00.001Z' },
    { taken_by: 'ai:replacement' },
  ]) {
    await w.put(ID, 'calendar-task', { ...held, ...change }, NOW);
    const answer = await w.currentCall()('/handoffs/keep-progress', { handoff_id: ID, agent_id: ME, taken_at: held.taken_at });
    assert.equal(answer.progress, null);
    assert.equal((await w.task()).continuation_progress, undefined);
    assert.equal(receipts.one(ID).executor_starts, w.settings.tasks.max_attempts);
  }
});

test('an interrupted accepted progress write whose reply is lost grants only one allowance after recovery', async t => {
  const w = await fixture(t), receipts = await interruptedOriginal(w);
  await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
  w.loseReply();
  const recover = () => recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  await recover();
  assert.equal(receipts.one(ID).progress_pending, true);
  assert.equal((await w.task()).status, 'In progress');
  assert.equal((await w.task()).continuation_progress.observations.length, 1);
  await recover();
  await recover();
  assert.equal(receipts.one(ID).executor_starts, w.settings.tasks.max_attempts);
  assert.equal(receipts.one(ID).execution_ceiling, w.settings.tasks.max_attempts + 1);
  assert.equal(receipts.one(ID).execution_allowances.length, 1);
  assert.equal((await w.task()).continuation_progress.observations.length, 1);
  assert.equal((await w.task()).status, 'To do');
});

test('a provider attempt already waived does not receive a second interrupted-progress allowance', async t => {
  const w = await fixture(t), receipts = await interruptedOriginal(w, {
    not_a_task_attempt: true, executor_starts: shared.tasks.max_attempts - 1,
  });
  await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: false });
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(receipts.one(ID).executor_starts, w.settings.tasks.max_attempts - 1);
  assert.equal((await w.task()).continuation_progress, undefined);
  assert.equal((await w.task()).status, 'To do');
});
