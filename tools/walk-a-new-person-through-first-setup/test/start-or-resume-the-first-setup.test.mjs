// Tests for tool:start-or-resume-the-first-setup, written before the tool. The runs are made up; the owner tool names
// are the ones the old setup-runtime.mjs prepared, and a step whose owner tool is not in the Workshop is never called.
import assert from 'node:assert/strict';
import test from 'node:test';

import { startOrResumeTheFirstSetup } from '../do-work/start-or-resume-the-first-setup.mjs';
import { NoRowsReachable, workflowRows } from '../../workflows/read-data/workflow-rows.mjs';

const fresh = { workflow: { exists: false, state: 'not_started' } };
// The owner tools the caller found in the Workshop catalogue (tools:list). A step whose owner is not in this list is not called.
// tool:run-at-a-time is not in the account Workshop, so timed_work is unavailable here.
const OWNED = ['tool:run-workflow-definition'];
const account = 'acct-sample';
const ids = plan => plan.steps.map(step => step.id);
// The setup recipe's id, as the caller read it from the person's workflow rows (made up here).
const RECIPE = 'workflow:sample-setup';

test('a fresh account gets the ordered owner steps, each with its read-back, and nothing is written here', () => {
  const plan = startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED, setup_recipe: RECIPE, runtime: fresh, prerequisites: { setup_paused: false } });
  assert.equal(plan.schema, 'trillion.setup-start/v1');
  assert.equal(plan.action, 'start');
  assert.deepEqual(ids(plan), ['defaults', 'event_intake', 'workflow', 'timed_work']);
  const called = plan.steps.filter(step => step.status === 'call');
  assert.deepEqual(called.map(ids1 => ids1.id), ['workflow']);
  assert.ok(called.every(step => step.read_back && step.read_back.tool === 'tool:read-setup'), 'every called step names its read-back');
  assert.equal(plan.wrote, false);
  assert.deepEqual(called[0].call.input, { row: RECIPE }, 'the workflow call runs the recipe the caller handed in');
});

test('with no setup recipe handed in, the workflow step is not called and says what it needs', () => {
  const plan = startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED, runtime: fresh });
  const workflow = plan.steps.find(step => step.id === 'workflow');
  assert.equal(workflow.status, 'unavailable');
  assert.equal(workflow.call, undefined);
  assert.match(workflow.why, /setup_recipe/);
  assert.throws(() => startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED, runtime: fresh, setup_recipe: '' }), /setup_recipe/);
});

test('a step whose owner tool is not in the Workshop is marked unavailable and is never called', () => {
  const plan = startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED, setup_recipe: RECIPE, runtime: fresh });
  const eventIntake = plan.steps.find(step => step.id === 'event_intake');
  const timed = plan.steps.find(step => step.id === 'timed_work');
  assert.equal(eventIntake.status, 'unavailable');
  assert.equal(eventIntake.call, undefined);
  assert.equal(timed.status, 'unavailable');
  assert.equal(plan.steps.find(step => step.id === 'defaults').status, 'unavailable');
});

test('steps already read back are not asked again, and the next step is the first one still to do', () => {
  const plan = startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED, setup_recipe: RECIPE, runtime: fresh, done_steps: ['defaults'] });
  assert.equal(plan.steps[0].status, 'done');
  assert.equal(plan.next, 'workflow');
});

test('a stopped setup is not restarted unless the person asks for a restart', () => {
  const stopped = startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED, setup_recipe: RECIPE, runtime: fresh, prerequisites: { setup_paused: true } });
  assert.equal(stopped.action, 'stopped');
  assert.equal(stopped.steps.length, 0);
  const restarted = startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED, setup_recipe: RECIPE, runtime: fresh, prerequisites: { setup_paused: true }, restart: true });
  assert.equal(restarted.action, 'start');
});

test('a run that failed or got stuck resumes, with its step asked to resume', () => {
  const plan = startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED, setup_recipe: RECIPE, runtime: { workflow: { exists: true, state: 'stuck', run_id: 'run:1', answers: { discover: { requirements: [] } } } } });
  assert.equal(plan.action, 'resume');
  const workflow = plan.steps.find(step => step.id === 'workflow');
  assert.deepEqual(workflow.call.input.answers, { discover: { requirements: [] } }, 'the run goes on from the answers the caller kept');
});

test('a finished setup has nothing to start', () => {
  const plan = startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED, setup_recipe: RECIPE, runtime: { workflow: { exists: true, state: 'finished', run_id: 'run:1' } } });
  assert.equal(plan.action, 'finished');
  assert.equal(plan.steps.length, 0);
});

test('a request that is not one of its shapes is refused', () => {
  assert.throws(() => startOrResumeTheFirstSetup(['no']), /one JSON/);
  assert.throws(() => startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED }), /runtime/);
  assert.throws(() => startOrResumeTheFirstSetup({ account_id: account, available_tools: OWNED, setup_recipe: RECIPE, runtime: fresh, done_steps: ['nope'] }), /done_steps/);
});

// The workflow step's call is one tool:run-workflow-definition takes as it is: the setup recipe (the recipe whose default_for
// names the policy's purpose, a row of the person's workflow_recipes since fde083b0b) as row, and the policy's request key as the
// run's request key (on 2026-11-14 the call named no row and was refused). The recipe is read from the person's rows through
// the engine; a computer that cannot reach them skips this test by name.
let setupRows;
let setupSkip = false;
try {
  setupRows = workflowRows();
} catch (error) {
  if (!(error instanceof NoRowsReachable)) throw error;
  setupSkip = `needs the person's workflow_recipes rows, read through the engine: ${error.message}`;
}
test('the workflow call names the setup recipe and the policy key, and the engine runner runs it', { skip: setupSkip }, async () => {
  const { runWorkflow } = await import('../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs');
  const policy = JSON.parse((await import('node:fs')).readFileSync(new URL('../../set-up-my-account/read-data/setup-policy.json', import.meta.url), 'utf8')).workflow;
  const definitionOf = row => (typeof row.definition === 'string' ? JSON.parse(row.definition) : row.definition);
  const recipe = setupRows.find(row => [definitionOf(row).default_for].flat().includes(policy.default_for))?.recipe;
  assert.ok(recipe, `a workflow row's default_for names ${policy.default_for}`);
  const plan = startOrResumeTheFirstSetup({ account_id: 'acct-a', available_tools: OWNED, setup_recipe: recipe, runtime: fresh });
  const { call } = plan.steps.find(step => step.id === 'workflow');
  assert.deepEqual(call, { tool: 'tool:run-workflow-definition', input: { row: recipe }, request_key: policy.request_key });
  const run = await runWorkflow(call.input);
  assert.equal(run.status, 'paused', run.error_message);
  assert.equal(run.definition.id, recipe);
});
