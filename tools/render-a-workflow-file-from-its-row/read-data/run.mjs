#!/usr/bin/env node
// tools/render-a-workflow-file-from-its-row/read-data/run.mjs
//
// The renderer's entry, and the check of every workflow row. It reads one JSON object on stdin and prints one JSON line per row:
//   { rows: [workflow_recipes row, ...], parents: { "<carrier id>": definition }, allow_lost: { "<row id>": ["step x"] },
//     mode: "write" | "dry", kit_only: boolean, root: "<workshop checkout>" }
// A body's carrier is the row (in rows or parents) whose definition.uses holds it (render.mjs carriersOf), never a part of its id.
// mode "dry" writes nothing: given every workflow_recipes row, each line's problems are that row's faults, the check of all rows.
// With no root, the files a render replaces are read from this tool's own folder tree (the Workshop the tool runs from).
// A row is read from workflow_recipes by the caller (a SQL reader); this entry only plans and writes files. In write mode each
// ready recipe goes to tools/workflows/recipes/<slug>.json and its kit to tools/workflows/kits/<slug>.json. A row is written only
// when its plan has no problems; gate words and findings (an input binding no start gives) are reported, not refused.
// The origin files (what a render replaces) are read from origin/main in root.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { carriersOf, planRender } from './render.mjs';
import { CHECK_VOCABULARY, recipeProblems, sharedBlocks } from '../../workflows/read-data/recipe-problems.mjs';

const OWN_TREE = fileURLToPath(new URL('../../../', import.meta.url));

function originFile(root, path) {
  if (!root) {
    try { return readFileSync(join(OWN_TREE, path), 'utf8'); } catch { return null; }
  }
  try {
    return execFileSync('git', ['show', `origin/main:${path}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

const input = JSON.parse(readFileSync(0, 'utf8'));
const root = input.root;
const writing = input.mode === 'write';
// Files are written under out (an export), while origin is still read from root.
const out = input.out ?? root;
// The shared blocks come from every workflow row that lists stands_for (input.block_rows), so a hand step that writes one out again is refused.
const blocks = sharedBlocks(input.block_rows ?? []);
const carriers = carriersOf([...input.rows, ...Object.entries(input.parents ?? {}).map(([recipe, definition]) => ({ recipe, definition }))]);
for (const row of input.rows) {
  const slug = row.recipe.slice('workflow:'.length).replace(/:/g, '_');
  const recipeText = originFile(root, `tools/workflows/recipes/${slug}.json`);
  const kitText = originFile(root, `tools/workflows/kits/${slug}.json`);
  const plan = planRender(row, {
    origin: recipeText ? JSON.parse(recipeText) : null,
    originKit: kitText ? JSON.parse(kitText) : null,
    carrier: carriers.get(row.recipe) ?? null,
    allowLost: input.allow_lost?.[row.recipe] ?? [],
    gateWords: input.gate_words ?? [],
  });
  if (plan.recipe && !plan.note) plan.problems.push(...recipeProblems(JSON.parse(plan.recipe.text).records[0].payload, CHECK_VOCABULARY, { blocks }));
  const ready = plan.problems.length === 0 && !plan.note;
  const written = { recipe: false, kit: false };
  if (writing && ready && !input.kit_only && plan.recipe) {
    writeFileSync(join(out, 'tools/workflows/recipes', `${slug}.json`), plan.recipe.text);
    written.recipe = true;
  }
  if (writing && ready && plan.kit) {
    writeFileSync(join(out, 'tools/workflows/kits', `${slug}.json`), plan.kit.json);
    written.kit = true;
  }
  console.log(JSON.stringify({
    id: plan.id, slug: plan.slug, kept_at: plan.kept_at, problems: plan.problems, findings: plan.findings ?? [], gate_words: plan.gate_words,
    note: plan.note ?? null, see_also: plan.kit?.see_also ?? [], refused: plan.kit?.refused ?? [], dropped: plan.kit?.dropped ?? [],
    written,
  }));
}
