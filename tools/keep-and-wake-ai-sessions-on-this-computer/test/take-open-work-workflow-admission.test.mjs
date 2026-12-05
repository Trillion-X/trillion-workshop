// Actual canonical task moves and database CAS surround each current native/engine question. The external model
// and native owner's protocol/acknowledgment are explicit boundaries; admission, exact claims, answer validation,
// and canonical completion remain production code. Native process/host behavior has its own separate tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { recordsInTables } from '../../plan-tasks-and-todo-lists/run-a-task-move.mjs';
import { changeATask, finishATask, takeATask } from '../../plan-tasks-and-todo-lists/task-moves.mjs';
import { currentWorkflowQuestion, resultFileOf, runPass, startedRecords, taskCaller } from '../harness/take-open-work.mjs';
import shared from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-04T12:00:00.000Z';
const ME = 'ai:take-open-work-fixture';
const WORKFLOW = 'workflow:fixture';
const ASK = { do: 'Read the already-produced consumer and answer with its observed value.',
  submit: { type: 'object', properties: { word: { const: 'ready' } }, required: ['word'], additionalProperties: false } };
const SHAPE = { 'told_as.source': ['wf-step-answered', 'workflow-step-answered'], for: ['anyone'], 'asks.submit': true, 'asks.checks': false };
const json = (path, value) => writeFileSync(path, JSON.stringify(value));

async function fixture(t, source = 'wf-step-answered') {
  const db = new PGlite();
  const folder = tempFolder(join(tmpdir(), 'workflow-admission-'));
  t.after(async () => { await db.close(); rmSync(folder, { recursive: true, force: true }); });
  const root = join(folder, 'wf', 'runs');
  const native = join(root, '1790000000-1-workflow_fixture');
  mkdirSync(native, { recursive: true });
  const run = source === 'wf-step-answered' ? native : 'fixture-engine-run';
  const event = source === 'wf-step-answered' ? `wf-${basename(native)}:answer` : `${run}:answer:definition-pin-one`;
  const id = `record:calendar-task:step-${event}`;
  const told = { source, event_id: event, payload: { run: source === 'wf-step-answered' ? run : { run }, workflow: WORKFLOW, step: 'answer', for: 'anyone' } };
  let parent = { run, workflow: WORKFLOW, status: 'paused', waiting: [{ step: 'answer', for: 'anyone', asks: structuredClone(ASK), unfilled: [], told_as: told }] };
  json(join(native, 'last.json'), parent);
  json(join(native, 'input.json'), { request: 'The original consumer must return ready.' });
  json(join(native, 'told_waiting.json'), { answer: { task: id, fact_id: event, for: 'anyone' } });
  json(join(native, 'answers.json'), { earlier: { kept: 'already completed' } });
  await db.exec(`create table calendar_tasks (id text primary key, title text, description text, status text, priority text, assignees jsonb,
    sent_by text, sent_at text, taken_by text, taken_at text, finished_by text, finished_at text, outcome text, result text, summary text,
    details jsonb, plain_title text, made_at timestamptz, changed_at timestamptz, notes text);
    create table users (id text primary key, name text, kind text, can jsonb, live jsonb, details jsonb, moved_from jsonb);
    create table task_changes (id bigint generated always as identity primary key, task_id text, at timestamptz, kind text, status text, title text, superseded_because text);`);
  const direct = recordsInTables(async (sql, params) => (await db.query(sql, params)).rows);
  const put = async (key, type, value) => {
    const before = await direct('@own-records', 'records:read', { id: key });
    await direct('@own-records', 'records:write', { records: [{ id: key, type, value, expected: before ? { type, value: before } : null }] });
  };
  const original = { status: 'To do', title: 'Verify the original consumer', outcome: ASK.do, assignees: [],
    sent_by: WORKFLOW, sent_at: NOW, priority: 'medium', for: 'anyone', workflow: WORKFLOW, asks: structuredClone(ASK), told_as: told };
  await put(id, 'calendar-task', original);
  await put(ME, 'user', { kind: 'cli', can: ['any'], live: { seen_at: NOW, minutes: 60 } });
  const settings = { ...shared, tasks_store: 'fixture-store', state_folder: join(folder, 'worker'), working_folder: folder,
    use_ai: 'claude', ai_order: ['claude'], work_mcp: null, max_concurrent: 1, triage: null,
    retry_unfinished_minutes: [0, 0], headroom: { most_load_per_core: 1, least_free_memory_bytes: 1 },
    tasks: { ...shared.tasks, take_unassigned_when: [SHAPE], acts_for: [], recover_inactive_owners: { kinds: [] },
      execution_context: { ...shared.tasks.execution_context, native_runs: root } } };
  const tools = { [settings.tasks.take_tool]: takeATask, [settings.tasks.move_tool]: changeATask, [settings.tasks.finish_tool]: finishATask };
  let unavailable = false, beforeGuard = null, afterAdmission = null;
  const moves = [], launched = [], launchArguments = [], nativeReturns = [], logs = [];
  const raw = Object.assign(async () => { throw new Error('No legacy delivery path is allowed.'); }, { resource: async (_address, method, input, key) => {
    if (method === 'tools:read') { if (unavailable) throw new Error('existing owner unavailable'); return structuredClone(parent); }
    assert.equal(method, 'tools:run');
    if (input.tool === 'tool:run-sql-in-my-database') {
      if (input.input.sql.startsWith('with guard_') && beforeGuard) { const action = beforeGuard; beforeGuard = null; await action(); }
      return { exit_code: 0, result: { rows: (await db.query(input.input.sql, input.input.params)).rows } };
    }
    moves.push({ tool: input.tool, input: input.input, key });
    return { exit_code: 0, result: await tools[input.tool]({ input: input.input, task: { request_key: key } }, { now: () => new Date(NOW) }) };
  } });
  const call = () => {
    const actual = taskCaller(raw, settings, { now: () => new Date(NOW), computer: 'Fixture',
      nativeReady: () => ({ ready: !unavailable, protocol: 'native-task-answer-v1', review_protocol: 'native-parent-review-v1',
        reason: unavailable ? 'The existing native owner is unavailable.' : undefined,
        host: { program: '/fixture/native-owner', built_from: 'b'.repeat(40), native_runs: root } }),
      nativeContinue: async (_settings, receipts, receipt) => {
        const current = await direct('@own-records', 'records:read', { id });
        const request = receipt.native_delivery.request;
        assert.equal(current.status, 'In progress', 'the task stays open until its native owner accepts the result');
        assert.equal(receipt.native_delivery.pending, true);
        assert.deepEqual({ protocol: request.protocol, task: request.task, run: request.run, workflow: request.workflow,
          step: request.step, event_id: request.event_id, taken_by: request.taken_by, taken_at: request.taken_at,
          take_key: request.take_key, take_signature: request.take_signature },
        { protocol: 'native-task-answer-v1', task: id, run: native, workflow: WORKFLOW, step: 'answer', event_id: event,
          taken_by: current.taken_by, taken_at: current.taken_at, take_key: current.take_request.key,
          take_signature: current.take_request.signature });
        assert.deepEqual(JSON.parse(request.answer_text), current.answer);
        assert.deepEqual(current.answer, { word: 'ready' });
        assert.equal(nativeReturns.length, 0, 'this successful original needs one acknowledged return');
        nativeReturns.push(structuredClone(request));
        const ack = { state: 'accepted', task: id, run: native, step: 'answer', event_id: event,
          answer_identity: request.answer_identity };
        receipts.update(id, { native_delivery: { ...receipt.native_delivery, pending: false, ended_at: NOW, ack } });
        return ack;
      } });
    return Object.assign(async (path, body) => {
      const answer = await actual(path, body);
      if (path === '/handoffs/admit-workflow' && answer.admitted && afterAdmission) { const action = afterAdmission; afterAdmission = null; await action(); }
      return answer;
    }, { tasks: true });
  };
  const task = () => direct('@own-records', 'records:read', { id });
  const update = async patch => put(id, 'calendar-task', { ...await task(), ...patch });
  const setParent = value => { parent = value; json(join(native, 'last.json'), parent); };
  const pass = (more = {}) => runPass({ settings, call: call(), computer: 'Fixture', now: () => new Date(NOW),
    measure: () => ({ load_per_core: 0, free_memory_bytes: 1024 }), locate: () => '/fixture/model', log: row => logs.push(row),
    spawnRun: (_program, _args, options) => {
      launchArguments.push(_args);
      launched.push(JSON.parse(options.env[settings.tasks.execution_context.environment]));
      const child = new EventEmitter(); child.pid = process.pid; child.kill = () => {};
      setImmediate(() => { json(resultFileOf(settings, id), { result: { word: 'ready' }, evidence: 'The original consumer was read and returned ready.' }); child.emit('close', 0); });
      return child;
    }, ...more });
  return { db, folder, root, native, run, event, id, told, settings, task, update, setParent, parent: () => structuredClone(parent),
    put, original, call, pass, moves, launched, launchArguments, nativeReturns, logs, unavailable: () => { unavailable = true; },
    beforeGuard: action => { beforeGuard = action; }, afterAdmission: action => { afterAdmission = action; } };
}

for (const source of ['wf-step-answered', 'workflow-step-answered']) {
  test(`${source}: the same original question gets a canonical owner and checked result without repeating earlier answers`, async t => {
    const f = await fixture(t, source);
    const prior = readFileSync(join(f.native, 'answers.json'), 'utf8');
    const pass = await f.pass(); await Promise.all(pass.runs);
    assert.equal(f.launched.length, 1);
    const current = await f.task();
    assert.equal(current.status, 'Done', current.released?.words);
    assert.equal(current.taken_by, ME);
    assert.deepEqual(current.answer, { word: 'ready' });
    const receipt = startedRecords(f.settings.state_folder).one(f.id);
    assert.equal(receipt.workflow_context.event_id, f.event);
    assert.equal(receipt.workflow_context.strict_question, true);
    assert.equal(f.nativeReturns.length, source === 'wf-step-answered' ? 1 : 0);
    if (source === 'wf-step-answered') assert.equal(receipt.native_delivery.ack.answer_identity, f.nativeReturns[0].answer_identity);
    assert.equal(readFileSync(join(f.native, 'answers.json'), 'utf8'), prior, 'the task worker does not resend accepted workflow answers');
    assert.equal((await f.db.query('select count(*) as count from calendar_tasks')).rows[0].count, 1);
  });
}

const refusals = {
  'explicit task stop': f => f.update({ user_stop: { requested: true } }),
  'explicit human assignee': f => f.update({ assignees: ['person:answerer'] }),
  'explicit human question': async f => { const task = await f.task(); await f.update({ for: 'person:answerer', told_as: { ...task.told_as, payload: { ...task.told_as.payload, for: 'person:answerer' } } }); },
  'completed elsewhere': f => f.setParent({ ...f.parent(), status: 'completed', waiting: [] }),
  'replacement definition asks': f => { const parent = f.parent(); parent.waiting[0].asks.do = 'A different original obligation'; f.setParent(parent); },
  'accepted native answer before projection': f => json(join(f.native, 'answers.json'), { answer: { word: 'ready' }, earlier: true }),
  'native cancellation marker': f => writeFileSync(join(f.native, 'cancelled.json'), ''),
  'kept cancellation before marker': f => { mkdirSync(join(f.root, '..', 'unsynced')); json(join(f.root, '..', 'unsynced', basename(f.native)), { row: { run_id: basename(f.native), status: 'cancelled', cancellation: { run: f.native, note: { by: 'person:owner' } } } }); },
  'unknown native parent': f => rmSync(join(f.native, 'last.json')),
  'unreadable native original input': f => rmSync(join(f.native, 'input.json')),
  'different task generation': f => json(join(f.native, 'told_waiting.json'), { answer: { task: 'record:calendar-task:replacement', fact_id: f.event, for: 'anyone' } }),
};
for (const [name, change] of Object.entries(refusals)) test(`${name} starts no AI and consumes no task attempt`, async t => {
  const f = await fixture(t); await change(f);
  const pass = await f.pass(); await Promise.all(pass.runs);
  assert.equal(f.launched.length, 0);
  assert.equal(startedRecords(f.settings.state_folder).all().size, 0);
  assert.equal(f.moves.filter(x => x.tool === f.settings.tasks.take_tool).length, 0);
});

test('a native question gives its worker the retained original input and prior-answer sources', async t => {
  const f = await fixture(t);
  const pass = await f.pass(); await Promise.all(pass.runs);
  const prompt = f.launchArguments.flat().find(value => typeof value === 'string' && value.includes('native_parent'));
  assert.ok(prompt, 'the native original request is never replaced with input none');
  assert.ok(prompt.includes(join(f.native, 'input.json')));
  assert.ok(prompt.includes(join(f.native, 'answers.jsonl')));
  assert.ok(prompt.includes(join(f.native, 'answers.json')));
  assert.match(prompt, /Preserve accepted earlier work and do not repeat its effects/);
  assert.equal((await f.task()).status, 'Done');
});

test('an unavailable engine owner leaves the exact task and attempt budget unchanged', async t => {
  const f = await fixture(t, 'workflow-step-answered'); f.unavailable();
  const before = await f.task();
  await f.pass();
  assert.deepEqual(await f.task(), before);
  assert.equal(startedRecords(f.settings.state_folder).all().size, 0);
  assert.equal(f.launched.length, 0);
});

test('an unavailable native owner leaves the exact question unclaimed and spends no executor attempt', async t => {
  const f = await fixture(t); f.unavailable();
  const before = await f.task();
  const pass = await f.pass(); await Promise.all(pass.runs);
  assert.deepEqual(await f.task(), before);
  assert.equal(startedRecords(f.settings.state_folder).all().size, 0);
  assert.equal(f.launched.length, 0);
  assert.equal(f.nativeReturns.length, 0);
  assert.equal(f.moves.filter(row => row.tool === f.settings.tasks.take_tool).length, 0);
});

test('a new engine definition pin cannot answer an older retained task with otherwise identical asks', async t => {
  const f = await fixture(t, 'workflow-step-answered');
  const parent = f.parent(); parent.waiting[0].told_as.event_id = `${f.run}:answer:new-definition-pin`; f.setParent(parent);
  await f.pass();
  assert.equal(f.launched.length, 0);
  assert.equal(startedRecords(f.settings.state_folder).all().size, 0);
});

test('cancellation after preflight but before take starts no executor', async t => {
  const f = await fixture(t);
  f.afterAdmission(() => json(join(f.native, 'cancelled.json'), { by: 'person:owner' }));
  await f.pass();
  assert.equal(f.launched.length, 0);
  assert.equal((await f.task()).status, 'To do');
  assert.equal(startedRecords(f.settings.state_folder).one(f.id).executor_starts, 0);
});

test('a new assignee after admission defeats the same task conditional take', async t => {
  const f = await fixture(t);
  f.beforeGuard(() => f.update({ assignees: ['person:new-owner'] }));
  await f.pass();
  assert.equal(f.launched.length, 0);
  assert.deepEqual((await f.task()).assignees, ['person:new-owner']);
});

test('a later same-worker claim is never admitted under the old exact timestamp', async t => {
  const f = await fixture(t);
  await f.update({ status: 'In progress', taken_by: ME, taken_at: '2026-12-04T12:05:00.000Z' });
  const read = await f.call()('/handoffs/admit-workflow', { handoff_id: f.id, agent_id: ME, taken_at: NOW });
  assert.equal(read.admitted, false);
  assert.match(read.reason, /exact claim/);
});

test('headroom, explicit filter closure and max1 remain earlier gates than any current-parent read', async t => {
  const f = await fixture(t, 'workflow-step-answered'); f.unavailable();
  const pass = await f.pass({ measure: () => ({ load_per_core: 2, free_memory_bytes: 0 }) });
  assert.equal(pass.started.length, 0);
  assert.equal(f.logs.some(row => row.did === 'workflow admission waits before claim'), false);
  f.settings.tasks.take_unassigned_when = [];
  await f.pass();
  assert.equal(f.logs.some(row => row.did === 'workflow admission waits before claim'), false);
  assert.equal(f.settings.max_concurrent, 1);
});

test('a retained native question is bounded and cannot use an unsupported old envelope', async t => {
  const f = await fixture(t); const task = { id: f.id, ...await f.task() };
  delete task.told_as.event_id;
  assert.equal((await currentWorkflowQuestion(task, f.settings, () => { throw new Error('must not read'); })).admitted, false);
  f.settings.tasks.execution_context.max_parent_bytes = 4;
  assert.equal((await currentWorkflowQuestion({ id: f.id, ...await f.task() }, f.settings, () => {})).unavailable, true);
});

test('the current append-only answer store prevents replay after the legacy file was migrated away', async t => {
  const f = await fixture(t);
  rmSync(join(f.native, 'answers.json'));
  writeFileSync(join(f.native, 'answers.jsonl'), JSON.stringify({ step: 'answer', answer: { word: 'ready' } }) + '\n');
  await f.pass();
  assert.equal(f.launched.length, 0);
  assert.equal(startedRecords(f.settings.state_folder).all().size, 0);
});

test('the native answer log removal wins over an older legacy copy without losing earlier effects', async t => {
  const f = await fixture(t);
  json(join(f.native, 'answers.json'), { answer: { word: 'old' } });
  const lines = [{ step: 'earlier', answer: { kept: true } }, { step: 'answer', answer: 'refused' }, { step: 'answer', removed: true }].map(JSON.stringify).join('\n') + '\n';
  writeFileSync(join(f.native, 'answers.jsonl'), lines);
  const pass = await f.pass(); await Promise.all(pass.runs);
  assert.equal(f.launched.length, 1);
  assert.equal(readFileSync(join(f.native, 'answers.jsonl'), 'utf8'), lines);
});

test('an interrupted native append preserves earlier accepted answers and allows only a still-unanswered question', async t => {
  const f = await fixture(t);
  const file = join(f.native, 'answers.jsonl');
  const committed = JSON.stringify({ step: 'answer', answer: { word: 'ready' } }) + '\n';
  writeFileSync(file, committed + '{"step":"other","answer":');
  await f.pass();
  assert.equal(f.launched.length, 0);
  assert.equal(startedRecords(f.settings.state_folder).all().size, 0);
  const unfinished = JSON.stringify({ step: 'earlier', answer: { kept: true } }) + '\n' + '{"step":"answer","answer":';
  writeFileSync(file, unfinished);
  const pass = await f.pass(); await Promise.all(pass.runs);
  assert.equal(f.launched.length, 1, 'the owner has not committed an answer to this still-waiting step');
  assert.equal(readFileSync(file, 'utf8'), unfinished, 'the taker never rewrites the native answer journal');
});
