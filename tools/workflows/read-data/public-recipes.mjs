// tools/workflows/read-data/public-recipes.mjs
//
// Recipe files supplied by a publisher or an owner (each { records: [{ payload }] }), read from the explicit directory
// in name order: every recipe, one by its id, and the one that claims a purpose by its `default_for` (old trillion's
// defaultWorkflowFor: a screen that needs "the setup workflow" asks for the recipe whose default_for names setup, never
// a recipe id it knows). Nothing is written and no recipe or publication location is known to the code.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = folder => {
  if (!(folder instanceof URL) && (typeof folder !== 'string' || !folder)) throw new Error('Give the recipe directory supplied by its publisher or owner.');
  return folder;
};
const recipeFile = (folder, name) => folder instanceof URL ? new URL(name, folder) : join(folder, name);
const payloads = file => (JSON.parse(readFileSync(file, 'utf8')).records ?? []).map(record => record.payload).filter(Boolean);

/** Every published payload, file by file in name order. A distributor may supply its own recipe directory. */
export function publicRecipes(folder) {
  return readdirSync(directory(folder)).filter(file => file.endsWith('.json')).sort()
    .flatMap(name => payloads(recipeFile(folder, name)));
}

/** Read the named file directly; only legacy bundles need a catalog search. No cache hides edits to the information. */
export function publicRecipe(id, folder) {
  directory(folder);
  if (typeof id !== 'string' || !/^workflow:[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`No recipe ${id} is in this recipe directory.`);
  try {
    const found = payloads(recipeFile(folder, `${id.slice('workflow:'.length)}.json`)).find(payload => payload.id === id);
    if (found) return found;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const found = publicRecipes(folder).find(payload => payload.id === id);
  if (!found) throw new Error(`No recipe ${id} is in the person's workflows or the recipes folder.`);
  return found;
}

/** The id of the shipped recipe whose `default_for` names `purpose`, or null when none does. */
export function defaultRecipeFor(purpose, folder) {
  return publicRecipes(folder).find(payload => [payload.default_for].flat().includes(purpose))?.id ?? null;
}
