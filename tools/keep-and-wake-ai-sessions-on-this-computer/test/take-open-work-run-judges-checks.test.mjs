// test/take-open-work-run-judges-checks.test.mjs
// A workflow step whose ask carries checks is judged by its own run, not by this taker: the run that told the step
// (told_as.source one of tasks.checks_judged_by_their_run.sources) takes the finished task's answer on its next walk and
// its compiled #checks steps judge it, taking a refused answer out again (trillion-x tools/workflow-host take_task_answers
// and untake_task_answers). So such a step is taken, its AI is given the checks' words, and its finish is not refused for
// carrying checks. A step from any other source still is. Open work is taken in the order tasks.workflow_order.first
// names, after the person's own words, and a step of a workflow listed in tasks.workflow_order.only_its_own_chat is never
// taken by this computer for another chat.
// Dec 14 2026: every content run step carries checks, so take-given-tasks left all of them ("the task names checks, which
// this computer does not evaluate", 149 tasks up to Dec 7), and 91 content runs sat paused with no chat open; 2,244 of the
// 3,898 open step tasks were chats' own do-a-job-no-workflow-fits-yet jobs, ranked like any other work.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finishWithAnswer, plan, stepNoLongerWaited } from '../harness/take-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const OPEN = { most_load_per_core: Infinity, least_free_memory_bytes: 0 };
const MEASURED = { load_per_core: 0, free_memory_bytes: Infinity };
const NOW = '2026-12-14T17:00:00.000Z';
const ME = 'ai:take-open-work-mac';
const settings = { ...settingsFile, headroom: OPEN, use_ai: 'claude', working_folder: '/work', triage: undefined, work_mcp: undefined };
const base = { agents: [], settings, started: new Map(), headroom: MEASURED, chats: new Map(), agent_id: ME, computer: 'Mac', now: NOW };
const CONTENT = 'workflow:make-one-piece-of-content-from-audience-to-publish';
const OWN_JOB = 'workflow:do-a-job-no-workflow-fits-yet';
const CORRECTION = 'workflow:make-a-correction-hold-everywhere';
const CHECKS = ['Each beat has one decision', 'A clip names its kept run'];
const SUBMIT = { type: 'object', required: ['decisions'], properties: { decisions: { type: 'array' } } };

// A waiting step of a workflow run, as listOpenWork gives it: told back under `source`, of `workflow`.
const step = (id, { source = 'wf-step-answered', workflow = CONTENT, checks = CHECKS, at = '2026-12-14T10:00:00.000Z', ...extra } = {}) => ({
  handoff_id: `record:calendar-task:step-${id}`, task: true, state: 'open', status: 'open', to_agent: null, input: {}, handed_at: at,
  hold_until: null, assignees: [ME], priority: 'medium', sent_at: at, sent_by: workflow, for: 'anyone',
  asks: { do: `Do ${id}.`, submit: SUBMIT, checks }, workflow,
  told_as: { source, event_id: `wf-${id}:s`, payload: { run: `/runs/${id}`, workflow, step: 's' } }, ...extra });

test('the shipped settings name the run roads that judge a step\'s checks themselves, and a workflow order', () => {
  const roads = settingsFile.tasks.checks_judged_by_their_run.roads;
  assert.deepEqual(roads.map(road => road.source), ['wf-step-answered', 'workflow-step-answered']);
  // A wf run hears its step's answer through wf answer, which walks the run, judges the checks and closes the task; an
  // engine run hears it from the Done task (workflow:answer-a-finished-step-back), so its road names no command.
  assert.deepEqual(roads[0].answer_with.command, ['wf', 'answer', '{run}', '{step}', '-']);
  assert.equal(roads[0].answer_with.actor_env, 'WF_ACTOR');
  assert.equal(roads[1].answer_with, undefined);
  assert.equal(settingsFile.tasks.workflow_order.first[0], CONTENT);
  assert.ok(settingsFile.tasks.workflow_order.only_its_own_chat.includes(OWN_JOB));
});

test('a step with checks from a run that judges them is taken, and its AI is given the checks\' words', () => {
  const judged = step('judged');
  const engine = step('engine', { source: 'workflow-step-answered' });
  const elsewhere = step('elsewhere', { source: 'some-other-road' });
  const { ready, left } = plan({ ...base, open: [judged, engine, elsewhere] });
  assert.deepEqual(ready.map(item => item.handoff_id).sort(), [engine.handoff_id, judged.handoff_id].sort());
  assert.equal(left['the task names checks, which this computer does not evaluate'], 1, 'a step its run does not judge is still left');
  for (const one of ready) for (const check of CHECKS) assert.ok(one.prompt.includes(check), `the prompt gives "${check}"`);
});

// The finish of a step told back under `source`, its road's command replaced by `command` (a real program, run as the
// taker runs it).
const finishUnder = async (source, command) => {
  const state_folder = mkdtempSync(join(tmpdir(), 'run-judges-checks-'));
  const roads = settings.tasks.checks_judged_by_their_run.roads.map(road => (road.answer_with && command ? { ...road, answer_with: { ...road.answer_with, command } } : road));
  const configured = { ...settings, state_folder, tasks: { ...settings.tasks, checks_judged_by_their_run: { ...settings.tasks.checks_judged_by_their_run, roads } } };
  const sent = [];
  const call = async path => { sent.push(path); return {}; };
  const job = { handoff_id: `t-${source}`, agent_id: ME, taken_at: NOW };
  const run = join(state_folder, 'one-run');
  const read = { outcome: 'The step is answered.', asks: { do: 'Decide.', submit: SUBMIT, checks: CHECKS },
    told_as: { source, payload: { run, workflow: CONTENT, step: 'decide' } } };
  const refusal = await finishWithAnswer(call, configured, { job, read, answer: { decisions: ['keep the opening'] }, evidence: { ref: 'r', observation: 'o' } });
  return { refusal, sent, run };
};

test('a wf run\'s step is answered through wf answer as the claim holder, so the run judges its checks; the taker sends no finish of its own', async () => {
  // A stand-in for wf: keeps what it was given (its arguments, its actor, the answer on standard input) and accepts it.
  const keep = ['/bin/sh', '-c', 'printf "%s\\n%s\\n%s\\n" "$1" "$2" "$WF_ACTOR" > "$1.given"; cat > "$1.answer"', 'wf', '{run}', '{step}'];
  const { refusal, sent, run } = await finishUnder('wf-step-answered', keep);
  assert.equal(refusal, null);
  assert.deepEqual(sent, [], 'wf answer closes the step\'s task itself; the taker adds no answer, plan or finish');
  assert.deepEqual(readFileSync(`${run}.given`, 'utf8').split('\n').slice(0, 3), [run, 'decide', ME], 'the run, the step, and the taker as the actor holding the claim');
  assert.deepEqual(JSON.parse(readFileSync(`${run}.answer`, 'utf8')), { decisions: ['keep the opening'] });
});

test('an answer the wf run\'s checks refuse is not finished: the run\'s words are the refusal, and the task goes back', async () => {
  const refuse = ['/bin/sh', '-c', 'cat > /dev/null; echo "check each-beat-has-one-decision refused the answer" >&2; exit 2'];
  const { refusal, sent } = await finishUnder('wf-step-answered', refuse);
  assert.match(refusal, /each-beat-has-one-decision refused the answer/);
  assert.deepEqual(sent, []);
});

test('an engine run\'s step is finished Done for its run to hear; a step from any other road that names checks is still refused', async () => {
  const engine = await finishUnder('workflow-step-answered');
  assert.equal(engine.refusal, null);
  assert.deepEqual(engine.sent, ['/handoffs/answer', '/handoffs/plan', '/handoffs/finish']);
  const other = await finishUnder('some-other-road');
  assert.match(other.refusal, /does not evaluate/);
  assert.deepEqual(other.sent, []);
});

// Whether a step's run still waits on it, its road's waits_with command replaced by a stand-in that prints RUN_JSON.
const answering = (runJson, roads = settings.tasks.checks_judged_by_their_run.roads) => {
  const command = ['/bin/sh', '-c', 'printf "%s" "$1"', 'wf', JSON.stringify(runJson)];
  const stood = roads.map(road => (road.waits_with ? { ...road, waits_with: { ...road.waits_with, command } } : road));
  return { ...settings, tasks: { ...settings.tasks, checks_judged_by_their_run: { ...settings.tasks.checks_judged_by_their_run, roads: stood } } };
};
const waitedUnder = (runJson, step = 'decide') =>
  stepNoLongerWaited({ told_as: { source: 'wf-step-answered', payload: { run: '/runs/one', workflow: CONTENT, step } } }, answering(runJson));
// An engine run's step: its payload's run is the run object, and wf runs run_id=... --anyone --json answers a list of rows.
const engineStep = (step = 'say-each-rule') => ({ told_as: { source: 'workflow-step-answered', payload: { run: { run: '63ecf987', recipe: CORRECTION }, workflow: CORRECTION, step } } });

test('the wf road asks the run whether it still waits on the step, with wf runs', () => {
  assert.deepEqual(settingsFile.tasks.checks_judged_by_their_run.roads[0].waits_with.command, ['wf', 'runs', '{run}']);
});

test('a step its run still waits on is taken; one it no longer waits on, or a run that ended, is parked with the run\'s own words', async () => {
  assert.equal(await waitedUnder({ status: 'paused', waiting: [{ step: 'decide' }, { step: 'edit' }] }), null);
  // Dec 14 2026: run 1796177021 waited on edit while its task idea#again stayed open and cost three AI starts.
  const stale = await waitedUnder({ status: 'paused', waiting: [{ step: 'edit' }] }, 'idea#again');
  assert.match(stale, /no longer waits on step idea#again \(the run is paused and waits on edit\), so no AI was started/);
  assert.match(await waitedUnder({ status: 'completed', waiting: [] }), /the run is completed and waits on nothing/);
});

test('the engine road asks the run\'s row whether it still waits on the step, with wf runs run_id= --anyone --json', () => {
  const engine = settingsFile.tasks.checks_judged_by_their_run.roads.find(road => road.source === 'workflow-step-answered');
  assert.deepEqual(engine.waits_with.command, ['wf', 'runs', 'run_id={run}', '--anyone', '--json']);
});

test('an engine run that still waits on its step has it taken; a cancelled one parks it, read from the list wf runs answers', async () => {
  const waiting = [{ for: 'anyone', step: 'say-each-rule' }];
  assert.equal(await stepNoLongerWaited(engineStep(), answering([{ run_id: '63ecf987', status: 'paused', waiting }])), null);
  // Dec 16 2026: 83 open find-the-facts steps whose runs were cancelled were open to any taker.
  const cancelled = await stepNoLongerWaited(engineStep(), answering([{ run_id: '63ecf987', status: 'cancelled', waiting: [] }]));
  assert.match(cancelled, /Run 63ecf987 no longer waits on step say-each-rule \(the run is cancelled and waits on nothing\)/);
  const moved = await stepNoLongerWaited(engineStep(), answering([{ run_id: '63ecf987', status: 'paused', waiting: [{ for: 'anyone', step: 'find-every-place' }] }]));
  assert.match(moved, /waits on find-every-place/);
});

test('an answer the taker cannot read, or a road with no waits_with, never parks a step', async () => {
  assert.equal(await waitedUnder({ status: 'paused' }), null, 'no waiting list: the AI\'s own checks still hold');
  assert.equal(await stepNoLongerWaited(engineStep(), answering([])), null, 'no row for the run: the AI\'s own checks still hold');
  const roads = [{ source: 'workflow-step-answered' }];
  assert.equal(await stepNoLongerWaited(engineStep(), answering([{ status: 'cancelled', waiting: [] }], roads)), null);
});

test('open work is taken in the workflow order the settings name, after the person\'s own words', () => {
  const older = step('older-other', { workflow: 'workflow:some-recipe', at: '2026-12-01T00:00:00.000Z', priority: 'urgent' });
  const content = step('content', { at: '2026-12-14T09:00:00.000Z' });
  const own = step('own', { workflow: 'workflow:some-recipe', at: '2026-12-14T11:00:00.000Z', input: { arrived: { from_person: true } } });
  const { ready } = plan({ ...base, open: [older, content, own] });
  assert.deepEqual(ready.map(item => item.handoff_id), [own.handoff_id, content.handoff_id, older.handoff_id]);
});

test('a step of a workflow only its own chat takes is never taken here for another chat', () => {
  const chatsJob = step('chats-job', { workflow: OWN_JOB, assignees: ['ai:claude-code-0a95cb9afc5c-on-mac'] });
  const mine = step('mine', { workflow: OWN_JOB });
  const settingsActingForChats = { ...settings, tasks: { ...settings.tasks, acts_for: [{ id_ends_with: '-on-mac' }] } };
  const { ready, left } = plan({ ...base, settings: settingsActingForChats, open: [chatsJob, mine] });
  assert.deepEqual(ready.map(item => item.handoff_id), [mine.handoff_id], 'a step handed to this worker itself is still its own');
  assert.equal(left['only its own chat takes this workflow\'s steps'], 1);
});
