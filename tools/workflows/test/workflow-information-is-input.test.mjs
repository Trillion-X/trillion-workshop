import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { chooseTheWorkflowsThatFire } from '../read-data/choose-the-workflows-that-fire.mjs';
import { workflowRunFind } from '../read-data/workflow-run-find.mjs';
import { kitFor } from '../read-data/kit-for-a-run.mjs';
import { publicRecipes } from '../read-data/public-recipes.mjs';

const condition = { label: 'A drawing is requested', state: 'On', made_by: 'fixture', condition: {
  fields: [{ id: 'kinds', kind: 'tags', path: ['kinds'] }],
  tree: { kind: 'rule', field: 'kinds', operator: 'has_any_of', params: { values: ['drawing'] } },
} };
const published = [{ id: 'workflow:fixture-drawing', label: 'Draw a fixture diagram', job: 'Draw a diagram.', fires_when: [condition] }];

test('workflow selection and search work with no publication directory or catalog', async () => {
  assert.equal(existsSync(new URL('../recipes/', import.meta.url)), false);
  const empty = await chooseTheWorkflowsThatFire({ parts: [{ kinds: ['drawing'] }] });
  assert.equal(empty.workflows, 0);
  assert.deepEqual(empty.chosen, []);
  assert.deepEqual((await workflowRunFind({ words: 'fixture diagram' })).matches, []);
  const own = [{ id: 'fixture-drawing', value: { recipe: published[0].id, title: 'My diagram', fires_when: [condition], kept_in: 'my-own-store' } }];
  const answer = await chooseTheWorkflowsThatFire({ parts: [{ kinds: ['drawing'] }], own });
  assert.equal(answer.chosen.length, 1);
  assert.equal(answer.chosen[0].kept_in, 'my-own-store');
  assert.equal(answer.chosen[0].installed, false);
});

test('explicit publisher data can be used and the owner can override or disable it', async () => {
  const input = { parts: [{ kinds: ['drawing'] }], published };
  assert.equal((await chooseTheWorkflowsThatFire(input)).chosen[0].workflow, published[0].id);
  assert.deepEqual((await chooseTheWorkflowsThatFire({ ...input, installed: false })).chosen, []);
  const own = [{ id: 'fixture-drawing', value: { recipe: published[0].id, fires_when: [] } }];
  assert.deepEqual((await chooseTheWorkflowsThatFire({ ...input, own })).chosen, []);
  const found = await workflowRunFind({ words: 'fixture diagram', published });
  assert.equal(found.matches[0].workflow, published[0].id);
  const ownFound = await workflowRunFind({ words: 'fixture diagram', published, own: [{ id: published[0].id, value: { title: 'My fixture diagram' } }] });
  assert.equal(ownFound.matches[0].label, 'My fixture diagram');
  assert.equal(ownFound.matches[0].own, true);
});

test('a customer kit wins over a publisher kit for the same recipe', () => {
  const own = { instructions: ['Use my own steps.'] }, publisher = { instructions: ['Use the published steps.'] };
  const recipe = { id: published[0].id, kit: own };
  assert.deepEqual(kitFor(recipe, publisher), { from: 'own-row', kit: own });
  assert.deepEqual(kitFor({ id: recipe.id }, publisher), { from: 'published', kit: publisher });
  assert.throws(() => kitFor({ id: recipe.id }, []), /published kit must be an object/);
});

test('directory readers require an explicit location and executable cards mount no catalog', () => {
  assert.throws(() => publicRecipes(), /Give the recipe directory/);
  const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url)));
  assert.ok(card.records.every(row => row.payload.kind !== 'tool-row-source'));
  for (const id of ['tool:choose-the-workflows-that-fire', 'tool:workflow-run-find']) {
    const row = card.records.find(row => row.payload.id === id).payload;
    assert.ok(row.input_schema.properties.published);
    for (const mount of row.invoke.files.package_files) if (typeof mount === 'object') assert.ok(!(mount.paths ?? []).includes('recipes'));
  }
});

test('malformed publisher data is refused and is never treated as an empty successful catalog', async () => {
  await assert.rejects(chooseTheWorkflowsThatFire({ parts: [{ kinds: ['drawing'] }], published: {} }), /published must be a list/);
  await assert.rejects(workflowRunFind({ words: 'diagram', published: [{ label: 'No identity' }] }), /published must be a list/);
});
