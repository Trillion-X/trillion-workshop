// tools/workflows/test/cancel-a-workflow-run.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cancelWorkflowRun } from '../do-work/cancel-a-workflow-run.mjs';
import { holderCheck, UNNAMED } from '../read-data/workflow-run-holder.mjs';
import { fakeDoor } from './door-fake.mjs';

const RUN = 'a'.repeat(64);
const DATABASE = 'person_for_test';
// The run envelope a waiting task carries: run.started_by is the starter the engine copies from the start fact.
const envelope = (startedBy, extra = {}) => [{ run: { run: RUN, actor: 'acct', started_by: startedBy }, recorded: null, given_to: [], ...extra }];
// A run the engine started: its envelope names no starter, its wf_runs row records engine:<wake>, its steps were given to actors.
const engineRun = { recorded: 'engine:a-workflow-was-chosen', given_to: ['ai:codex-c488c6a0de1f-on-mac'] };
const cancel = (fake, input) => cancelWorkflowRun({ run_key: RUN, caller: 'me', database: DATABASE, ...input }, { door: fake.door, fetchImpl: fake.fetchImpl });

test('holder check refuses when the run does not record its starter, and says why', () => {
  assert.equal(holderCheck({ started_by: null }, 'me').why, UNNAMED);
  assert.equal(holderCheck({ started_by: 'other' }, 'me').ok, false);
  assert.deepEqual(holderCheck({ started_by: 'me' }, 'me'), { ok: true });
  assert.equal(holderCheck({ started_by: 'me' }, '').ok, false);
  const engine = { actor: 'acct', started_by: 'engine:a-workflow-was-chosen', given_to: ['ai:codex-1'] };
  assert.deepEqual(holderCheck(engine, 'ai:codex-1'), { ok: true }, 'an actor a step of an engine run was given to holds it');
  assert.deepEqual(holderCheck(engine, 'acct'), { ok: true }, 'and so does the account the engine ran it for');
  assert.match(holderCheck(engine, 'ai:stranger').why, /^the engine started the run \(engine:a-workflow-was-chosen\); it is held by acct, ai:codex-1, not ai:stranger/);
});

// Dec 13 2026: a duplicate correction run the engine started, whose step was given to ai:codex-c488c6a0de1f-on-mac, could not be
// cancelled by that actor (every engine run was refused as recording no starter), so its writes were made by hand.
test('an engine-started run is cancelled by an actor its step was given to: the starter is read from its run row', async () => {
  const fake = fakeDoor({ rows: envelope(null, engineRun) });
  const done = await cancelWorkflowRun({ run_key: RUN, caller: 'ai:codex-c488c6a0de1f-on-mac', database: DATABASE, why: 'a duplicate of run b' },
    { door: fake.door, fetchImpl: fake.fetchImpl });
  assert.equal(done.run_key, RUN);
  const read = fake.calls.find(call => call.input?.input?.sql?.includes('from wf_runs w where w.run_id = $1'));
  assert.ok(read, 'the starter is read from the run row the run-start reader wrote');
  const update = fake.calls.find(call => call.input?.input?.sql?.includes("set status = 'Withdrawn'"));
  assert.deepEqual(update.input.input.params, [RUN, 'ai:codex-c488c6a0de1f-on-mac', 'a duplicate of run b']);
  const marked = fake.calls.find(call => call.input?.input?.sql?.startsWith('update wf_runs'));
  assert.deepEqual(marked.input.input.params, [RUN, 'ai:codex-c488c6a0de1f-on-mac', 'a duplicate of run b']);
});

test('an engine-started run refuses a caller none of its steps was given to, before any change', async () => {
  const fake = fakeDoor({ rows: envelope(null, engineRun) });
  await assert.rejects(cancel(fake), /the engine started the run .* not me; nothing was done/);
  assert.equal(fake.calls.filter(call => call.input?.input?.sql?.includes("set status = 'Withdrawn'")).length, 0);
  assert.equal(fake.calls.filter(call => call.input?.input?.sql?.startsWith('update wf_runs')).length, 0);
});

test('cancel refuses before any change while the starter is not recorded', async () => {
  const fake = fakeDoor({ rows: envelope(null) });
  await assert.rejects(cancel(fake), /does not record/);
  assert.equal(fake.calls.filter(call => call.method === 'tools:cancel').length, 0);
  assert.equal(fake.calls.filter(call => call.input?.input?.sql?.includes("set status = 'Withdrawn'")).length, 0);
});

test('cancel withdraws only this run\'s waiting tasks when the starter matches, and asks the engine for no cancel', async () => {
  const fake = fakeDoor({ rows: envelope('me') });
  const done = await cancel(fake, { why: 'stop' });
  assert.deepEqual(done, { run_key: RUN, withdrawn: 0, run_row: 'cancelled' });
  const update = fake.calls.find(call => call.input?.input?.sql?.includes("set status = 'Withdrawn'"));
  assert.match(update.input.input.sql, /payload'->'run'->>'run' = \$1/);
  assert.match(update.input.input.sql, /not in \('Done', 'Withdrawn', 'Not needed'\)/);
  assert.deepEqual(update.input.input.params, [RUN, 'me', 'stop']);
  assert.equal(fake.calls.some(call => call.method === 'tools:cancel'), false);
});

test('cancel refuses a run key that is not a supported exact hex key, and a database name that is not plain', async () => {
  await assert.rejects(cancelWorkflowRun({ run_key: 'nope', caller: 'me', database: DATABASE }, { door: fakeDoor().door, fetchImpl: fakeDoor().fetchImpl }), /run key/);
  await assert.rejects(cancel(fakeDoor(), { database: 'x; drop' }), /give database/);
});

// A stateful account for the run: its tasks and its wf_runs row, answered by what the statements say.
function account({ status, startedBy = 'me', tasks = [], runKey = RUN }) {
  const state = { row: status ? { status, started_by: startedBy, waiting: ['audience'], failed: [] } : null, tasks: tasks.map(task => ({ ...task })), writes: [] };
  const sql = (text, params) => {
    assert.equal(params[0], runKey, 'every SQL statement must use the full run key');
    if (text.includes('from calendar_tasks t')) return tasks.length ? [{ run: { run: runKey, actor: 'acct', started_by: startedBy } }] : [];
    if (text.includes("set status = 'Withdrawn'")) {
      const open = state.tasks.filter(task => !['Done', 'Withdrawn', 'Not needed'].includes(task.status));
      for (const task of open) task.status = 'Withdrawn';
      if (open.length) state.writes.push('tasks');
      return open.map(task => ({ id: task.id }));
    }
    if (text.startsWith('select started_by, status from wf_runs')) return state.row ? [{ started_by: state.row.started_by, status: state.row.status }] : [];
    if (text.startsWith('select status from wf_runs')) return state.row ? [{ status: state.row.status }] : [];
    if (text.startsWith('update wf_runs')) {
      if (!state.row || !['paused', 'started'].includes(state.row.status)) return [];
      Object.assign(state.row, { status: 'cancelled', waiting: [] });
      state.row.failed.push({ cancelled: { by: params[1], why: params[2] } });
      state.writes.push('row');
      return [{ run_id: params[0] }];
    }
    return undefined;
  };
  return { state, fake: fakeDoor({ sql }) };
}

test('a paused run with a waiting task: the task is withdrawn, the row is cancelled with the why, run_row says so', async () => {
  const { state, fake } = account({ status: 'paused', tasks: [{ id: 't1', status: 'To do' }] });
  const done = await cancel(fake, { why: 'runaway wake' });
  assert.deepEqual(done, { run_key: RUN, withdrawn: 1, run_row: 'cancelled' });
  assert.equal(state.tasks[0].status, 'Withdrawn');
  assert.equal(state.row.status, 'cancelled');
  assert.deepEqual(state.row.waiting, []);
  assert.equal(state.row.failed.at(-1).cancelled.why, 'runaway wake');
  assert.equal(state.row.failed.at(-1).cancelled.by, 'me');
  assert.equal(fake.calls.some(call => call.method === 'tools:cancel'), false);
});

test('a paused run whose tasks were withdrawn earlier is still cancelled, through the starter on its wf_runs row, and a wrong caller is refused', async () => {
  const wrong = account({ status: 'paused' });
  await assert.rejects(cancel(wrong.fake, { caller: 'someone-else' }), /was started by me, not someone-else/);
  assert.equal(wrong.state.row.status, 'paused');
  assert.deepEqual(wrong.state.writes, []);
  const { state, fake } = account({ status: 'paused', tasks: [] });
  const done = await cancel(fake, { why: 'tasks gone' });
  assert.deepEqual(done, { run_key: RUN, withdrawn: 0, run_row: 'cancelled' });
  assert.equal(state.row.status, 'cancelled');
  assert.equal(state.row.failed.at(-1).cancelled.why, 'tasks gone');
});

test('a run whose row does not record a starter is refused even with no task left', async () => {
  const { state, fake } = account({ status: 'paused', startedBy: null });
  await assert.rejects(cancel(fake), /does not record/);
  assert.deepEqual(state.writes, []);
});

test('a completed run is already-ended and nothing is written', async () => {
  const { state, fake } = account({ status: 'completed' });
  assert.deepEqual(await cancel(fake), { run_key: RUN, withdrawn: 0, run_row: 'already-ended' });
  assert.equal(state.row.status, 'completed');
  assert.deepEqual(state.writes, []);
  const withTask = account({ status: 'completed', tasks: [{ id: 't1', status: 'Done' }] });
  assert.deepEqual(await cancel(withTask.fake), { run_key: RUN, withdrawn: 0, run_row: 'already-ended' });
  assert.equal(withTask.state.row.status, 'completed');
});

test('a run with tasks but no wf_runs row answers no-row, and a run known to neither is refused', async () => {
  const noRow = account({ status: null, tasks: [{ id: 't1', status: 'To do' }] });
  assert.deepEqual(await cancel(noRow.fake), { run_key: RUN, withdrawn: 1, run_row: 'no-row' });
  await assert.rejects(cancel(account({ status: null }).fake), /no waiting task belongs/);
});

test('the tool keeps no status of its own: every statement it sends is a read or a change of this run', async () => {
  const { fake } = account({ status: 'paused', tasks: [{ id: 't1', status: 'To do' }] });
  await cancel(fake);
  const sqls = fake.calls.filter(call => call.input?.input?.sql).map(call => call.input.input.sql);
  assert.equal(sqls.some(text => /task_statuses/.test(text)), false);
});

test('cancel uses the entire 128-hex native run key, keeps the holder check, and can be repeated without new writes', async () => {
  const runKey = RUN + 'b'.repeat(64);
  const { state, fake } = account({ status: 'paused', tasks: [{ id: 'native-task', status: 'To do' }], runKey });
  await assert.rejects(cancel(fake, { run_key: runKey, caller: 'someone-else' }), /was started by me, not someone-else/);
  assert.deepEqual(state.writes, []);
  const done = await cancel(fake, { run_key: runKey });
  assert.deepEqual(done, { run_key: runKey, withdrawn: 1, run_row: 'cancelled' });
  assert.equal(state.tasks[0].status, 'Withdrawn');
  assert.equal(state.row.status, 'cancelled');
  const writes = [...state.writes];
  assert.deepEqual(await cancel(fake, { run_key: runKey }), { run_key: runKey, withdrawn: 0, run_row: 'already-ended' });
  assert.deepEqual(state.writes, writes);
});

test('cancel refuses malformed native run keys before reading or changing rows', async () => {
  for (const run_key of ['a'.repeat(63), 'a'.repeat(65), 'a'.repeat(127), 'a'.repeat(129), 'a'.repeat(127) + 'g', 'a'.repeat(128) + '\n']) {
    const fake = fakeDoor();
    await assert.rejects(cancel(fake, { run_key }), /run_key is the exact/);
    assert.equal(fake.calls.length, 0);
  }
});

test('the full native key keeps the engine-started holder rule from main, including wrong-caller refusal', async () => {
  const runKey = RUN + 'c'.repeat(64);
  const rows = [{ run: { run: runKey, actor: 'acct', started_by: null }, recorded: 'engine:a-workflow-was-chosen/elestio', given_to: ['ai:assigned-test'] }];
  const wrong = fakeDoor({ rows });
  await assert.rejects(cancel(wrong, { run_key: runKey, caller: 'ai:stranger' }), /the engine started the run .* not ai:stranger; nothing was done/);
  assert.equal(wrong.calls.filter(call => call.input?.input?.sql?.startsWith('update')).length, 0);
  const allowed = fakeDoor({ rows });
  const done = await cancel(allowed, { run_key: runKey, caller: 'ai:assigned-test' });
  assert.equal(done.run_key, runKey);
  assert.equal(done.run_row, 'cancelled');
  for (const call of allowed.calls) {
    if (call.input?.input?.sql) assert.equal(call.input.input.params[0], runKey);
  }
});
