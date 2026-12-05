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
import { proposeSourceReview, taskExecutionSource, continuationFor, listOpenWork, notTakeable, ownerLiveness, plan, recoverOwnedRuns, recoveryFor, runPass, startedRecords, taskCaller } from '../harness/take-open-work.mjs';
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
  const sqls = [], moves = [], launches = [], logs = [];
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
  const child = action => {
    const events = new EventEmitter(); events.pid = process.pid; events.kill = () => {};
    setImmediate(async () => { try { await action(); events.emit('close', 0); } catch (error) { events.emit('error', error); events.emit('close', 1); } });
    return events;
  };
  const pass = action => runPass({ settings, call: currentCall(), computer: 'Fixture', now: () => time,
    log: row => logs.push(row),
    locate: () => '/fixture/native-worker', measure: () => measured, spawnRun: (_program, _args, options) => {
      const launch = { context: options.env[settings.tasks.execution_context.environment], prompt: _args.join(' ') };
      launches.push(launch);
      const worker = child(action); worker.stdin = { on: () => {}, end: input => { launch.prompt = input; } };
      return worker;
    } });
  return { db, direct, settings, put, task, read, take, currentCall, moves, sqls, launches, logs, move, pass, folder,
    now: () => time, advance: ms => { time = new Date(time.getTime() + ms); },
    beforeGuard: action => { beforeGuard = action; }, loseReply: () => { lostKeepReply = true; },
    loseTakeReply: () => { lostTakeReply = true; } };
}

const finishCheck = task => ({ target: task.acceptance.target, outcome: task.outcome, checked_at: NOW,
  evidence: [{ ref: CONSUMER, observation: 'The actual consumer ready value was independently read.' }],
  obligations: task.obligations.map(part => ({ ...part, evidence: [{ ref: CONSUMER, observation: 'The actual installed value was independently read.' }] })) });

async function reviewed(t) {
  const w = await fixture(t, { immutableRuns: true }), records = startedRecords(w.folder);
  const task = { ...await w.task(), status: 'Waiting', assignees: [ME], taken_by: ME, taken_at: OLD,
    source: { kind: 'chat', ref: 'claude-code:new' }, take_request: { key: 'earlier:take:' + ID, taken_at: OLD },
    last_move: { key: 'earlier-park' }, continuation: { owner: ME, action: w.settings.tasks.review_action, after: OLD, reason: 'The earlier installed source failed.' } };
  const record = { handoff_id: ID, agent_id: ME, request_key: 'earlier', taken_at: OLD, started_at: OLD, ended_at: OLD, released_at: OLD,
    mode: 'turn', ai_id: 'claude', pid: 2_000_000_000, code: 143, stopped_timeout: true, worker_finishes: true,
    executor_starts: 3, attempt: 5, parked: true, parked_move: 'earlier-park',
    job_contract: Object.fromEntries(w.settings.tasks.revision_fields.map(field => [field, field === 'priority' ? 5 : task[field] ?? null])) };
  // Use the adapter's actual calendar priority mapping, never an invented equivalent contract.
  await w.put(ID, 'calendar-task', task, NOW); records.claim(record);
  const current = await w.read(w.currentCall());
  record.job_contract.priority = current.priority;
  records.update(ID, { job_contract: record.job_contract });
  const review = proposeSourceReview({ id: ID, ...await w.task() }, record, w.settings, [], {
    by: task.sent_by, because: 'Read the exact saved checkpoint and finish the remaining actual consumer operation.',
    evidence: [{ ref: 'record:existing-consumer-source-proof', observation: 'The corrected running consumer was independently identified.' }],
    checked_at: NOW, source: taskExecutionSource(),
  });
  const beforeReview = await w.direct('@own-records', 'records:read', { id: ID, with_metadata: true });
  await w.direct('@own-records', 'records:write', { records: [{ id: ID, type: 'calendar-task',
    value: { ...beforeReview.value, continuation_reviews: [review] }, expected: { type: 'calendar-task', value: beforeReview.value } }],
    guards: [{ id: ID, type: 'calendar-task', value: beforeReview.value, changed_at: beforeReview.changed_at }],
    history: { kind: 'loaded-source-review', by: task.sent_by, review_id: review.id, original_claim: review.from } });
  return { ...w, records, review, record, before: task };
}

test('the canonical source review resumes and finishes the same original against its real consumer with a monotonic count', async t => {
  const w = await reviewed(t);
  const pass = await w.pass(async () => {
    await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: true });
    const current = await w.task();
    await w.move(w.settings.tasks.finish_tool, { id: ID, as: ME, taken_at: current.taken_at,
      result: 'The actual fixture consumer is ready and installed.', check: finishCheck(current) }, 'finish-reviewed-original');
  });
  assert.deepEqual(pass.started, [ID]);
  await Promise.all(pass.runs);
  const current = await w.task();
  assert.equal(current.status, 'Done');
  assert.equal(w.records.one(ID).executor_starts, 4);
  assert.equal(w.records.one(ID).execution_ceiling, 4);
  assert.equal(w.records.one(ID).attempt, 6);
  assert.deepEqual(current.obligations, w.before.obligations);
  assert.deepEqual(current.acceptance, w.before.acceptance);
  assert.equal(current.outcome, w.before.outcome);
  assert.match(w.launches[0].prompt, /Read the exact saved checkpoint/);
  assert.equal(w.moves.filter(row => row.tool === w.settings.tasks.take_tool).length, 1);
  const reviewHistory = (await w.db.query("select superseded_because from task_changes where task_id=$1 and kind='loaded-source-review'", [ID])).rows;
  assert.equal(reviewHistory.length, 1);
  const keptReview = JSON.parse(reviewHistory[0].superseded_because);
  assert.equal(keptReview.by, w.before.sent_by);
  assert.equal(keptReview.review_id, w.review.id);
  assert.equal(keptReview.before.id, ID);
  assert.equal(keptReview.before.status, 'Waiting');
});

test('a stop or competing owner arriving during the canonical reviewed resume wins its exact CAS', async t => {
  for (const change of [{ user_stop: true }, { taken_by: 'ai:other-current-owner', taken_at: NOW }]) {
    const w = await reviewed(t);
    w.beforeGuard(async () => w.put(ID, 'calendar-task', { ...await w.task(), ...change }, NOW));
    await assert.rejects(w.currentCall()('/handoffs/resume', { handoff_id: ID, agent_id: ME,
      because: w.review.because, execution_review: w.review.id }), /changed/);
    for (const [name, value] of Object.entries(change)) assert.deepEqual((await w.task())[name], value);
    assert.equal(w.records.one(ID).executor_starts, 3);
    assert.equal(w.launches.length, 0);
  }
});

test('removing the exact review during the take comparison prevents the worker from claiming', async t => {
  const w = await reviewed(t), call = w.currentCall();
  await call('/handoffs/resume', { handoff_id: ID, agent_id: ME, because: w.review.because, execution_review: w.review.id });
  w.records.rearm(ID);
  w.records.claim({ handoff_id: ID, agent_id: ME, request_key: 'new-reviewed-take', started_at: NOW,
    claim_pending: true, mode: 'turn', ai_id: 'claude', worker_finishes: true, executor_starts: 3, execution_ceiling: 4,
    execution_review: w.review, job_contract: w.record.job_contract });
  w.beforeGuard(async () => w.put(ID, 'calendar-task', { ...await w.task(), continuation_reviews: [] }, NOW));
  const taken = await call('/handoffs/take', { handoff_id: ID, agent_id: ME, request_key: 'new-reviewed-take', execution_review: w.review.id });
  assert.equal(taken.handoff, null);
  assert.equal((await w.task()).status, 'To do');
  assert.deepEqual((await w.task()).continuation_reviews, []);
  assert.equal(w.records.one(ID).executor_starts, 3);
});

test('a lost accepted reviewed take is recovered without spending or discarding its unstarted allowance', async t => {
  const w = await reviewed(t), call = w.currentCall();
  await call('/handoffs/resume', { handoff_id: ID, agent_id: ME, because: w.review.because, execution_review: w.review.id });
  w.records.rearm(ID);
  w.records.claim({ handoff_id: ID, agent_id: ME, request_key: 'lost-reviewed-take', started_at: NOW,
    claim_pending: true, mode: 'turn', ai_id: 'claude', worker_finishes: true, executor_starts: 3, execution_ceiling: 4,
    attempt: 6, execution_review: w.review, job_contract: w.record.job_contract });
  w.loseReply();
  await assert.rejects(call('/handoffs/take', { handoff_id: ID, agent_id: ME, request_key: 'lost-reviewed-take', execution_review: w.review.id }), /reply lost/);
  const accepted = await w.task(); assert.equal(accepted.status, 'In progress');
  const takenBefore = w.moves.filter(row => row.tool === w.settings.tasks.take_tool).length;
  await recoverOwnedRuns({ settings: w.settings, call: w.currentCall(), now: w.now });
  assert.equal(w.moves.filter(row => row.tool === w.settings.tasks.take_tool).length, takenBefore);
  assert.equal(w.records.one(ID).executor_starts, 3);
  assert.equal(w.records.one(ID).pid, undefined);
  assert.equal((await w.task()).status, 'To do');
  const next = await w.pass(async () => {
    await w.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: true });
    const current = await w.task();
    await w.move(w.settings.tasks.finish_tool, { id: ID, as: ME, taken_at: current.taken_at,
      result: 'The original consumer is verified.', check: finishCheck(current) }, 'finish-after-lost-source-take');
  });
  assert.deepEqual(next.started, [ID], JSON.stringify({ logs: w.logs, current: await w.task(),
    receipt: { ...w.records.one(ID), claim_request: undefined }, history: w.records.history().map(row => ({
      request_key: row.request_key, taken_at: row.taken_at, ended_at: row.ended_at, pid: row.pid,
      execution_review: row.execution_review?.id, executor_starts: row.executor_starts,
    })) })); await Promise.all(next.runs);
  assert.equal(w.records.one(ID).executor_starts, 4);
  assert.equal(w.records.one(ID).attempt, 7);
  assert.equal((await w.task()).status, 'Done');
});
