import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { publicRecipe, publicRecipes, defaultRecipeFor } from '../read-data/public-recipes.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'published-recipes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'recipes');
  mkdirSync(folder);
  return { folder, put(name, payloads) {
    writeFileSync(join(folder, name), JSON.stringify({ records: payloads.map(payload => ({ payload })) }));
  } };
}

test('one canonical recipe is read without opening unrelated catalog files', t => {
  const f = fixture(t);
  f.put('the-job.json', [{ id: 'workflow:the-job', job: 'the current work' }]);
  writeFileSync(join(f.folder, 'unrelated.json'), 'invalid unrelated JSON');
  assert.equal(publicRecipe('workflow:the-job', f.folder).job, 'the current work');
  f.put('the-job.json', [{ id: 'workflow:the-job', job: 'the changed work' }]);
  assert.equal(publicRecipe('workflow:the-job', f.folder).job, 'the changed work', 'no stale process cache');
});

test('a legacy bundled recipe remains readable without a separate index', t => {
  const f = fixture(t);
  const bundled = { id: 'workflow:the-other-job', job: 'bundled information' };
  f.put('the-job.json', [{ id: 'workflow:the-job' }, bundled]);
  assert.deepEqual(publicRecipe(bundled.id, pathToFileURL(f.folder + '/')), bundled);
  assert.deepEqual(publicRecipes(f.folder), [{ id: 'workflow:the-job' }, bundled]);
});

test('a malformed requested recipe fails instead of being hidden by another file', t => {
  const f = fixture(t);
  writeFileSync(join(f.folder, 'the-job.json'), 'invalid requested JSON');
  f.put('another.json', [{ id: 'workflow:the-job' }]);
  assert.throws(() => publicRecipe('workflow:the-job', f.folder), SyntaxError);
});

test('a missing recipe is refused and identifiers cannot read outside the catalog', t => {
  const f = fixture(t);
  writeFileSync(join(f.folder, '..', 'outside.json'), 'invalid outside JSON');
  assert.throws(() => publicRecipe('workflow:missing', f.folder), /No recipe/);
  assert.throws(() => publicRecipe('workflow:../outside', f.folder), /No recipe/);
});

test('all published records and defaults retain their file order in a supplied catalog', t => {
  const f = fixture(t);
  f.put('b.json', [{ id: 'workflow:b', default_for: 'setup' }]);
  f.put('a.json', [{ id: 'workflow:a', default_for: ['setup'] }]);
  assert.deepEqual(publicRecipes(f.folder).map(row => row.id), ['workflow:a', 'workflow:b']);
  assert.equal(defaultRecipeFor('setup', f.folder), 'workflow:a');
  assert.equal(defaultRecipeFor('absent', f.folder), null);
});
