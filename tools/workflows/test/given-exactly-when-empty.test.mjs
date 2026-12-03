// Tests for the given-exactly-when-empty check kind (recipe-check-kinds.json): a status is given exactly when the list it
// speaks for is empty. Run on the Workshop runner; the records and answers are made up.
import assert from 'node:assert/strict';
import test from 'node:test';

import { checkProblems, checkSteps } from '../read-data/check-bindings.mjs';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';

const rule = { kind: 'given-exactly-when-empty', says: 'status none_found is given exactly when no record was found',
  path: ['this', 'status'], of: ['input', 'records', '*'] };

function run(records, answer) {
  const judged = checkSteps('research', [rule]);
  const steps = [{ id: 'research', kind: 'ask', config: { name: 'anyone', input: { do: 'Research.' } } }, ...judged.steps,
    { id: 'after', kind: 'ask', config: { name: 'anyone', input: { do: 'Then this.' } } }];
  const id = 'workflow:sample-given-when-empty';
  return runWorkflow({ definitions: [{ id, name: id, kind: 'workflow', is_active: true, version: 1, steps, edges: [...judged.edges, judged.onwards('after')] }],
    workflow_id: id, input: { records }, answers: { research: answer }, partition: 'person' });
}

test('a rule naming path and of is valid; one without of is refused', () => {
  assert.deepEqual(checkProblems([rule], 'anyone', 'research', [], undefined, null), []);
  assert.equal(checkProblems([{ ...rule, of: undefined }], 'anyone', 'research', [], undefined, null).length, 1);
});

test('no records and a status: the run goes on', async () => {
  const ran = await run([], { read: [], status: 'none_found' });
  assert.deepEqual(ran.waiting.map(item => item.step_id), ['after']);
});

test('records and no status: the run goes on', async () => {
  const ran = await run(['r1', 'r2'], { read: ['r1', 'r2'] });
  assert.deepEqual(ran.waiting.map(item => item.step_id), ['after']);
});

test('no records and no status fails, and so does a status beside records', async () => {
  const silent = await run([], { read: [] });
  assert.equal(silent.status, 'failed');
  assert.match(String(silent.error_message), /status none_found is given exactly when no record was found/);
  const claimed = await run(['r1'], { read: ['r1'], status: 'none_found' });
  assert.equal(claimed.status, 'failed');
  assert.match(String(claimed.error_message), /a value is given at path while of holds values/);
});
