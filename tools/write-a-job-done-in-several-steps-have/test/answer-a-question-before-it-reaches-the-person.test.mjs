// Answering a question before it reaches the person, as the row of workflow_recipes holds it (the original; read through
// definitionsOf). The run first has the question classified (which approval_kind it needs, or none), then asks the person's approval settings whether it is already covered; a covered one
// ends there without reaching the person, and one that is not covered goes on to read the rulings that bear on it. The test
// holds the order of the steps and the edges that decide it, not the words of any step: another lane may reword the row.
// Made-up values only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { reachedDefinitions } from '../../workflows/read-data/workflow-rows.mjs';
import { workflowEngine } from '../read-data/run-a-workflow.mjs';
import { makeWorkflowDefinitionRunner } from '../../run-a-workflow-definition-on-the-workflow-engine-in-one-call/src/workflow-definition-runner.mjs';

const ID = 'workflow:answer-a-question-before-it-reaches-the-person';
// The row is the person's; where it cannot be read, each test is skipped with the reason (dec8-g10 lead's rule c).
const { definitions, skip } = reachedDefinitions(ID);
const input = { question: 'Remove the second copy of the meeting?', why_it_came_up: 'a made-up test', subject: 'made-up-person', purpose: 'made-up-purpose' };
const run = answers => makeWorkflowDefinitionRunner(workflowEngine).runWorkflowDefinition({ definitions, workflow_id: ID, input, answers });
// The run first has the question classified (which approval_kind it needs, or none), so the check reads a kind and never a caller's flag.
const classified = { 'classify-the-question': { question: input.question, kind: 'none', read: [{ where: 'made-up-row', quote: 'made up quote of a row' }] } };
const covered = { ...classified, 'covered-check': { rows: [{ verdict: 'covered', reaches_the_person: false, setting_id: 'made-up-setting', reason: 'made up', grant_id: null }] } };
const reaches = { ...classified, 'covered-check': { rows: [{ verdict: 'reaches', reaches_the_person: true, setting_id: null, reason: 'made up', grant_id: null }] } };

test('the row is a workflow with the steps the run is made of', { skip }, () => {
  const [definition] = definitions;
  assert.equal(definition.id, ID);
  const ids = new Set(definition.steps.map(step => step.id));
  for (const id of ['classify-the-question', 'covered-check', 'read-the-rulings', 'judge', 'ended-covered']) assert.ok(ids.has(id), `step ${id} is in the row`);
});

test('the run first has the question classified by whoever answers, and pauses there', { skip }, async () => {
  const result = await run({});
  assert.equal(result.status, 'paused');
  const [asked] = result.waiting;
  assert.equal(asked.step_id, 'classify-the-question');
});

test('once classified, the run asks the person’s approval settings, through the database tool, and pauses there', { skip }, async () => {
  const result = await run(classified);
  assert.equal(result.status, 'paused');
  const [asked] = result.waiting;
  assert.equal(asked.step_id, 'covered-check');
  assert.equal(asked.asks, 'tool:run-sql-in-my-database');
});

test('a question the approval settings cover ends there, saying it does not reach the person', { skip }, async () => {
  const result = await run(covered);
  assert.equal(result.status, 'completed');
  assert.equal(result.execution_context.steps['ended-covered'].output.reaches_the_person, false);
});

test('a question they do not cover goes on to read the rulings that bear on it', { skip }, async () => {
  const result = await run(reaches);
  assert.equal(result.status, 'paused');
  assert.equal(result.waiting[0].step_id, 'read-the-rulings');
});

test('the edges out of the check are one each way, so no answer leaves the run with nowhere to go', { skip }, () => {
  const [definition] = definitions;
  const out = definition.edges.filter(edge => edge.from === 'covered-check');
  // Each verdict the check can give has exactly one edge: covered ends it, reaches goes on, refused (the question names no one
  // it can reach) ends with no subject. The refused branch is the row owner's, in the row since Dec 2026.
  assert.deepEqual(out.map(edge => edge.to).sort(), ['ended-covered', 'ended-no-subject', 'read-the-rulings']);
  const verdicts = out.map(edge => edge.config?.transform?.[0]?.args?.value);
  assert.deepEqual([...verdicts].sort(), ['covered', 'reaches', 'refused']);
});
