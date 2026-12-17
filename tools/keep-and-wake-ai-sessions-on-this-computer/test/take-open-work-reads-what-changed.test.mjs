// A pass reads only what changed (harness/take-open-work.mjs keptOpenRead, taskCaller /handoffs/open-page), runs the task
// store's SQL on this computer when it names its own reader (sqlHere), and settles a pending claim the task's rule refuses
// (recoverOwnedRuns). Why (Dec 17 2026): a pass read all 543 open tasks again every minute through the engine (107.6 s),
// though about 7 rows a minute change, and one refused receipt asked again about every 80 s for days (751 log lines).
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { keptOpenRead, recoverOwnedRuns, sqlHere, startedRecords } from '../harness/take-open-work.mjs';
import { recordsInTables } from '../../plan-tasks-and-todo-lists/run-a-task-move.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const OPEN = ['To do', 'In progress', 'Waiting', 'Blocked', 'Not started'];
const row = (id, status, at, extra = {}) => ({ id, value: { status, assignees: ['ai:me'], ...extra }, changed_at: at });

test('the first two reads read every open page; after them a pass asks only for what changed since the read before the last', () => {
  const map = new Map();
  const read = () => keptOpenRead(map, 'store\nai:me', '[]');
  const first = read();
  assert.equal(first.since(), null, 'nothing kept yet');
  first.fill([row('a', 'To do', '2026-12-17T10:00:00Z'), row('b', 'To do', '2026-12-17T10:05:00Z')], { first: true });
  first.finish();
  assert.equal(read().since(), null, 'one complete read is not enough: a write may have been committing during it');
  read().fill([row('a', 'To do', '2026-12-17T10:00:00Z'), row('b', 'To do', '2026-12-17T10:06:00Z')], { first: true });
  read().finish();
  assert.equal(read().since(), '2026-12-17T10:05:00Z', 'the cursor of the read before the last');
  read().apply([row('c', 'To do', '2026-12-17T10:07:00Z'), row('a', 'Done', '2026-12-17T10:08:00Z')], OPEN);
  assert.deepEqual(read().rows().map(r => r.id).sort(), ['b', 'c'], 'a new open task is kept and a finished one dropped');
  assert.equal(read().since(), '2026-12-17T10:06:00Z');
  read().apply([], OPEN);
  assert.equal(read().since(), '2026-12-17T10:08:00Z', 'the cursor never goes back');
});

test('a kept task that changed and no longer fits this worker (handed on to someone else) is dropped, never left as its own', () => {
  const map = new Map();
  const read = keptOpenRead(map, 'store\nai:me', '[]');
  for (let n = 0; n < 2; n += 1) { read.fill([row('a', 'To do', '2026-12-17T10:00:00Z'), row('b', 'To do', '2026-12-17T10:00:00Z')], { first: true }); read.finish(); }
  // Every changed row (ids and status only) names a; the rows this worker may take do not: it was handed on.
  read.apply([], OPEN, [{ id: 'a', value: { status: 'To do' }, changed_at: '2026-12-17T10:09:00Z' }]);
  assert.deepEqual(read.rows().map(r => r.id), ['b']);
  read.forget('b');
  assert.deepEqual(read.rows(), [], 'a task the store no longer holds is forgotten when its take says so');
});

test('a new selection (an owner went inactive) starts over with full reads', () => {
  const map = new Map();
  const before = keptOpenRead(map, 'store\nai:me', '["mine"]');
  for (let n = 0; n < 2; n += 1) { before.fill([row('a', 'To do', '2026-12-17T10:00:00Z')], { first: true }); before.finish(); }
  assert.notEqual(before.since(), null);
  const after = keptOpenRead(map, 'store\nai:me', '["mine","an inactive owner"]');
  assert.equal(after.since(), null);
  assert.deepEqual(after.rows(), []);
});

test('the task store lists only the rows changed after a time, by the statement it runs', async () => {
  const statements = [];
  const store = recordsInTables(async (sql, params) => { statements.push({ sql, params }); return []; }, { rest: async () => { throw new Error('no other call'); } });
  await store('@own-records', 'records:list', { type: 'calendar-task', limit: 100, changed_after: '2026-12-17T10:05:00Z', fields: ['status'] });
  assert.match(statements[0].sql, /changed_at > \$1::timestamptz/);
  assert.deepEqual(statements[0].params.slice(0, 1), ['2026-12-17T10:05:00Z']);
  await assert.rejects(store('@own-records', 'records:list', { type: 'calendar-task', changed_after: 'soon' }), /changed_after needs a time/);
});

test('with its own SQL reader this computer runs the store\'s SQL itself; without one it keeps the engine road', async () => {
  assert.equal(sqlHere({ credential_name: 'db-connection' }, null), null);
  const asked = [];
  const run = sqlHere({ credential_name: 'db-connection' }, async request => { asked.push(request); return { exit_code: 0, result: { rows: [{ id: 'x' }] } }; });
  assert.deepEqual(await run('select 1', []), [{ id: 'x' }]);
  assert.deepEqual(asked, [{ credential_name: 'db-connection', sql: 'select 1', params: [], read_only: true }], 'a read says it only reads');
  await run('  SELECT id from t', []);
  await run('with guard_0 as (select 1) update calendar_tasks set status = $1', ['Done']);
  await run('update calendar_tasks set status = $1', ['Done']);
  assert.deepEqual(asked.slice(1).map(request => request.read_only ?? false), [true, false, false], 'only a statement that starts with select is a read');
  const failing = sqlHere({ credential_name: 'db-connection' }, async () => ({ exit_code: 1, error: 'refused' }));
  await assert.rejects(failing('select 1', []), /on this computer failed: refused/);
});

test('a pending claim whose take the task refuses (it is Not needed) is settled once, not asked again every pass', async t => {
  const folder = tempFolder(join(tmpdir(), 'refused-claim-recovery-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const records = startedRecords(folder);
  const ID = 'record:calendar-task:step-wf-dead-run:titles-and-hooks';
  records.claim({ handoff_id: ID, mode: 'claim', agent_id: 'ai:me', started_at: '2026-12-16T10:00:00Z', request_key: 'k-1', claim_pending: true, executor_starts: 0 });
  const settings = { ...settingsFile, state_folder: folder };
  const logged = [];
  let takes = 0;
  const call = Object.assign(async path => {
    if (path === '/handoffs/take') { takes += 1; throw Object.assign(new Error('A task that is Not needed cannot be given "take".'), { refused: true }); }
    return { progress: null };
  }, { tasks: true });
  await recoverOwnedRuns({ settings, call, log: entry => logged.push(entry), now: () => new Date('2026-12-17T13:00:00Z') });
  await recoverOwnedRuns({ settings, call, log: entry => logged.push(entry), now: () => new Date('2026-12-17T13:01:00Z') });
  assert.equal(takes, 1, 'asked once');
  assert.equal(records.one(ID).claim_pending, false);
  assert.match(records.one(ID).refused, /Not needed/);
  assert.deepEqual(logged.map(entry => entry.did), ['claim recovery settled: the task refuses the take']);
});

test('a pending claim whose take is lost in transport stays pending and is asked again', async t => {
  const folder = tempFolder(join(tmpdir(), 'lost-claim-recovery-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const records = startedRecords(folder);
  const ID = 'record:calendar-task:lost-take';
  records.claim({ handoff_id: ID, mode: 'claim', agent_id: 'ai:me', started_at: '2026-12-16T10:00:00Z', request_key: 'k-2', claim_pending: true, executor_starts: 0 });
  const call = Object.assign(async path => { if (path === '/handoffs/take') throw new Error('fetch failed'); return { progress: null }; }, { tasks: true });
  const logged = [];
  await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, log: entry => logged.push(entry), now: () => new Date('2026-12-17T13:00:00Z') });
  assert.equal(records.one(ID).claim_pending, true, 'an uncertain take is never settled');
  assert.deepEqual(logged.map(entry => entry.did), ['claim recovery pending']);
});
