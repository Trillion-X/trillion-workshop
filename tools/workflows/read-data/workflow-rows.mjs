// tools/workflows/read-data/workflow-rows.mjs
//
// The one reader of the workflow rows. A workflow is a row of the workflow_recipes table in the person's own database (the
// original); the Workshop ships no copy of the rows. The caller supplies its database and tool runner. The shared
// settings name the table and batch size, and the runner reads through tool:run-sql-in-my-database.
//
// workflowRows() -> [row]: every row, each with its own columns (recipe, title, definition, kit, ...).
// rowRecipes() -> [payload]: each row as the recipe payload its file would carry (render-a-workflow-file-from-its-row
//   fileFromRow), with unrendered: [{ id, why }] beside them for a row too incomplete to be a recipe.
// recipesAndRows(files) -> [payload]: the recipes of the shipped files (publicRecipes) and of the rows, one per id, the
//   row's where both hold one (the row is the original).
//
// Non-Negotiable Invariants:
// - A read that finds no door, no database or no rows fails by name ("no workflow rows reachable: <why>"); it never answers
//   an empty list, so a check over the rows can never pass on zero rows.
// - The rows of one process are read once. A later read names every row with the md5 of its text and reads again only a row
//   whose md5 differs from the one kept, so a kept row is never older than the row.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileFromRow } from '../../render-a-workflow-file-from-its-row/read-data/render.mjs';
import { publicRecipes } from './public-recipes.mjs';
import SETTING from './workflow-rows.json' with { type: 'json' };

export { SETTING };

export class NoRowsReachable extends Error {
  constructor(why) { super(`no workflow rows reachable: ${why}`); this.name = 'NoRowsReachable'; }
}

// One statement through the caller's tool runner; `run` is replaceable so the fixture test needs no database.
function liveSetting() {
  const { WORKFLOW_ROWS_DATABASE: database, WORKFLOW_ROWS_COMMAND: command } = process.env;
  if (!database || !command) {
    throw new NoRowsReachable('set WORKFLOW_ROWS_DATABASE and WORKFLOW_ROWS_COMMAND for the database the caller owns');
  }
  if (!/^[a-z][a-z0-9_]*$/.test(database)) {
    throw new NoRowsReachable('WORKFLOW_ROWS_DATABASE must name a Postgres database');
  }
  return { ...SETTING, database, command };
}

export function sqlRows(sql, params, { run = execFileSync, setting = liveSetting() } = {}) {
  const request = JSON.stringify({ database: setting.database, sql, params });
  // A door that took the call but could not say its outcome names a request key; the same call is asked again under that
  // key (the door never runs it twice), up to the setting's tries.
  let text;
  let key = null;
  for (let attempt = 1; ; attempt += 1) {
    try {
      text = run(setting.command, ['call', 'tool:run-sql-in-my-database', request, ...(key ? ['--request-key', key] : [])], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
      break;
    } catch (error) {
      if (error.code === 'ENOENT') throw new NoRowsReachable(`the ${setting.command} command is not on this computer`);
      const said = String(error.stderr || error.stdout || error.message).trim();
      key = said.match(/--request-key ([0-9a-f-]{36})/)?.[1] ?? key;
      if (!key || attempt >= setting.tries) throw new NoRowsReachable(`${setting.command} answered ${said.slice(0, 300)}`);
    }
  }
  let answer;
  try { answer = JSON.parse(text); } catch { throw new NoRowsReachable(`${setting.command} answered no JSON: ${String(text).slice(0, 200)}`); }
  if (!Array.isArray(answer?.result?.rows)) throw new NoRowsReachable(`${setting.database} answered no rows: ${JSON.stringify(answer).slice(0, 300)}`);
  return answer.result.rows;
}

const held = new Map();

function readCache(path) {
  let file;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return { rows: {} };
    throw error;
  }
  try {
    const info = fstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid())) {
      throw new NoRowsReachable(`the cache at ${path} is not a private file owned by this user`);
    }
    // The old writer could leave a readable cache even when every row was already fresh.
    if ((info.mode & 0o777) !== 0o600) fchmodSync(file, 0o600);
    return JSON.parse(readFileSync(file, 'utf8'));
  } finally {
    closeSync(file);
  }
}

export function workflowRows({ run = execFileSync, setting = liveSetting(), cacheDir = join(homedir(), '.cache', 'trillion-workshop') } = {}) {
  const source = JSON.stringify([setting.command, setting.database, setting.table, cacheDir]);
  if (run === execFileSync && held.has(source)) return held.get(source);
  const sql = (q, p = []) => sqlRows(q, p, { run, setting });
  // One small read names every row and the md5 of its text; only a row whose md5 differs from the last read is read again.
  const marks = sql(`select recipe, md5(t::text) mark from ${setting.table} t order by recipe`);
  if (!marks.length) throw new NoRowsReachable(`${setting.database}.${setting.table} holds no rows`);
  const cache = join(cacheDir, `${setting.database}.${setting.table}.json`);
  const kept = readCache(cache);
  const keptRows = kept.rows && !Array.isArray(kept.rows) ? kept.rows : {};
  const stale = marks.filter(({ recipe, mark }) => keptRows[recipe]?.mark !== mark).map(({ recipe }) => recipe);
  const fresh = {};
  for (let at = 0; at < stale.length; at += setting.batch) {
    for (const row of sql(`select *, md5(t::text) as "__mark" from ${setting.table} t where recipe = any($1)`, [stale.slice(at, at + setting.batch)])) {
      const { __mark, ...value } = row;
      fresh[row.recipe] = { mark: __mark, row: value };
    }
  }
  const rows = {};
  for (const { recipe, mark } of marks) {
    const entry = fresh[recipe] ?? keptRows[recipe];
    if (!entry) throw new NoRowsReachable(`${setting.database}.${setting.table} did not answer row ${recipe}`);
    rows[recipe] = { mark: entry.mark ?? mark, row: entry.row };
  }
  if (stale.length) {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    // Separate temporary files let two readers refresh safely at the same time.
    const next = `${cache}.${randomUUID()}.part`;
    try {
      writeFileSync(next, JSON.stringify({ rows }), { flag: 'wx', mode: 0o600 });
      renameSync(next, cache);
    } finally {
      if (existsSync(next)) unlinkSync(next);
    }
  }
  const answer = marks.map(({ recipe }) => rows[recipe].row);
  if (run === execFileSync) held.set(source, answer);
  return answer;
}

export function rowRecipes(rows = workflowRows()) {
  const recipes = [];
  const unrendered = [];
  for (const row of rows) {
    try { recipes.push(fileFromRow(row).records[0].payload); } catch (error) { unrendered.push({ id: row.recipe, why: error.message }); }
  }
  return Object.assign(recipes, { unrendered });
}

export function recipesAndRows(files = publicRecipes(), rows = workflowRows()) {
  const byId = new Map(files.map(payload => [payload.id, payload]));
  for (const payload of rowRecipes(rows)) byId.set(payload.id, payload);
  return [...byId.values()];
}
