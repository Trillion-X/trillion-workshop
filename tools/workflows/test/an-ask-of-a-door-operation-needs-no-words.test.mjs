// tools/workflows: an ask answered by an engine door operation (wake:arrive, secrets:names) is answered by a program, like a
// tool's, so the recipe check asks it for no words (do, submit); an ask of anyone still needs them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { recipeProblems } from '../read-data/recipe-problems.mjs';

const recipe = (step) => ({
  kind: 'workflow-recipe', id: 'workflow:sample-door-ask', label: 'Sample', job: 'Tell a fact', produces: 'a told fact',
  source: { from: 'test' }, input_schema: { type: 'object' },
  definition: { steps: [step, { id: 'done', kind: 'return', config: { value: 1 } }], edges: [{ from: step.id, to: 'done', kind: 'always' }] },
});
const words = (problems) => problems.filter((line) => line.includes('must say what is done'));

test('an ask of wake:arrive or secrets:names needs no do or submit', () => {
  for (const name of ['wake:arrive', 'secrets:names']) {
    assert.deepEqual(words(recipeProblems(recipe({ id: 'tell', kind: 'ask', config: { name, input: { kind: 'sample' } } }))), [], name);
  }
});

test('an ask of anyone with no words is still refused', () => {
  assert.equal(words(recipeProblems(recipe({ id: 'tell', kind: 'ask', config: { name: 'anyone', input: {} } }))).length, 1);
});

test('a supplied invocation can bind both its method and input, while a missing actor prompt still refuses', () => {
  const name = {$kind:'binding',select:{from:'input',path:'call.method'}};
  const input = {$kind:'binding',select:{from:'input',path:'call.input'}};
  assert.deepEqual(words(recipeProblems(recipe({id:'call',kind:'ask',config:{name,input}}))), []);
  assert.equal(words(recipeProblems(recipe({id:'call',kind:'ask',config:{name,input:{}}}))).length, 1);
});
