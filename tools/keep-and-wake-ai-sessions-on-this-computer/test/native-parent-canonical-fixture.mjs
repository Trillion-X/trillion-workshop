// The existing exhausted original continues through one untried configured provider. Canonical task moves and
// real PostgreSQL conditional writes own every review, resume and take; consumer evidence owns completion.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { recordsInTables, runTaskMove, tasksIn } from '../../plan-tasks-and-todo-lists/run-a-task-move.mjs';
import { changeATask, finishATask, takeATask } from '../../plan-tasks-and-todo-lists/task-moves.mjs';
import { alternateProviderReview, currentWorkflowQuestion, providerReviewCredit, recoverOwnedRuns, runPass, startedRecords, taskCaller } from '../harness/take-open-work.mjs';
import shared from '../harness/take-open-work.json' with { type: 'json' };

export const NOW = '2026-12-04T12:00:00.000Z';
export const OLD = '2026-12-04T08:00:00.000Z';
const ID = 'record:calendar-task:original-outcome';
const OLD_OWNER = 'ai:original-cloud-owner';
export const ME = 'ai:take-open-work-fixture';
const CONSUMER = 'user:original-consumer';
const measured = { load_per_core: 0, free_memory_bytes: Infinity };
const original = () => ({ status: 'In progress', title: 'Restore the original consumer', description: 'Read the checkpoint and finish only remaining work.',
  outcome: 'The real consumer is ready and installed', assignees: [OLD_OWNER], sent_by: 'person:original-giver', sent_at: OLD,
  taken_by: OLD_OWNER, taken_at: OLD, priority: 'urgent', source: { kind: 'user-conversation', ref: 'chat:original-instructions' },
  obligations: [{ id: 'install', outcome: 'The consumer is installed' }],
  acceptance: { outcome: 'The real consumer is ready and installed', target: { type: 'user', id: CONSUMER },
    rules: [{ id: 'outcome', path: 'ready', equals: [true] }, { id: 'install', path: 'installed', equals: [true] }] },
  evidence: 'The earlier read and its effect are already kept. Do not repeat them.' });

export async function canonicalNativeFixture(t, native) {
  const ID = native.task.id;
  const db = new PGlite();
  const folder = native.folder;
  t.after(async () => { await db.close(); rmSync(folder, { recursive: true, force: true }); });
  await db.exec(`create table calendar_tasks (id text primary key, title text, description text, status text, priority text, assignees jsonb,
    sent_by text, sent_at text, taken_by text, taken_at text, finished_by text, finished_at text, outcome text, result text, summary text,
    details jsonb, plain_title text, made_at timestamptz, changed_at timestamptz, notes text);
    create table users (id text primary key, name text, kind text, can jsonb, live jsonb, details jsonb, moved_from jsonb);
    create table task_changes (id bigint generated always as identity primary key, task_id text, at timestamptz, kind text, status text, title text, superseded_because text);`);
  let time = new Date(NOW), beforeGuard = null, lostKeepReply = false, lostTakeReply = false;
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
  const settings = { ...shared, tasks_store: native.settings.tasks_store, use_ai: 'codex', ai_order: ['codex', 'claude'], ais: shared.ais.map(row => ({ ...row, command: [process.execPath, '-e', 'void 0', '{prompt}'] })), state_folder: folder,
    working_folder: tmpdir(), work_mcp: null, triage: null, retry_unfinished_minutes: [0, 0], max_concurrent: 1,
    headroom: { most_load_per_core: Infinity, least_free_memory_bytes: 0 },
    tasks: { ...shared.tasks, execution_context: { ...shared.tasks.execution_context, ...native.settings.tasks.execution_context }, recover_inactive_owners: { kinds: [] }, acts_for: [], recovery_after_seconds: 0 } };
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
    if (input.tool === settings.tasks.take_tool && lostTakeReply) { lostTakeReply = false; lostKeepReply = true; }
    try { return { exit_code: 0, result: await tools[input.tool]({ input: input.input, task: { request_key: key } }, { now: () => time }) }; }
    catch (error) { return { state: 'failed', error: error.message }; }
  };
  const raw = Object.assign(async () => { throw new Error('No legacy task or messaging route is allowed.'); }, { resource });
  let ready = true;
  let returnNative = async (_settings, records, receipt) => {
    records.update(receipt.handoff_id, { native_delivery: { ...receipt.native_delivery, pending: false, ended_at: time.toISOString(), ack: { state: 'accepted' } } });
    return { state: 'accepted' };
  };
  const currentCall = () => taskCaller(raw, settings, { now: () => time, computer: 'Fixture',
    nativeReady: () => ({ ready, protocol: 'native-task-answer-v1', review_protocol: 'native-parent-review-v1', host: {program:'/fixture/current-native-owner',built_from:'b'.repeat(40),native_runs:native.root} }),
    nativeContinue: (...args) => returnNative(...args) });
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
    beforeGuard: action => { beforeGuard = action; }, loseReply: () => { lostKeepReply = true; },
    ready: value => { ready = value; }, nativeReturn: fn => { returnNative = fn; }, loseTakeReply: () => { lostTakeReply = true; } };
}
