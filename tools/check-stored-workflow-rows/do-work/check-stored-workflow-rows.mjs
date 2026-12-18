// tools/check-stored-workflow-rows/do-work/check-stored-workflow-rows.mjs
//
// Purpose
//   tool:check-stored-workflow-rows: read every stored workflow row on every computer named (read-stored-rows.mjs), and
//   judge each one with each named wf (check-with-the-engine.mjs; `wf check`): the wf a computer runs today, one built from
//   a trillion-rust commit that is about to be published, or both. It answers pass or fail for every row under every wf,
//   with the engine's own words for each refusal.
//
//   node do-work/check-stored-workflow-rows.mjs < input.json     (prints one JSON answer)
//
// Input (one JSON object on standard input)
//   (setting)     engine_operation_command in this computer's run-sql settings file (tools/run-sql-in-my-database
//                 read-data/sql-here.json `settings_file`, found in the OS account's own home, never $HOME): the command that
//                 runs one engine operation as a JSON list, its program and leading words up to the operation's name (such as
//                 [the person's command, run-an-engine-operation]). It holds the sign-in, so nothing here holds a key. Never an input: a
//                 program is never named in a tool's input (Dec 3 2026), so an input naming `command` is refused by name; never
//                 an environment variable either (Dec 4 2026: ENGINE_OPERATION_COMMAND reached no woken run).
//   computers     [{pin}]: each computer whose held connections are read, met by its pin.
//   judge_with    [{label, wf, repo?, commit | ref | place_folder?} | {label, unknown}]: each judge. `wf` is the engine that
//                 judges: an absolute path to a wf program (a computer's placed wf), or {repo, commit | ref, build_script?} of
//                 the engine's repository (a ref such as origin/main is read as the repository holds it now, never fetched),
//                 whose wf is built once per commit into keep_folder/wf/COMMIT/ with that commit's own build script
//                 (build_script, tools/workflow-host/build-wf.sh when none is named; see check-with-the-engine.mjs).
//                 The Workshop part (`repo` and the full `commit`, a `ref`, or `place_folder`, a computer's placed copy of the
//                 Workshop repository, whose HEAD is read when the check runs) names the cards answer_paths reads; it is
//                 needed only with answer_paths. {label, unknown: words} is a computer whose placed commit cannot be read: it is
//                 answered in judged_by as {label, placed_on: words}, judges nothing. Two labels naming one wf's bytes are judged once.
//   keep_folder   an absolute folder for the rows (by md5), the wf builds and the judgements (by wf and md5) kept between runs.
//   build_wait_seconds optional: wait at most this long for wf builds. A build not done by then is answered as
//                 {error, building: [{commit, since, log}]}: no row is judged, which is no answer, never a pass; the build
//                 keeps running in its own session and the next check uses it.
//   connections   optional: only these connection names are read.
//   recipes       optional: only these workflow rows (by recipe) are listed, fetched and judged. The database itself filters the
//                 listing pages and the fetch by md5, so the cost is that of the rows named, never of the table: the Elestio
//                 pursuits database holds 15,576 rows and 52 MB, and reading all of it cold took about 15 listing pages of 5 to 15 s
//                 each, one after another, then about 175 fetches (measured Dec 9 2026 9:24 AM CST), so a check of one row never
//                 answered inside its time limit. The kept roads are neither read nor written with it (a database with no named
//                 row would drop out of them), so roads_kept_hours is refused beside it. save_triggers saves only the named rows.
//   rows          optional: [{place, recipe, definition}] judged as given, with no read (a definition may be any JSON value,
//                 or text that is not JSON).
//   save_triggers optional: true also saves each stored row again as a new row, inside a savepoint every call rolls back, so
//                 each database's own save-time triggers say what they would refuse (check-save-triggers.mjs). A row they
//                 refuse fails under the label "the database save triggers", with the database's words. Needs computers.
//   answer_paths  optional: true also judges every read of a step's answer (a binding {from: "steps", key, path:
//                 "output...."}) against the output_schema of the card of the tool that step asks, read from each judge_with
//                 Workshop commit's own cards (every judge_with entry then names its Workshop commit) (check-answer-paths.mjs). A read the card does not hold fails under the label "the step
//                 answer paths" (with " at LABEL" when judge_with names more than one).
//   step_order    optional: true also judges that every step reading another step's answer (a binding {from: "steps", key})
//                 comes after it by edges (check-step-order.mjs). A read of a step nothing orders before the reader fails under the
//                 label "the step order". Needs no Workshop commit.
//   switch_inputs optional: true also reads, on each computer, the definitions switched-on wakes carry in their switch input
//                 (wake:list {inputs: true}), and judges them as rows of the place `switch:PIN`, named `TOOL WAKE`. Needs
//                 computers.
//   width         optional: how many `wf check` starts run at once (default 6).
//   only_failing  optional: answer `failing` and the count `passing`, not every row (a workflow step's answer stays small).
//   connect_seconds optional: a road that cannot answer a one-row probe within this long is not judged and named as such (default 10).
//   roads_kept_hours  optional: read only the road of each place that held rows at the last full listing (kept in
//                 keep_folder/roads.json), when that listing is younger than this many hours; a run without it lists every
//                 connection and keeps the roads. A database whose first workflow row is newer than that listing is read
//                 from the next full listing on.
//
// Answer
//   {judged_by: [{label, commit?, wf_blake3, wf: {path} | {commit}}], places: [{place, database, roads, rows, failing, no_rows?}],
//    (with save_triggers each place also has save_triggers: {road?, judged, refused, unjudged, not_judged?})
//    unread: [{pin, credential?, said}], rows: [{place, recipe, md5, pass, switched_off?, fails?: {label: [{workflow, said}]}}],
//    passing: how many rows pass under every label, failing: the rows that fail under any label, seconds}
//   A row that cannot be judged (`wf check` gave no judgement) stops the run with {error}: no answer reads a row as
//   passing that no wf judged.
//
// AI Assistant Directive: the documentation here is part of the design; keep it as detailed as the code.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { BuildPending, eachAtMost, judgeRow, keepFile, programPath, readyWf } from './check-with-the-engine.mjs';
import { definitionsOf, listPlaces, switchDefinitions } from './read-stored-rows.mjs';
import { PATHS_LABEL, answerShapes, pathRefusals } from './check-answer-paths.mjs';
import { ORDER_LABEL, orderRefusals } from './check-step-order.mjs';
import { SAVE_LABEL, refusalKey, saveRefusals } from './check-save-triggers.mjs';

const parsed = text => { try { return JSON.parse(text); } catch { return text; } };

/** The full commit a ref names in the repository as it is now (`origin/main` as last fetched): read, never fetched. */
const placeHead = folder => execFileSync('git', ['-C', folder, 'rev-parse', '--verify', 'HEAD^{commit}'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const commitOf = ({ repo, ref, place_folder: placeFolder }) => {
  if (placeFolder) return placeHead(placeFolder);
  if (typeof ref !== 'string' || !ref) throw new Error('a Workshop commit is named by its commit, a ref or a place_folder');
  return execFileSync('git', ['-C', repo, 'rev-parse', '--verify', `${ref}^{commit}`], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
};
const ROADS = 'roads.json';

/** After a full listing: the first road of each place that held rows, and each road that could not be read (named with its
 *  reason), with the time, so a later run may read only those. Kept only when every computer's connections were listed: a
 *  computer whose list failed is listed again by the next check. */
function keepRoads({ keep, places, unread }) {
  if (unread.some(entry => entry.credential === undefined)) return;
  mkdirSync(keep, { recursive: true });
  const roads = places.filter(place => place.rows).map(place => place.roads[0]);
  const unreached = unread.map(({ pin, credential, said }) => ({ pin, credential, said }));
  keepFile(join(keep, ROADS), JSON.stringify({ at_ms: Date.now(), roads, unreached }));
}

/** The kept roads when `hours` is given and a full listing of these computers is younger than that; else null (read all). */
function keptRoads({ keep, hours, computers }) {
  if (!hours) return null;
  const path = join(keep, ROADS);
  if (!existsSync(path)) return null;
  const kept = JSON.parse(readFileSync(path, 'utf8'));
  const pins = new Set(computers.map(computer => computer.pin));
  if (Date.now() - kept.at_ms > hours * 3600 * 1000 || !kept.roads.every(road => pins.has(road.pin))) return null;
  return { roads: kept.roads, unreached: kept.unreached ?? [] };
}

/** The whole check, as the tool answers it. */
/** The run-sql tool's computer settings file, in `home` (the OS account's own home by default). */
const RUN_SQL_SETTINGS = '.config/run-sql-in-my-database/settings.json';

/** This computer's command that runs one engine operation: engine_operation_command in its run-sql settings, a JSON list. */
export function operationCommand(home = userInfo().homedir) {
  const file = join(home, RUN_SQL_SETTINGS);
  let words;
  try { words = JSON.parse(readFileSync(file, 'utf8')).engine_operation_command; } catch { words = null; }
  if (!Array.isArray(words) || !words.length || !words.every(word => typeof word === 'string' && word)) {
    throw new Error(`this computer's run-sql settings (${file}) name no engine_operation_command: a JSON list, the program and its leading words up to the operation's name`);
  }
  return words;
}

export async function checkStoredRows(input, home = undefined) {
  if (input && typeof input === 'object' && 'command' in input) {
    throw new Error('command is not an input: a program is never named in a tool\'s input; this computer names its op command in its run-sql settings (engine_operation_command)');
  }
  const began = Date.now();
  const keep = input.keep_folder;
  if (typeof keep !== 'string' || !keep.startsWith('/')) throw new Error('keep_folder is an absolute folder');
  if (!Array.isArray(input.judge_with) || input.judge_with.length === 0) throw new Error('judge_with names at least one judge: [{label, wf}]');

  const engines = new Map();
  // A caller with a deadline waits for wf builds only until began + build_wait_seconds; a build still running then is
  // answered as `building` (no answer about any row) and keeps running for the next check. Every build is started first.
  const until = typeof input.build_wait_seconds === 'number' ? began + input.build_wait_seconds * 1000 : Infinity;
  const pending = [];
  const judgedBy = input.judge_with.map(({ label, wf, repo, commit: named, ref, place_folder: placeFolder, unknown }) => {
    if (unknown) return { label, placed_on: `unknown (${unknown})` };
    const atWorkshop = named !== undefined || ref !== undefined || placeFolder !== undefined;
    if (!atWorkshop && input.answer_paths) throw new Error(`answer_paths reads the cards at a Workshop commit, and ${label} names none`);
    const commit = atWorkshop ? named ?? commitOf({ repo, ref, place_folder: placeFolder }) : undefined;
    let ready;
    try { ready = readyWf({ wf, keep, until: pending.length ? 0 : until }); } catch (error) {
      if (!(error instanceof BuildPending)) throw error;
      pending.push(...error.building);
      return null;
    }
    if (!engines.has(ready.identity)) engines.set(ready.identity, { ...ready, labels: [] });
    engines.get(ready.identity).labels.push(label);
    return { label, ...(commit ? { commit } : {}), wf_blake3: ready.identity, wf: ready.from, repo };
  });
  if (pending.length) throw new BuildPending(pending);

  let places = [];
  let unread = [];
  let saved = null;
  const rows = [];
  if (Array.isArray(input.rows)) {
    if (input.save_triggers) throw new Error('save_triggers saves the rows a database holds; it takes no rows');
    if (input.switch_inputs) throw new Error('switch_inputs reads the wakes of computers; it takes no rows');
    for (const row of input.rows) rows.push({ place: row.place ?? 'given', recipe: row.recipe, md5: null, definition: row.definition });
  } else {
    const given = operationCommand(home);
    const command = [programPath(given[0]), ...given.slice(1)];
    if (!Array.isArray(input.computers) || !input.computers.length) throw new Error('computers names at least one {pin}');
    const readWidth = Number.isInteger(input.width) && input.width > 0 ? input.width : 6;
    const recipes = input.recipes ?? null;
    if (recipes !== null && (!Array.isArray(recipes) || !recipes.length || !recipes.every(recipe => typeof recipe === 'string' && recipe))) {
      throw new Error('recipes names at least one workflow row, each a recipe such as "workflow:the-row"');
    }
    if (recipes && input.roads_kept_hours) throw new Error('recipes reads named rows only, so it cannot read or keep the roads of a full listing (roads_kept_hours)');
    // A full listing (no kept roads) reads every connection, and saves its roads for the next check within roads_kept_hours. A
    // check that reads the kept roads names the roads that could not be read at the full listing, so none is silently passed.
    const kept = keptRoads({ keep, hours: input.roads_kept_hours, computers: input.computers });
    ({ places, unread } = await listPlaces({ command, computers: input.computers, only: input.connections ?? null,
      roads: kept?.roads ?? null, recipes, width: readWidth, connectSeconds: input.connect_seconds ?? undefined }));
    if (kept) unread.push(...kept.unreached);
    else if (!recipes) keepRoads({ keep, places, unread });
    if (input.save_triggers) saved = await saveRefusals({ command, places, width: readWidth });
    const read = await eachAtMost(places, readWidth, place => definitionsOf({ command, place, keep, recipes }));
    places.forEach((place, at) => {
      for (const row of read[at]) rows.push({ place: place.place, recipe: row.recipe, md5: row.md5, definition: parsed(row.text) });
    });
    if (input.switch_inputs) {
      const switched = await switchDefinitions({ command, computers: input.computers });
      rows.push(...switched.rows);
      unread.push(...switched.unread);
    }
  }

  // Each distinct (md5, wf) is judged once; a row kept in several places shares its judgement.
  const width = Number.isInteger(input.width) && input.width > 0 ? input.width : 6;
  const work = [];
  for (const engine of engines.values()) rows.forEach((row, index) => work.push({ engine, row, index }));
  const judged = await eachAtMost(work, width, ({ engine, row }) => judgeRow({ engine, keep, recipe: row.recipe, md5: row.md5, definition: row.definition }));

  const answers = rows.map(row => ({ place: row.place, recipe: row.recipe, md5: row.md5, pass: true }));
  work.forEach(({ engine, index }, at) => {
    const answer = answers[index];
    if (judged[at].switched_off) answer.switched_off = true;
    if (judged[at].pass) return;
    answer.pass = false;
    answer.fails ??= {};
    for (const label of engine.labels) answer.fails[label] = judged[at].refusals;
  });
  if (saved) {
    for (const answer of answers) {
      const said = saved.refusals.get(refusalKey(answer));
      if (said === undefined) continue;
      answer.pass = false;
      (answer.fails ??= {})[SAVE_LABEL] = [{ workflow: answer.recipe, said }];
    }
  }
  if (input.answer_paths) {
    const commits = new Map();
    // A computer whose placed commit is unknown, or a judge with no Workshop commit, has no cards to judge by; it is already named in judged_by.
    const judged = judgedBy.filter(entry => entry.commit);
    for (const { label, commit, repo } of judged) {
      if (!commits.has(commit)) commits.set(commit, { shapes: answerShapes({ repo, commit }), labels: [] });
      commits.get(commit).labels.push(judged.length > 1 ? `${PATHS_LABEL} at ${label}` : PATHS_LABEL);
    }
    for (const { shapes, labels } of commits.values()) {
      rows.forEach((row, index) => {
        const refusals = pathRefusals({ recipe: row.recipe, definition: row.definition, shapes });
        if (!refusals.length) return;
        const answer = answers[index];
        answer.pass = false;
        answer.fails ??= {};
        for (const label of labels) answer.fails[label] = refusals;
      });
    }
  }
  if (input.step_order) {
    rows.forEach((row, index) => {
      const refusals = orderRefusals({ recipe: row.recipe, definition: row.definition });
      if (!refusals.length) return;
      answers[index].pass = false;
      (answers[index].fails ??= {})[ORDER_LABEL] = refusals;
    });
  }
  const failing = answers.filter(answer => !answer.pass);
  return {
    judged_by: judgedBy.map(({ repo, ...judged }) => judged),
    places: places.map(place => ({ place: place.place, database: place.database, roads: place.roads, rows: place.rows?.length ?? 0,
      failing: failing.filter(answer => answer.place === place.place).length, ...(place.no_rows ? { no_rows: place.no_rows } : {}),
      ...(saved ? { save_triggers: saved.places.get(place.place) ?? { judged: 0, refused: 0, unjudged: [] } } : {}) })),
    unread,
    ...(input.switch_inputs ? { switch_inputs: rows.filter(row => String(row.place).startsWith('switch:')).length } : {}),
    ...(input.only_failing ? {} : { rows: answers }),
    passing: answers.length - failing.length,
    failing,
    seconds: Math.round((Date.now() - began) / 100) / 10,
  };
}

if (startedAsThisProgram()) {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: `the input is not JSON: ${error.message}` })}\n`);
    process.exit(1);
  }
  checkStoredRows(input).then(answer => process.stdout.write(`${JSON.stringify(answer)}\n`), error => {
    process.stdout.write(`${JSON.stringify({ error: error.message, ...(error.building ? { building: error.building } : {}) })}\n`);
    process.exit(1);
  });
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
