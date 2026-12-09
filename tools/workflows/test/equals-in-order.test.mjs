// Tests for the equals-in-order check kind (recipe-check-kinds.json): the values at a path are exactly the listed values, in
// the same order and number. A prove step's outcomes (one word per change, in order) are judged this way; a `covers` rule
// whose one listed value is the whole expected list can never hold for a list of words, since no word is a list.
// Run on the Workshop runner; the outcomes are made up.
import assert from 'node:assert/strict';
import test from 'node:test';

import { checkProblems, checkSteps } from '../read-data/check-bindings.mjs';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';

const expected = ['kept', 'repeated', 'kept', 'refused'];
const rule = { kind: 'equals-in-order', says: 'Each change is kept, repeated or refused as the intent says', path: ['this', 'outcomes'], values: expected };
const answerRule = { kind: 'equals-in-order', says: 'The store gives the expected answer', path: ['this', 'answer'],
  values: [{ kept_count: 2, tasks: ['Book the offsite'] }] };

function run(rules, answer) {
  const judged = checkSteps('prove', rules);
  const steps = [{ id: 'prove', kind: 'ask', config: { name: 'anyone', input: { do: 'Prove it.' } } }, ...judged.steps,
    { id: 'after', kind: 'ask', config: { name: 'anyone', input: { do: 'Then this.' } } }];
  const id = 'workflow:sample-equals-in-order';
  return runWorkflow({ definitions: [{ id, name: id, kind: 'workflow', is_active: true, version: 1, steps, edges: [...judged.edges, judged.onwards('after')] }],
    workflow_id: id, input: {}, answers: { prove: answer }, partition: 'person' });
}

test('a rule naming path and values is valid; one without values is refused', () => {
  assert.deepEqual(checkProblems([rule], 'anyone', 'prove', [], undefined, null), []);
  assert.equal(checkProblems([{ ...rule, values: undefined }], 'anyone', 'prove', [], undefined, null).length, 1);
});

test('the same outcomes in the same order: the run goes on', async () => {
  const ran = await run([rule], { outcomes: [...expected], answer: {} });
  assert.deepEqual(ran.waiting.map(item => item.step_id), ['after']);
});

test('the same outcomes in another order fail', async () => {
  const ran = await run([rule], { outcomes: ['kept', 'kept', 'repeated', 'refused'], answer: {} });
  assert.equal(ran.status, 'failed');
  assert.match(String(ran.error_message), /Each change is kept, repeated or refused as the intent says/);
});

test('one outcome too many or too few fails', async () => {
  assert.equal((await run([rule], { outcomes: [...expected, 'kept'], answer: {} })).status, 'failed');
  assert.equal((await run([rule], { outcomes: expected.slice(0, 3), answer: {} })).status, 'failed');
});

test('an object answer equal to the one listed value goes on; a different one fails', async () => {
  const same = await run([answerRule], { outcomes: [], answer: { tasks: ['Book the offsite'], kept_count: 2 } });
  assert.deepEqual(same.waiting.map(item => item.step_id), ['after']);
  const other = await run([answerRule], { outcomes: [], answer: { tasks: ['book the offsite'], kept_count: 2 } });
  assert.equal(other.status, 'failed');
});

test('known bad: covers with the whole expected list as its one value never holds, even for the right outcomes', async () => {
  const covers = { ...rule, kind: 'covers', values: [expected] };
  const ran = await run([covers], { outcomes: [...expected], answer: {} });
  assert.equal(ran.status, 'failed');
});
