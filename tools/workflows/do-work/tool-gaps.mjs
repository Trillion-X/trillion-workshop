// tools/workflows/do-work/tool-gaps.mjs
//
// Prints the tools the workflow recipes name that nothing offers: no Workshop tool row and no host tool (host-tools.json).
// The output is the list of tools to build or port next, and which recipes wait for each. It reads the recipe files and the
// workflow rows (read-data/public-recipes.mjs; each file is rendered from its workflow_recipes row) and writes nothing.
//
//   node tools/workflows/do-work/tool-gaps.mjs TOOLS_FOLDER RECIPES_FOLDER
//     -> { missing: { "tool:x": ["workflow:a", ...] }, by_recipe: { "workflow:a": ["tool:x"] } }
//
// TOOLS_FOLDER is the Workshop's tools folder (the one holding every tools/<name>/what-this-tool-does-and-how-to-run-it.json).

import { realpathSync } from 'node:fs';
import { recipeToolGaps } from '../read-data/recipe-problems.mjs';
import { workshopToolIds } from '../read-data/workshop-tool-ids.mjs';
import { publicRecipes } from '../read-data/public-recipes.mjs';
import { pathToFileURL } from 'node:url';

// The gaps of every recipe payload in `recipes`, against the tool rows under `tools`.
export function toolGaps(recipes, tools) {
  const known = workshopToolIds(tools);
  const byRecipe = {};
  const missing = {};
  for (const payload of recipes) {
    const gaps = recipeToolGaps(payload, { known });
    if (gaps.length) byRecipe[payload.id] = gaps;
    for (const id of gaps) (missing[id] ??= []).push(payload.id);
  }
  return { missing: Object.fromEntries(Object.entries(missing).sort()), by_recipe: byRecipe };
}

if (import.meta.url === (process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '')) {
  if (!process.argv[2] || !process.argv[3]) { console.error('Give the tools and publication folders: node tool-gaps.mjs TOOLS_FOLDER RECIPES_FOLDER'); process.exit(2); }
  console.log(JSON.stringify(toolGaps(publicRecipes(process.argv[3]), process.argv[2]), null, 2));
}
