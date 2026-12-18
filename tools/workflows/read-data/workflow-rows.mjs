// tools/workflows/read-data/workflow-rows.mjs
//
// An optional SQL reader of workflow rows. This adapter reads the table and database its settings name; it does not
// define where workflows must live. The rows are read through the trillion command
// (tool:run-sql-in-my-database), from the person's own database (the runs_database of the computer's wf settings,
// the file `wf settings-file` names; a caller's setting may name one), in batches read-data/workflow-rows.json sizes.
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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileFromRow } from '../../render-a-workflow-file-from-its-row/read-data/render.mjs';
import SETTING from './workflow-rows.json' with { type: 'json' };

export { SETTING };

// The person's own database: the caller's setting.database, else the runs_database of this computer's wf settings.
export function databaseOf(setting = SETTING) {
  if (setting.database) return setting.database;
  // The file wf itself reads (`wf settings-file`: WF_CONFIG, else wf.json beside the wf program), never a guess of our own.
  let file;
  try { file = process.env.WF_CONFIG || execFileSync(SETTING.wf ?? 'wf', ['settings-file'], { encoding: 'utf8' }).trim(); } catch (error) {
    throw new NoRowsReachable(`no database named: wf settings-file did not answer (${error.message})`);
  }
  let named;
  try { named = JSON.parse(readFileSync(file, 'utf8')).runs_database; } catch (error) {
    throw new NoRowsReachable(`no database named: ${file} could not be read (${error.message})`);
  }
  if (typeof named !== 'string' || !named) throw new NoRowsReachable(`no database named: ${file} names no runs_database`);
  return named;
}

export class NoRowsReachable extends Error {
  constructor(why) { super(`no workflow rows reachable: ${why}`); this.name = 'NoRowsReachable'; }
}

// The names of the connections this computer's engine holds (secrets:names), read once per process. A held connection is
// reached by credential_name; tool:run-sql-in-my-database would take its name as a database and append "-connection".
let heldOnThisComputer = null;
export function heldConnectionNames({ run = execFileSync, command = SETTING.command } = {}) {
  if (heldOnThisComputer && run === execFileSync) return heldOnThisComputer;
  let text;
  try {
    text = run(command, ['run-an-engine-operation', 'secrets:names', '{}'], { encoding: 'utf8', maxBuffer: 1 << 26 });
  } catch (error) {
    if (error.code === 'ENOENT') throw new NoRowsReachable(`the ${command} command is not on this computer`);
    throw new NoRowsReachable(`${command} answered no held names: ${String(error.stderr || error.stdout || error.message).trim().slice(0, 300)}`);
  }
  let answer;
  try { answer = JSON.parse(text.slice(text.indexOf('{'))); } catch { throw new NoRowsReachable(`${command} answered no JSON for the held names: ${String(text).slice(0, 200)}`); }
  if (!Array.isArray(answer?.names)) throw new NoRowsReachable(`${command} answered no held names list: ${JSON.stringify(answer).slice(0, 300)}`);
  if (run === execFileSync) heldOnThisComputer = answer.names;
  return answer.names;
}

// Where one call goes: a setting's credential_name, or a name the engine holds as a connection (as credential_name), else the
// database the setting names.
export function targetOf(setting, names) {
  if (setting.credential_name) return { credential_name: setting.credential_name };
  if (names.includes(setting.database)) return { credential_name: setting.database };
  return { database: databaseOf(setting) };
}

// One statement through the engine command (setting.command); `run` is replaceable so the fixture test needs no database. `names` is the held
// connection names (a test may give them; a process reads them once through the engine).
export function sqlRows(sql, params, { run = execFileSync, setting = SETTING, names = null } = {}) {
  const target = targetOf(setting, names ?? heldConnectionNames({ run, command: setting.command }));
  const label = target.credential_name ?? target.database;
  const request = JSON.stringify({ ...target, sql, params });
  // A door that took the call but could not say its outcome names a request key; the same call is asked again under that
  // key (the door never runs it twice), up to the setting's tries.
  let text;
  let key = null;
  for (let attempt = 1; ; attempt += 1) {
    try {
      // The request goes in on standard input (`-`), never as an argument: a row's definition can be larger than the 1 MiB an argument list may hold (the content recipe is 1.9 MB, and a correction sends it twice).
      text = run(setting.command, ['run-a-tool', 'tool:run-sql-in-my-database', '-', ...(key ? ['--request-key', key] : [])], { encoding: 'utf8', maxBuffer: 1 << 28, input: request, stdio: ['pipe', 'pipe', 'pipe'] });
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
  if (!Array.isArray(answer?.result?.rows)) throw new NoRowsReachable(`${label} answered no rows: ${JSON.stringify(answer).slice(0, 300)}`);
  return answer.result.rows;
}

let held = null;

export function workflowRows({ run = execFileSync, setting = SETTING, cacheDir = join(homedir(), '.cache', 'trillion-workshop'), names = null } = {}) {
  if (held && run === execFileSync) return held;
  const sql = (q, p = []) => sqlRows(q, p, { run, setting, names });
  // One small read names every row and the md5 of its text; only a row whose md5 differs from the last read is read again.
  const marks = sql(`select recipe, md5(t::text) mark from ${setting.table} t order by recipe`);
  if (!marks.length) throw new NoRowsReachable(`${databaseOf(setting)}.${setting.table} holds no rows`);
  const cache = join(cacheDir, `${databaseOf(setting)}.${setting.table}.json`);
  const kept = existsSync(cache) ? JSON.parse(readFileSync(cache, 'utf8')) : { rows: {} };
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
    if (!entry) throw new NoRowsReachable(`${databaseOf(setting)}.${setting.table} did not answer row ${recipe}`);
    rows[recipe] = { mark: entry.mark ?? mark, row: entry.row };
  }
  if (stale.length) {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(`${cache}.part`, JSON.stringify({ rows }));
    renameSync(`${cache}.part`, cache);
  }
  const answer = marks.map(({ recipe }) => rows[recipe].row);
  if (run === execFileSync) held = answer;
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

export function recipesAndRows(files = [], rows = workflowRows()) {
  const byId = new Map(files.map(payload => [payload.id, payload]));
  for (const payload of rowRecipes(rows)) byId.set(payload.id, payload);
  return [...byId.values()];
}

// The definitions a test hands the workflow engine for one workflow: the row's definition, then the one-step definitions its
// `uses` names, read from the row (the original).
export function definitionsOf(recipeId, rows = workflowRows()) {
  const row = rows.find(candidate => candidate.recipe === recipeId);
  if (!row) throw new NoRowsReachable(`${databaseOf()}.${SETTING.table} holds no row ${recipeId}`);
  const { uses = [], ...definition } = typeof row.definition === 'string' ? JSON.parse(row.definition) : row.definition;
  return [definition, ...uses];
}

/**
 * A test's definitions of one workflow, or why it cannot have them here: `{ definitions, skip }`. The rows are the person's,
 * read through the engine (tool:run-sql-in-my-database on the database wf names); a computer that cannot reach them answers
 * `skip` with the reason, so a test of the row's content is skipped there by name and runs wherever the rows are reachable;
 * rows that were read but hold no such row fail as definitionsOf does.
 */
export function reachedDefinitions(recipeId, read = () => workflowRows()) {
  let rows;
  try {
    rows = read();
  } catch (error) {
    if (!(error instanceof NoRowsReachable)) throw error;
    return { definitions: [], skip: `needs the person's workflow_recipes row ${recipeId}, read through the engine: ${error.message}` };
  }
  // The rows were read: a row that is not among them is a failure, never a skip.
  return { definitions: definitionsOf(recipeId, rows), skip: false };
}
