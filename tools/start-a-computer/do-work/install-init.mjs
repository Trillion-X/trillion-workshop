// tools/start-a-computer/do-work/install-init.mjs
//
// Keeps a program running on a computer by rendering one init row (read-data/init-rows.json) and loading it. The row names
// the init system's file, its text (a read-data/unit-templates file, or `text` given inline), and the steps that unload
// and load it; this file knows no init system and no operating system. A computer is described by `have` (the facts its
// own probe wrote: platform, arch ...), and a row is chosen by whether its `match` holds for it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fill } from './fill-fields.mjs';

const TEMPLATE = name => readFileSync(new URL(`../read-data/unit-templates/${name}`, import.meta.url), 'utf8');
export const INIT_ROWS = JSON.parse(readFileSync(new URL('../read-data/init-rows.json', import.meta.url), 'utf8')).rows;

/** A `match` holds when each key it names is the computer's value for it (a list names the values that count). */
export const holds = (match, have) => Object.entries(match ?? {}).every(([key, want]) => (Array.isArray(want) ? want : [want]).includes(have[key]));

/** The row for a computer: the first of `rows` whose match holds and whose scope is `scope`. */
export function selectInit(rows, have, scope) {
  const row = rows.find(candidate => candidate.scope === scope && holds(candidate.match, have));
  if (!row) throw new Error(`no init row keeps a program running for scope ${scope} on ${JSON.stringify(have)}`);
  return row;
}

const swap = (text, pairs) => (pairs ?? []).reduce((out, [from, to]) => out.split(from).join(to), text);
const mode = row => parseInt(row.mode ?? '0644', 8);

/** What installing would do: the file's path, text and mode, and the steps (argv lists) that unload and load it.
 * `values` is { label, command: [argv...], ...whatever the row's template and steps name }; the row's `requires` must all be there. */
export function renderInit(row, values) {
  for (const key of row.requires ?? []) if (values[key] === undefined) throw new Error(`init row ${row.id} needs ${key}`);
  if (!Array.isArray(values.command) || !values.command.length || values.command.some(item => typeof item !== 'string')) throw new Error(`init row ${row.id} needs command, the program's argv`);
  const escaped = Object.fromEntries(Object.entries(values).filter(([, value]) => typeof value !== 'object').map(([key, value]) => [key, swap(String(value), row.escape)]));
  const item = text => swap(swap(text, row.escape), row.argument?.escape);
  const wrap = text => (row.argument?.each ?? '{}').replace('{}', () => item(text));
  const [program, ...rest] = values.command;
  const field = { ...escaped, command: values.command.map(wrap).join(row.argument?.join ?? ' '), program: swap(program, row.escape), arguments: rest.map(wrap).join(row.argument?.join ?? ' ') };
  const text = fill(row.text ?? TEMPLATE(row.template), field, `init row ${row.id}`);
  const path = fill(row.file, values, `init row ${row.id}`);
  const steps = list => (list ?? []).map(argv => argv.map(part => fill(part, { ...values, file: path }, `init row ${row.id}`)));
  return { path, text, mode: mode(row), unload: steps(row.unload), gone: row.gone ? steps([row.gone])[0] : null, load: steps(row.load) };
}

const said = error => `${error.stderr ?? ''}${error.message ?? ''}`;

/** Writes the rendered file, unloads whatever the label already ran (a refusal the row's `absent` matches means nothing ran),
 * waits until the init system no longer knows it, and loads the new one. */
export function installInit(row, values, { run = execFileSync, pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), now = Date.now } = {}) {
  const plan = renderInit(row, values);
  mkdirSync(dirname(plan.path), { recursive: true });
  writeFileSync(plan.path, plan.text, { mode: plan.mode });
  const ran = unloadSteps(row, plan, { run, pause, now });
  for (const [command, ...args] of plan.load) run(command, args, { stdio: 'pipe' });
  return { init: row.id, definition: plan.path, replaced: ran };
}

function unloadSteps(row, plan, { run, pause, now }) {
  let ran = false;
  for (const [command, ...args] of plan.unload) {
    try { run(command, args, { stdio: 'pipe' }); ran = true; } catch (error) { if (!row.absent || !new RegExp(row.absent).test(said(error))) throw error; }
  }
  if (ran && plan.gone) {
    const until = now() + (row.gone_within_ms ?? 10000);
    for (let alive = true; alive && now() < until;) {
      try { run(plan.gone[0], plan.gone.slice(1), { stdio: 'pipe' }); pause(100); } catch { alive = false; }
    }
  }
  return ran;
}

/** Unloads the label and removes the file the row wrote. */
export function removeInit(row, values, { run = execFileSync, pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), now = Date.now } = {}) {
  const plan = renderInit(row, values);
  const ran = unloadSteps(row, plan, { run, pause, now });
  rmSync(plan.path, { force: true });
  return { init: row.id, definition: plan.path, removed: ran };
}

/** What the computer this runs on is, for choosing its init row: its platform and arch. */
export const thisComputer = () => ({ platform: process.platform, arch: process.arch });

/** Refuses a unit that is not { label, scope, files? } with each file { path, text, mode? }. */
function checkUnit(unit) {
  if (!/^[a-z][a-z0-9.-]+$/.test(unit?.label ?? '')) throw new Error('a unit\'s label is lowercase letters, digits, dots and hyphens');
  if (typeof unit.scope !== 'string') throw new Error(`unit ${unit.label} names no scope`);
  for (const file of unit.files ?? []) if (typeof file?.path !== 'string' || typeof file.text !== 'string') throw new Error(`unit ${unit.label}: each file is { path, text, mode? }`);
}

/** The values a unit's init row is filled from. A unit is what a computer's row names to keep running: `label`, `scope`,
 * `command` (the program's argv), `values` (whatever else the row's template and steps read, such as log_file) and `files`
 * ({ path, text, mode? }, written before it loads). home, uid and user are the account the installer runs as, unless the
 * unit's values name them. */
export function unitValues(unit) {
  checkUnit(unit);
  return { home: homedir(), uid: process.getuid?.() ?? 0, user: userInfo().username, ...(unit.values ?? {}), label: unit.label, command: unit.command };
}

/** A unit that names no `command` runs no program: it only keeps its `files` on the computer (a marker a program reads, such
 * as the `.metadata_never_index` file that keeps Spotlight out of a folder). Its files are written the same way and no init row is chosen. */
const runsNoProgram = unit => unit?.command === undefined;
const unitFiles = unit => (unit.files ?? []).map(file => ({ path: file.path, mode: file.mode ?? '0600', text: file.text }));

/** What installing a unit would do, with nothing written or run: the init row chosen for this computer, the file it writes
 * and its text, the steps that unload and load it, and the unit's own files. */
export function planUnit(unit, { have = thisComputer(), rows = INIT_ROWS } = {}) {
  if (runsNoProgram(unit)) { checkUnit(unit); return { init: null, files: unitFiles(unit) }; }
  const row = selectInit(rows, have, unit.scope);
  const { path, text, mode: fileMode, unload, gone, load } = renderInit(row, unitValues(unit));
  return { init: row.id, definition: path, text, mode: fileMode.toString(8), unload, gone, load, files: unitFiles(unit) };
}

const writeWhole = file => {
  mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
  const part = `${file.path}.${process.pid}.part`;
  writeFileSync(part, file.text, { mode: parseInt(file.mode ?? '0600', 8) });
  renameSync(part, file.path);
};

/** Writes the unit's files, then installs it through the init row chosen for this computer (installInit). */
export function installUnit(unit, { have = thisComputer(), rows = INIT_ROWS, ...steps } = {}) {
  if (runsNoProgram(unit)) { checkUnit(unit); for (const file of unit.files ?? []) writeWhole(file); return { init: null, files: unitFiles(unit).map(file => file.path) }; }
  const row = selectInit(rows, have, unit.scope);
  const values = unitValues(unit);
  for (const file of unit.files ?? []) writeWhole(file);
  return installInit(row, values, steps);
}

/** Unloads the unit and removes the init row's file and the unit's own files. */
export function removeUnit(unit, { have = thisComputer(), rows = INIT_ROWS, ...steps } = {}) {
  if (runsNoProgram(unit)) { checkUnit(unit); for (const file of unit.files ?? []) rmSync(file.path, { force: true }); return { init: null, files: unitFiles(unit).map(file => file.path) }; }
  const row = selectInit(rows, have, unit.scope);
  const done = removeInit(row, unitValues(unit), steps);
  for (const file of unit.files ?? []) rmSync(file.path, { force: true });
  return done;
}

const isEntryScript = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isEntryScript()) {
  const [operation] = process.argv.slice(2);
  const operations = { plan: planUnit, install: installUnit, remove: removeUnit };
  if (!operations[operation] || process.argv.length !== 3) {
    process.stderr.write('usage: install-init.mjs plan | install | remove, with the unit ({ label, scope, command, values?, files? }) on standard input\n');
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(operations[operation](JSON.parse(readFileSync(0, 'utf8'))), null, 2)}\n`);
}
