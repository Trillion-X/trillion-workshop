// The step-order judge on made-up definitions: a read from a step that is not before the reader is named, and the shapes the
// engine orders (a chain, a branch, a join, a loop back, a read of a step in uses) pass.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderRefusals } from '../do-work/check-step-order.mjs';

const read = (key, extra = {}) => ({ $kind: 'binding', select: { from: 'steps', key, path: 'output' }, ...extra });
const step = (id, value) => ({ id, kind: 'return', config: { value: value ?? 1 } });
const flow = (steps, edges, extra = {}) => ({ id: 'w', steps, edges: edges.map(([from, to]) => ({ from, to, kind: 'always' })), ...extra });

test('a read from a step that nothing orders before the reader is named, with both steps', () => {
  // the rotation run's shape: describe-library answers on a branch that review-questions does not wait for
  const definition = flow([step('start'), step('describe-library#answer'), step('review-questions', read('describe-library#answer'))],
    [['start', 'describe-library#answer'], ['start', 'review-questions']]);
  const refusals = orderRefusals({ recipe: 'workflow:r', definition });
  assert.equal(refusals.length, 1);
  assert.match(refusals[0].said, /step 'review-questions' reads steps\.describe-library#answer.*no chain of edges puts 'describe-library#answer' before it/);
  assert.equal(refusals[0].workflow, 'w');
});

test('a chain, a join through two branches, and a read two steps back all pass', () => {
  assert.deepEqual(orderRefusals({ recipe: 'r', definition: flow([step('a'), step('b', read('a')), step('c', read('a'))], [['a', 'b'], ['b', 'c']]) }), []);
  assert.deepEqual(orderRefusals({ recipe: 'r', definition: flow([step('s'), step('x'), step('y'), step('j', [read('x'), read('y')])], [['s', 'x'], ['s', 'y'], ['x', 'j'], ['y', 'j']]) }), []);
});

test('omit_if_missing reads, reads of a name that is no step here, a sub-step key and a read of itself are left alone or judged by their base step', () => {
  const definition = flow([step('a'), step('b', [read('c', { omit_if_missing: true }), read('nowhere'), read('b')])], [['a', 'b']]);
  assert.deepEqual(orderRefusals({ recipe: 'r', definition: { ...definition, steps: [...definition.steps, step('c')] } }), []);
  const sub = flow([step('a'), step('b', read('c/inner')), step('c')], [['a', 'b'], ['a', 'c']]);
  assert.equal(orderRefusals({ recipe: 'r', definition: sub }).length, 1);
});

test('a workflow in uses is judged on its own steps, named by its id', () => {
  const inner = flow([step('p'), step('q'), step('r', read('q'))], [['p', 'q'], ['p', 'r']], { id: 'workflow:inner' });
  const outer = flow([step('o')], [], { uses: [inner] });
  const refusals = orderRefusals({ recipe: 'workflow:outer', definition: outer });
  assert.deepEqual(refusals.map(item => item.workflow), ['workflow:inner']);
});

test('a definition that is not a workflow gives no refusal and no error', () => {
  for (const definition of [null, 'text', [], {}, { steps: 'x' }]) assert.deepEqual(orderRefusals({ recipe: 'r', definition }), []);
});
