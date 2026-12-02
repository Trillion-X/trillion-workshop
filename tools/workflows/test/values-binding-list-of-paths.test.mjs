// A values binding reads one path, or a list of paths read together (workflow-core context.rs: an array whose items are
// arrays). The recipe check reads each path's root, so a subset-of rule whose `of` is a list of paths compiles and
// passes, and a path from a root the engine never reads is still refused, by its own index.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSteps } from '../read-data/check-bindings.mjs';
import { recipeProblems } from '../read-data/recipe-problems.mjs';

const definition = steps => ({ id: 'workflow:test-values-list', name: 'test', kind: 'workflow', is_active: true, version: 1, steps, edges: [] });
const binding = values => ({ id: 'one', kind: 'return', config: { value: { $kind: 'binding', values, take: 'all' } } });
const problemsOf = steps => recipeProblems({ recipe: 'workflow:test-values-list', definition: definition(steps) })
  .filter(problem => String(problem).includes('values binding'));

test('a values binding over a list of paths from this and steps is not refused', () => {
  assert.deepEqual(problemsOf([binding([['this', 'slot_needs', '*', 'id'], ['steps', 'accepted-questions', 'questions', '*', 'id']])]), []);
});

test('a values binding over a list of paths names the one path from a root the engine never reads', () => {
  const problems = problemsOf([binding([['steps', 'a', 'b'], ['loop', 'last_output']])]);
  assert.equal(problems.length, 1);
  assert.match(String(problems[0]), /\.values\[1\] is a values binding from "loop"/);
});

test('one path from a root the engine never reads is still refused', () => {
  assert.equal(problemsOf([binding(['vars', 'x'])]).length, 1);
});

test('a subset-of rule whose of is a list of paths compiles to one values binding over both', () => {
  const rule = { kind: 'subset-of', says: 'Every point answers a need of this run', path: ['this', 'points', '*', 'need'],
    of: [['steps', 'accepted-questions', 'questions', '*', 'id'], ['this', 'slot_needs', '*', 'id']] };
  const text = JSON.stringify(checkSteps('filmed-points', [rule]).steps);
  assert.ok(text.includes(JSON.stringify([['steps', 'accepted-questions', 'questions', '*', 'id'], ['steps', 'filmed-points', 'slot_needs', '*', 'id']])));
});
