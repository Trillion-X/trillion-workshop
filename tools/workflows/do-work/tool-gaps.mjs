// tools/workflows/do-work/tool-gaps.mjs
//
// Prints the tools the workflow recipes name that nothing offers: no Workshop tool row and no host tool (host-tools.json).
// The output is the list of tools to build or port next, and which recipes wait for each. It reads the recipe files and the
// workflow rows in the caller's database (read-data/workflow-rows.mjs), preferring the row when both name the same recipe.
//
//   node tools/workflows/do-work/tool-gaps.mjs TOOLS_FOLDER
//     -> { missing: { "tool:x": ["workflow:a", ...] }, by_recipe: { "workflow:a": ["tool:x"] } }
//
// TOOLS_FOLDER is the Workshop's tools folder (the one holding every tools/<name>/what-this-tool-does-and-how-to-run-it.json).
// WORKFLOW_ROWS_DATABASE and WORKFLOW_ROWS_COMMAND tell the reader which database and runner the caller uses.

import { realpathSync } from 'node:fs';
import { recipeToolGaps } from '../read-data/recipe-problems.mjs';
import { workshopToolIds } from '../read-data/workshop-tool-ids.mjs';
import { recipesAndRows } from '../read-data/workflow-rows.mjs';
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
  if (!process.argv[2]) { console.error('Give the Workshop tools folder: node tool-gaps.mjs TOOLS_FOLDER'); process.exit(2); }
  console.log(JSON.stringify(toolGaps(recipesAndRows(), process.argv[2]), null, 2));
}
