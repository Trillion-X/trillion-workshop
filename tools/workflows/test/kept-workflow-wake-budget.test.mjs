// tools/workflows: the generic wake a-kept-workflow-is-due runs every kept workflow a due-time noticer tells, inside ONE budget (the
// engine hands the walk the wake's steps and stops it when fewer than the reserve remain). A kept workflow whose wake names a larger
// budget than this wake gives it is starved partway (workflow:check-every-computer-from-inside, hourly, 4 failures an hour: "its line has 3
// steps left"). So the generic wake must give at least what any shipped recipe's own wake names, and at least the 40 every recipe without
// a budget has had.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const FALLBACK_STEPS = 40;
const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
const wakeNamed = (node, id) => {
  if (Array.isArray(node)) return node.map(item => wakeNamed(item, id)).find(Boolean);
  if (node && typeof node === 'object') return node.id === id && node.budget ? node : Object.values(node).map(item => wakeNamed(item, id)).find(Boolean);
  return undefined;
};
const generic = wakeNamed(card, 'a-kept-workflow-is-due').budget.steps;
const recipeSteps = recipe => Math.max(0, ...(recipe.wakes ?? []).map(wake => wake.budget?.steps ?? 0));
const starved = (recipe, given = generic) => (recipe.wakes ?? []).some(wake => (wake.budget?.steps ?? FALLBACK_STEPS) > given);

test('the generic kept-workflow wake gives at least the fallback of 40 steps', () => {
  assert.ok(generic >= FALLBACK_STEPS);
});

test('a recipe whose wake names a budget the generic wake covers is not starved; one with no budget gets the fallback; one asking for more than is given is', () => {
  assert.equal(starved({ wakes: [{ id: 'hourly', budget: { steps: 100 } }] }), false);
  assert.equal(starved({ wakes: [{ id: 'hourly' }] }), false);
  assert.equal(starved({ wakes: [{ id: 'hourly', budget: { steps: 10 } }] }), false);
  assert.equal(starved({ wakes: [{ id: 'hourly', budget: { steps: generic + 1 } }] }), true);
});

test('no shipped recipe names a wake budget larger than the generic kept-workflow wake gives', () => {
  const folder = new URL('../recipes/', import.meta.url);
  for (const file of readdirSync(folder).filter(name => name.endsWith('.json'))) {
    for (const row of JSON.parse(readFileSync(new URL(file, folder), 'utf8')).records ?? []) {
      assert.ok(recipeSteps(row) <= generic, `${file}: ${row.recipe ?? row.id} names ${recipeSteps(row)} steps; the generic wake gives ${generic}`);
    }
  }
});
