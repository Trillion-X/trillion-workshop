// Getting a computer from its description: the price is read, the person approves paying it each month, and only then is
// start-a-computer asked to rent and set up the machine. Made-up values only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { reachedDefinitions } from '../../workflows/read-data/workflow-rows.mjs';
import { workflowEngine } from '../read-data/run-a-workflow.mjs';
import { makeWorkflowDefinitionRunner } from '../../run-a-workflow-definition-on-the-workflow-engine-in-one-call/src/workflow-definition-runner.mjs';

// The row is the person's; where it cannot be read, each test is skipped with the reason (dec8-g10 lead's rule c).
const { definitions, skip } = reachedDefinitions('workflow:get-a-computer-from-its-description');
const input = { request_file: '/made-up/computers/example/start-request.json' };
const price = { provider: 'made-up-cloud', terms_url: 'https://example.com/terms', placement: { size: 'small' }, price: { monthly: '4.50', currency: 'EUR' } };
// The approval step carries a payment approval, so the engine first asks the person's approval settings whether this payment
// is already covered (step approve-the-price:approval-check, a tool:run-sql-in-my-database read); not covered, the person
// is asked. Every actor is asked as "anyone", whoever answers.
const notCovered = { rows: [{ covered: false }] };
const run = answers => makeWorkflowDefinitionRunner(workflowEngine).runWorkflowDefinition(
  { definitions, workflow_id: 'workflow:get-a-computer-from-its-description', input, answers });

test('the run first asks the price tool with the request the person keeps, and pauses there', { skip }, async () => {
  const result = await run({});
  assert.equal(result.status, 'paused');
  const [asked] = result.waiting;
  assert.equal(asked.asks, 'tool:read-a-computer-price');
  assert.deepEqual(asked.input, { request_file: input.request_file });
});

test('the person is shown the price and its terms before anything is rented', { skip }, async () => {
  const [check] = (await run({ 'read-the-price': price })).waiting;
  assert.deepEqual([check.step_id, check.asks], ['approve-the-price:approval-check', 'tool:run-sql-in-my-database']);
  const [asked] = (await run({ 'read-the-price': price, 'approve-the-price:approval-check': notCovered })).waiting;
  assert.equal(asked.asks, 'anyone');
  assert.deepEqual({ price: asked.input.price, terms: asked.input.terms, do: asked.input.do }, { price: price.price, terms: price.terms_url, do: 'Say yes to rent this machine and pay this price each month, or no to stop.' });
});

test('a yes asks start-a-computer with the same request', { skip }, async () => {
  const [asked] = (await run({ 'read-the-price': price, 'approve-the-price:approval-check': notCovered, 'approve-the-price': { yes: true } })).waiting;
  assert.equal(asked.asks, 'tool:start-a-computer');
  assert.deepEqual(asked.input, { request_file: input.request_file });
});

test('a no ends the run with nothing rented', { skip }, async () => {
  const result = await run({ 'read-the-price': price, 'approve-the-price:approval-check': notCovered, 'approve-the-price': { yes: false } });
  assert.notEqual(result.status, 'paused');
  assert.ok(!(result.waiting ?? []).some(asked => asked.asks === 'tool:start-a-computer'));
});
