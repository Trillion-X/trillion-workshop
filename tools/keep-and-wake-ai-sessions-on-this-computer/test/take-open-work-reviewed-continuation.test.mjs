// The existing exhausted original continues through one untried configured provider. Canonical task moves and
// real PostgreSQL conditional writes own every review, resume and take; consumer evidence owns completion.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { recordsInTables, runTaskMove, tasksIn } from '../../plan-tasks-and-todo-lists/run-a-task-move.mjs';
import { changeATask, finishATask, takeATask } from '../../plan-tasks-and-todo-lists/task-moves.mjs';
import { alternateProviderReview, currentWorkflowQuestion, providerReviewCredit, recoverOwnedRuns, runPass, startedRecords, taskCaller } from '../harness/take-open-work.mjs';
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

async function fixture(t) {
  const db = new PGlite();
  const folder = tempFolder(join(tmpdir(), 'inactive-owner-transfer-'));
  t.after(async () => { await db.close(); rmSync(folder, { recursive: true, force: true }); });
  await db.exec(`create table calendar_tasks (id text primary key, title text, description text, status text, priority text, assignees jsonb,
    sent_by text, sent_at text, taken_by text, taken_at text, finished_by text, finished_at text, outcome text, result text, summary text,
    details jsonb, plain_title text, made_at timestamptz, changed_at timestamptz, notes text);
    create table users (id text primary key, name text, kind text, can jsonb, live jsonb, details jsonb, moved_from jsonb);
    create table task_changes (id bigint generated always as identity primary key, task_id text, at timestamptz, kind text, status text, title text, superseded_because text);`);
  let time = new Date(NOW), beforeGuard = null, lostKeepReply = false;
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
  const settings = { ...shared, tasks_store: 'fixture-task-store', use_ai: 'codex', ai_order: ['codex', 'claude'], ais: shared.ais.map(row => ({ ...row, command: [process.execPath, '-e', 'void 0', '{prompt}'] })), state_folder: folder,
    working_folder: tmpdir(), work_mcp: null, triage: null, retry_unfinished_minutes: [0, 0], max_concurrent: 1,
    headroom: { most_load_per_core: Infinity, least_free_memory_bytes: 0 },
    tasks: { ...shared.tasks, recover_inactive_owners: { kinds: [] }, acts_for: [], recovery_after_seconds: 0 } };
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
    try { return { exit_code: 0, result: await tools[input.tool]({ input: input.input, task: { request_key: key } }, { now: () => time }) }; }
    catch (error) { return { state: 'failed', error: error.message }; }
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
  const pass = (action, exitCode = 0, launch = null) => runPass({ settings, call: currentCall(), computer: 'Fixture', now: () => time,
    log: entry => logs.push(entry),
    locate: () => '/fixture/native-worker', measure: () => measured, spawnRun: (_program, _args, options) => {
      launches.push({ context: options.env[settings.tasks.execution_context.environment] }); return launch ? launch(options) : child(action, exitCode);
    } });
  return { db, direct, settings, put, task, read, take, currentCall, moves, sqls, launches, logs, move, pass, folder,
    now: () => time, advance: ms => { time = new Date(time.getTime() + ms); },
    beforeGuard: action => { beforeGuard = action; }, loseReply: () => { lostKeepReply = true; } };
}

const finishCheck = task => ({ target: task.acceptance.target, outcome: task.outcome, checked_at: NOW,
  evidence: [{ ref: CONSUMER, observation: 'The actual consumer ready value was independently read.' }],
  obligations: task.obligations.map(part => ({ ...part, evidence: [{ ref: CONSUMER, observation: 'The actual installed value was independently read.' }] })) });

const contract = (task, settings) => Object.fromEntries(settings.tasks.revision_fields.map(field => [field,
  field === 'priority' ? 4 - ['urgent', 'high', 'medium', 'low'].indexOf(task.priority ?? 'medium') : task?.[field] ?? null]));
async function exhausted(f, overrides = {}) {
  const task = { ...original(), status: 'Waiting', assignees: [ME], taken_by: ME, taken_at: OLD,
    take_request: { key: `old-take:take:${ID}`, taken_at: OLD },
    continuation: { owner: ME, action: f.settings.tasks.review_action, after: OLD, reason: 'The previous provider returned a service error; inspect saved effects.' },
    ...overrides };
  await f.put(ID, 'calendar-task', task);
  const record = { handoff_id: ID, mode: 'turn', worker_finishes: true, agent_id: ME, ai_id: 'codex', rests_as: 'codex',
    request_key: 'old-take', taken_at: OLD, started_at: OLD, ended_at: OLD, released_at: OLD,
    pid: 2_000_000_000, attempt: 3, executor_starts: 3, code: 1, parked: true, progress_reviewed: true,
    job_contract: contract(task, f.settings), log: join(f.folder, 'original.log') };
  writeFileSync(record.log, JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 502 Bad Gateway: Previous response owner account is unavailable; retry later.', codex_error_info: { http_connection_failed: { http_status_code: 502 } } } }) + '\n');
  startedRecords(f.folder).claim(record);
  return { task, record };
}
async function finishOriginal(f) {
  const task = await f.task();
  await f.put(CONSUMER, 'user', { kind: 'consumer', ready: true, installed: true });
  const answer = await f.currentCall()('/handoffs/finish', { handoff_id: ID, agent_id: ME, taken_at: task.taken_at,
    result: 'The existing consumer is actually installed and ready.', check: { ...finishCheck(task), checked_at: f.now().toISOString() } });
  assert.equal(answer.result.moved, true);
}

test('the same exhausted original reaches its actual consumer through one configured alternative without resetting attempts', async t => {
  const f = await fixture(t), { task } = await exhausted(f);
  const pass = await f.pass(() => finishOriginal(f));
  assert.equal(pass.started.length, 1);
  const result = await Promise.all(pass.runs);
  assert.equal(result[0].finished, true);
  const current = await f.task(), receipt = startedRecords(f.folder).one(ID);
  assert.equal(current.status, 'Done'); assert.equal(receipt.ai_id, 'claude'); assert.equal(receipt.executor_starts, 4);
  assert.equal(current.continuation_reviews.length, 1);
  assert.equal(current.continuation_reviews[0].executor_starts_before, 3);
  for (const field of ['sent_by', 'assignees', 'outcome', 'obligations', 'acceptance', 'description']) assert.deepEqual(current[field], task[field], field);
  assert.equal(current.check.consumer.id, CONSUMER);
  assert.equal(current.check.taken_at, current.taken_at);
  assert.equal(startedRecords(f.folder).history(ID)[0].executor_starts, 3);
  const history = (await f.db.query('select kind,superseded_because from task_changes order by id')).rows;
  assert.deepEqual(history.map(row => row.kind), ['review', 'resume', 'take']);
  assert.ok(history.every(row => JSON.parse(row.superseded_because).before && JSON.parse(row.superseded_because).after), 'complete previous task rows survive each guarded transfer');
  assert.equal(f.moves.filter(move => move.tool === f.settings.tasks.take_tool).length, 1);
});

test('a failed alternative consumes its one credit and cannot loop through prose resumes or a new helper instance', async t => {
  const f = await fixture(t); await exhausted(f);
  const first = await f.pass(async () => {}, 1); assert.equal(first.started.length, 1); await Promise.all(first.runs);
  f.advance(61_000);
  for (let i = 0; i < 3; i++) {
    const pass = await f.pass(() => assert.fail('the same provider credit was already consumed'));
    assert.equal(pass.started.length, 0); f.advance(61_000);
  }
  const current = await f.task(), receipt = startedRecords(f.folder).one(ID);
  assert.equal(current.status, 'Waiting'); assert.equal(current.continuation_reviews.length, 1);
  assert.equal(receipt.executor_starts, 4); assert.equal(f.launches.length, 1);
});

test('an actual quota-refused alternative keeps its monotonic count and resumes the same provider only after its named reset', async t => {
  const f = await fixture(t); await exhausted(f);
  const said = JSON.stringify({ type: 'result', is_error: true, result: "You've hit your usage limit; resets 1pm (UTC)" }) + '\n';
  const first = await f.pass(async () => {}, 1, options => spawn(process.execPath,
    ['-e', 'process.stderr.write(' + JSON.stringify(said) + ');process.exit(1);'], options));
  await Promise.all(first.runs);
  let receipt = startedRecords(f.folder).one(ID), task = await f.task();
  assert.equal(first.started.length, 1, JSON.stringify(f.logs));
  assert.equal(receipt.ai_id, 'claude'); assert.equal(receipt.executor_starts, 4); assert.equal(receipt.execution_ceiling, 5);
  assert.equal(receipt.provider_failure.reset_at, '2026-12-04T13:00:00.000Z');
  assert.equal(task.status, 'Waiting'); assert.equal(task.continuation_reviews.length, 1);
  const beforeReset = await f.pass(() => assert.fail('the quota-refused review cannot fall back to the primary provider'));
  assert.equal(beforeReset.started.length, 0);
  f.advance(3_600_001);
  const restoration = alternateProviderReview({ id: ID, ...await f.task() }, startedRecords(f.folder).one(ID),
    startedRecords(f.folder).history(ID), f.settings, f.now().toISOString());
  assert.ok(restoration.review, JSON.stringify({restoration,receipt:startedRecords(f.folder).one(ID)}));
  const second = await f.pass(() => finishOriginal(f));
  assert.equal(second.started.length, 1, JSON.stringify(f.logs));
  assert.equal((await Promise.all(second.runs))[0].finished, true);
  receipt = startedRecords(f.folder).one(ID); task = await f.task();
  assert.equal(receipt.ai_id, 'claude'); assert.equal(receipt.executor_starts, 5); assert.equal(receipt.execution_ceiling, 5);
  assert.equal(task.status, 'Done'); assert.equal(task.continuation_reviews.length, 2);
  assert.equal(task.continuation_reviews[1].executor_starts_before, 4);
  assert.equal(task.continuation_reviews[1].restored_after.review_id, task.continuation_reviews[0].id);
  assert.equal(f.launches.length, 2);
  assert.deepEqual(startedRecords(f.folder).history(ID).map(row => row.executor_starts).sort(), [3, 4]);
});

test('a lost quota-restoration review write is recovered from the original without a second allowance or premature executor', async t => {
  const f = await fixture(t); await exhausted(f);
  const said = JSON.stringify({ type: 'result', is_error: true, result: "You've hit your usage limit; resets 1pm (UTC)" }) + '\n';
  const first = await f.pass(async () => {}, 1, options => spawn(process.execPath,
    ['-e', 'process.stderr.write(' + JSON.stringify(said) + ');process.exit(1);'], options));
  await Promise.all(first.runs); f.advance(3_600_001); f.loseReply();
  const interrupted = await f.pass(() => assert.fail('the uncertain review write cannot start work'));
  assert.equal(interrupted.started.length, 0);
  assert.equal((await f.task()).continuation_reviews.length, 2);
  assert.equal(startedRecords(f.folder).one(ID).executor_starts, 4);
  f.advance(1_000);
  const resumed = await f.pass(() => finishOriginal(f));
  assert.equal(resumed.started.length, 1, JSON.stringify(f.logs)); await Promise.all(resumed.runs);
  assert.equal((await f.task()).status, 'Done'); assert.equal((await f.task()).continuation_reviews.length, 2);
  assert.equal(startedRecords(f.folder).one(ID).executor_starts, 5);
  assert.equal((await f.db.query("select count(*) as n from task_changes where kind='review'")).rows[0].n, 2);
});

test('a lost accepted review write is read back and canonically resumed once after coordinator replacement', async t => {
  const f = await fixture(t); await exhausted(f); f.loseReply();
  const first = await f.pass(() => assert.fail('unknown review write cannot start a model'));
  assert.equal(first.started.length, 0); assert.equal((await f.task()).continuation_reviews.length, 1);
  assert.equal(startedRecords(f.folder).one(ID).executor_starts, 3);
  f.advance(1_000);
  const second = await f.pass(() => finishOriginal(f));
  assert.equal(second.started.length, 1); await Promise.all(second.runs);
  assert.equal((await f.task()).status, 'Done');
  assert.equal((await f.db.query("select count(*) as n from task_changes where kind='review'")).rows[0].n, 1);
});

test('a coordinator lost after the reviewed take but before launch retains the same one-executor allowance', async t => {
  const f = await fixture(t), { record } = await exhausted(f);
  const reviewed = await f.currentCall()('/handoffs/review-alternative', { handoff_id: ID, agent_id: ME });
  const records = startedRecords(f.folder);
  records.rearm(ID);
  const continuing = { request_key: record.request_key, taken_at: record.taken_at, acting_for: null, worker_finishes: true };
  const pending = { ...record, request_key: 'accepted-review-take-with-lost-reply', taken_at: undefined, pid: undefined,
    ended_at: undefined, released_at: undefined, parked: undefined, ai_id: 'claude', claim_pending: true,
    attempt: 4, continuing, provider_review: reviewed.review };
  records.claim(pending);
  f.loseReply();
  await assert.rejects(f.currentCall()('/handoffs/take', { handoff_id: ID, agent_id: ME, request_key: pending.request_key,
    continuing, provider_review: reviewed.review }), /reply lost/);
  assert.equal((await f.task()).status, 'In progress');
  assert.equal(records.one(ID).claim_pending, true);
  assert.equal(records.one(ID).pid, undefined);
  f.advance(1_000);
  await recoverOwnedRuns({ settings: f.settings, call: f.currentCall(), now: f.now });
  assert.equal(records.one(ID).claim_pending, false);
  assert.equal(records.one(ID).release_pending, false);
  assert.equal(records.one(ID).executor_starts, 3);
  assert.equal((await f.task()).status, 'Waiting');
  f.advance(61_000);
  const pass = await f.pass(() => finishOriginal(f));
  assert.equal(pass.started.length, 1, JSON.stringify({ logs: f.logs, task: await f.task(), receipt: records.one(ID) }));
  await Promise.all(pass.runs);
  assert.equal((await f.task()).status, 'Done');
  assert.equal((await f.task()).continuation_reviews.length, 1);
  assert.equal(records.one(ID).executor_starts, 4);
  assert.equal(f.launches.length, 1);
  const history = records.history(ID);
  assert.ok(history.some(old => old.request_key === pending.request_key && !old.pid && old.executor_starts === 3));
});

test('an intentional stop racing the original review write wins the same PostgreSQL fence', async t => {
  const f = await fixture(t); await exhausted(f);
  f.beforeGuard(async () => { const task = await f.task(); await f.put(ID, 'calendar-task', { ...task, user_stop: { requested: true, no_automatic_resume: true } }); });
  const result = await f.pass(() => assert.fail('the stopped original must never execute'));
  assert.equal(result.started.length, 0); assert.equal((await f.task()).user_stop.requested, true);
  assert.equal((await f.task()).continuation_reviews, undefined);
  assert.equal(startedRecords(f.folder).one(ID).executor_starts, 3);
});

test('a task another worker already completed never receives a new alternate-provider execution', async t => {
  const f = await fixture(t); await exhausted(f);
  const reviewed = await f.currentCall()('/handoffs/review-alternative', { handoff_id: ID, agent_id: ME });
  assert.equal(reviewed.handoff.state, 'open');
  await f.put(ID, 'calendar-task', { ...(await f.task()), status: 'Done', taken_by: 'ai:another-completer', taken_at: NOW,
    check: { consumer: { identity: 'actual-checked-consumer' }, acceptance_identity: 'original-acceptance', taken_at: NOW } });
  const result = await f.pass(() => assert.fail('completed work cannot be repeated'));
  assert.equal(result.started.length, 0); assert.equal((await f.task()).taken_by, 'ai:another-completer');
});

test('only configured, installed, non-resting alternative providers are eligible and named chats keep their boundary', async t => {
  const f = await fixture(t), { task, record } = await exhausted(f);
  const choose = (change = {}, taskChange = {}, recordChange = {}, runnable = () => true) => alternateProviderReview(
    { id: ID, ...task, ...taskChange }, { ...record, ...recordChange }, [], { ...f.settings, ...change }, NOW, runnable);
  assert.equal(choose().review.ai_id, 'claude');
  for (const changed of [
    { ai_order: ['codex'] }, { resting: { claude: '2026-12-05T00:00:00Z' } },
    { ais: f.settings.ais.filter(row => row.id !== 'claude') },
  ]) assert.equal(choose(changed).review, null);
  assert.equal(choose({}, {}, {}, () => false).review, null);
  for (const source of [{ kind: 'chat', ref: 'codex:new' }, { kind: 'chat', ref: 'claude-code:actual-existing-session' }])
    assert.equal(choose({}, { source }).review, null);
  for (const change of [{ user_stop: true }, { user_stop: { no_automatic_resume: true } },
    { continuation: { ...task.continuation, cancelled: true } }, { for: 'person' }, { status: 'Not needed' },
    { continuation: { ...task.continuation, action: 'Wait for the external owner.' } }]) assert.equal(choose({}, change).review, null);
  for (const change of [{ ai_id: undefined }, { pid: process.pid }, { claim_pending: true }, { answer_pending: true },
    { native_delivery: { pending: true } }, { native_delivery: { needs_review: true } }]) assert.equal(choose({}, {}, change).review, null);
});

test('equivalent JSON key order is never a changed contract or an automatic fresh attempt budget', async t => {
  const f = await fixture(t); await exhausted(f); f.settings.ai_order = ['codex'];
  const receipt = startedRecords(f.folder).one(ID);
  const reverse = value => Array.isArray(value) ? value.map(reverse) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverse(item)])) : value;
  startedRecords(f.folder).update(ID, { job_contract: reverse(receipt.job_contract) });
  for (let i = 0; i < 2; i++) {
    const pass = await f.pass(() => assert.fail('key order is not a new contract'));
    assert.equal(pass.started.length, 0); f.advance(61_000);
  }
  assert.equal((await f.task()).status, 'Waiting');
  assert.equal(startedRecords(f.folder).one(ID).executor_starts, 3);
});

test('the configured provider becoming rested or being removed before take refuses without spending a new attempt', async t => {
  const f = await fixture(t); await exhausted(f);
  const reviewed = await f.currentCall()('/handoffs/review-alternative', { handoff_id: ID, agent_id: ME });
  assert.equal(reviewed.handoff.state, 'open');
  f.settings.resting = { claude: '2026-12-05T00:00:00Z' };
  const pass = await f.pass(() => assert.fail('a resting provider cannot receive the reviewed attempt'));
  assert.equal(pass.started.length, 0);
  assert.equal(startedRecords(f.folder).one(ID).executor_starts, 3);
  assert.equal((await f.task()).status, 'Waiting');
});

test('existing result bytes, pending native delivery and a live worker retain their owner instead of buying a provider review', async t => {
  const f = await fixture(t), { task, record } = await exhausted(f);
  const result = join(f.folder, 'retained-original-result.json'); writeFileSync(result, JSON.stringify({ result: 'already done' }));
  for (const delta of [{ result_file: result }, { native_delivery: { pending: true } },
    { native_delivery: { pending: false, pid: process.pid } }, { final_read_pending: true }, { release_pending: true }]) {
    startedRecords(f.folder).update(ID, { ...record, ...delta });
    const answer = await f.currentCall()('/handoffs/review-alternative', { handoff_id: ID, agent_id: ME });
    assert.equal(answer.review, null);
  }
  assert.equal((await f.task()).continuation_reviews, undefined);
  assert.deepEqual(JSON.parse(readFileSync(result)), { result: 'already done' });
  assert.deepEqual((await f.task()).acceptance, task.acceptance);
});

async function ownedNativeQuestion(f) {
  const root = join(f.folder, 'native-runs'), run = join(root, 'wf-1796372000-123-workflow_original');
  mkdirSync(run, { recursive: true });
  const workflow = 'workflow:original', event = 'wf-1796372000-123-workflow_original:answer';
  const id = `${f.settings.tasks.step_task_prefix}${event}`;
  const asks = { do: 'Read the retained input and give the exact answer.', submit: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } };
  const task = { status: 'Waiting', title: 'Answer the original current question', description: asks.do, outcome: asks.do,
    priority: 'medium', assignees: [ME], sent_by: 'person:original-giver', sent_at: OLD, taken_by: ME, taken_at: OLD,
    asks, for: 'anyone', source: { kind: 'workflow', ref: event },
    take_request: { key: `old-native-take:take:${id}`, taken_at: OLD },
    continuation: { owner: ME, action: f.settings.tasks.review_action, after: OLD, reason: 'The previous configured provider failed.' },
    told_as: { source: 'wf-step-answered', event_id: event, payload: { run, workflow, step: 'answer', for: 'anyone' } } };
  for (const [name, value] of Object.entries({ 'input.json': { original: 'retained' }, 'answers.json': {},
    'last.json': { run, workflow, status: 'paused', waiting: [{ step: 'answer', for: 'anyone', asks }], steps: {} },
    'told_waiting.json': { answer: { task: id, fact_id: event, for: 'anyone' } } })) writeFileSync(join(run, name), JSON.stringify(value));
  f.settings.tasks.execution_context = { ...f.settings.tasks.execution_context, native_runs: root };
  await f.put(id, 'calendar-task', task);
  const receipt = { handoff_id: id, mode: 'claim', agent_id: ME, ai_id: 'codex', request_key: 'old-native-take', taken_at: OLD,
    started_at: OLD, ended_at: OLD, released_at: OLD, pid: 2_000_000_000, code: 1, attempt: 3, executor_starts: 3,
    parked: true, job_contract: contract(task, f.settings) };
  startedRecords(f.folder).claim(receipt);
  return { id, task, run, receipt };
}

test('an owned assigned question uses the exact parent proof while ordinary unassigned admission stays closed', async t => {
  const f = await fixture(t), native = await ownedNativeQuestion(f);
  const task = { id: native.id, ...native.task };
  assert.equal((await currentWorkflowQuestion(task, f.settings, () => assert.fail('native question reads no remote parent'))).admitted, false);
  assert.equal((await currentWorkflowQuestion(task, f.settings, () => assert.fail('native question reads no remote parent'), { ownedQuestion: true })).admitted, true);
  const reviewed = await f.currentCall()('/handoffs/review-alternative', { handoff_id: native.id, agent_id: ME });
  assert.equal(reviewed.review.ai_id, 'claude');
  assert.deepEqual(reviewed.handoff.assignees, [ME]);
  writeFileSync(join(native.run, 'answers.json'), JSON.stringify({ answer: { answer: 'already accepted by another worker' } }));
  // The fresh claim retains the same reviewed authority, but the parent has advanced since the review.
  const records = startedRecords(f.folder); records.rearm(native.id);
  records.claim({ ...native.receipt, request_key: 'next-native-take', taken_at: undefined, ended_at: undefined, pid: undefined,
    ai_id: 'claude', claim_pending: true, provider_review: reviewed.review,
    continuing: { request_key: native.receipt.request_key, taken_at: OLD, acting_for: null } });
  const taken = await f.currentCall()('/handoffs/take', { handoff_id: native.id, agent_id: ME, request_key: 'next-native-take',
    provider_review: reviewed.review, continuing: { request_key: native.receipt.request_key, taken_at: OLD, acting_for: null } });
  assert.equal(taken.handoff, null);
  assert.match(taken.note, /accepted native answer/);
  assert.equal(records.one(native.id).executor_starts, 3);
});

test('a cancelled native parent cannot acquire a reviewed alternate executor', async t => {
  const f = await fixture(t), native = await ownedNativeQuestion(f);
  writeFileSync(join(native.run, 'cancelled.json'), JSON.stringify({ by: 'person:original-giver', at: OLD }));
  const answer = await f.currentCall()('/handoffs/review-alternative', { handoff_id: native.id, agent_id: ME });
  assert.equal(answer.review, null); assert.match(answer.reason, /cancelled/);
  assert.equal((await f.direct('@own-records', 'records:read', { id: native.id })).continuation_reviews, undefined);
});

test('the real reviewed assigned launch carries its strict question, retained assignment and exact new take to the paired guard', async t => {
  const f = await fixture(t), native = await ownedNativeQuestion(f);
  let observed = false;
  const pass = await f.pass(async () => {
    const receipt = startedRecords(f.folder).one(native.id);
    const task = await f.direct('@own-records', 'records:read', { id: native.id });
    const context = JSON.parse(f.launches.at(-1).context);
    assert.equal(context.request_key, receipt.request_key);
    assert.equal(context.receipt, startedRecords(f.folder).file(native.id));
    assert.equal(receipt.workflow_context.strict_question, true);
    assert.equal(receipt.workflow_context.owned_review, task.continuation_reviews[0].id);
    assert.equal(receipt.take_signature, task.take_request.signature);
    assert.ok(receipt.take_signature);
    assert.deepEqual(receipt.provider_review.assignees, task.assignees);
    assert.deepEqual(receipt.provider_review.question.asks, task.asks);
    assert.equal(receipt.executor_starts, 4);
    observed = true;
  }, 1);
  assert.equal(pass.started.length, 1);
  await Promise.all(pass.runs);
  assert.equal(observed, true);
  assert.equal(f.launches.length, 1);
});

test('changed original asks cannot acquire a review on the old exact native question', async t => {
  const f = await fixture(t), native = await ownedNativeQuestion(f);
  await f.put(native.id, 'calendar-task', { ...native.task, asks: { ...native.task.asks, do: 'A different original question' } });
  const answer = await f.currentCall()('/handoffs/review-alternative', { handoff_id: native.id, agent_id: ME });
  assert.equal(answer.review, null);
  assert.match(answer.reason, /exact supported question/);
  assert.equal((await f.direct('@own-records', 'records:read', { id: native.id })).continuation_reviews, undefined);
});
