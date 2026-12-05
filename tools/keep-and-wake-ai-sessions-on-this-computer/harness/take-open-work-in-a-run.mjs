#!/usr/bin/env node
// harness/take-open-work-in-a-run.mjs
//
// Purpose
//   The taker (take-open-work.mjs) as a tool run this computer's engine keeps: tool:take-given-tasks-on-this-computer and
//   its kept-running wake keep-taking-given-tasks (what-this-tool-does-and-how-to-run-it.json). The engine starts it when the person switches the wake
//   on, starts it again when it crashes or the engine restarts, and stops it when the wake is switched off, so the tasks
//   given to this computer's taker are taken with no launchd job, login item, terminal or hand-started process.
//     node harness/take-open-work-in-a-run.mjs --home <kept folder> --program <granted AI program> --work <granted folder>
//   The three values are the run's own: its kept folder, and the program and work folder of its start-a-program grant
//   (the row fills them from the run's task). Standard input is the run's input; its `settings` are this computer's
//   take-open-work.computer.json values (computer_name, chosen_ai, tasks_store, account, ais, working_folder ...), where
//   the text {granted_program}, {granted_work} and {kept_home} stands for the three values above. Its `logins` ([{name}])
//   are the vault values the engine mounted for the run, element i on descriptor 5 + i (the row's key): the
//   logins the settings' `ai_auth` pools, one taken per AI run (ai-auth.mjs), each resting on its own when it reaches its limit.
//
// How it works
//   1. HOME becomes the kept folder, so what the taker keeps (its started records, rests, results and the AI's own
//      settings) lasts between starts, and its state folder (take-open-work.json `state_folder`) is inside the run's reach.
//   2. The settings, holes filled, are written where a computer made from its row keeps them
//      (<state folder>/take-open-work.computer.json, read by take-open-work.mjs readSettings and chosen-ai.mjs).
//   3. The helper's own handler (wake-handlers/take-open-work.mjs start) runs a full pass now, again every
//      full_pass_every_minutes, sooner when a run it started ends, and less often while nothing waits.
//   4. The process stays running between passes; the engine's session is what keeps it.
//   Before 2, each mounted login is read once from its descriptor into memory (vault-value.mjs keepRunValues), and the
//   settings read them through the vault `{ from: "run mounts" }`.
//
// Non-negotiable invariants
//   1. No key is written anywhere: the settings name sources, never values. The account is reached through the run's own
//      door (account-call.mjs `run door`), and the AI's logins are the values the engine mounts for the run, kept in memory
//      and handed to one AI run at a time in its environment.
//   2. Settings that choose no AI end the start at once with the words that say so (exit 1), never a taker that takes nothing.
//   3. Only the three named holes are filled; every other {name} in the settings is left for the taker's own fill.
//   4. A login the settings pool that the run was not handed ends the start with its name (exit 1): a pool never quietly
//      shrinks to the logins that happen to be there.
//   5. --keep-settings-only --home <home> takes { settings, expected_sha256 } and updates the existing settings only.
//      It does not fill run holes, change HOME, read a login, import a handler or start a worker. Every settings write
//      through this owner holds the same exclusive file lock; a conditional write compares the exact kept bytes under
//      that lock and again before its atomic rename. A busy lock is refused, never stolen from another writer. A crash
//      may leave the lock: review that writer before removing it. The computer row remains the desired-settings owner;
//      its normal owner must keep the same reviewed settings so a later installation does not restore an older copy.
//
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOLES = { granted_program: '--program', granted_work: '--work', kept_home: '--home' };
/** The descriptor the first mounted login is on (the row's key `logins[].name`, fd 5). */
export const FIRST_LOGIN_FD = 5;
const takerData = JSON.parse(readFileSync(new URL('./take-open-work.json', import.meta.url), 'utf8'));

/** The value of `--name <value>` in argv, or null. */
const flag = (argv, name) => {
  const at = argv.indexOf(name);
  return at >= 0 && typeof argv[at + 1] === 'string' && argv[at + 1] !== '' ? argv[at + 1] : null;
};

/** The settings with every {granted_program}, {granted_work} and {kept_home} replaced by its value, in every text at any
 * depth; nothing else changes. Pure. */
export function runSettings(settings, values) {
  const fill = value => {
    if (typeof value === 'string') return value.replace(/\{(granted_program|granted_work|kept_home)\}/g, (_, name) => values[name]);
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]));
    return value;
  };
  return fill(settings);
}

/** The three values from argv: { granted_program, granted_work, kept_home }. Throws naming a missing one. */
export function runValues(argv) {
  return Object.fromEntries(Object.entries(HOLES).map(([name, option]) => {
    const value = flag(argv, option);
    if (!value) throw new Error(`The run names no ${option}: the row fills it from the run's task.`);
    return [name, value];
  }));
}

const plainSettings = value => value && typeof value === 'object' && !Array.isArray(value);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const settingsRefusal = (code, message, exit = 2) => Object.assign(new Error(message), { code, exit });
const settingsText = settings => {
  if (!plainSettings(settings)) throw settingsRefusal('settings_shape', 'The settings must be one object.');
  return JSON.stringify(settings, null, 2);
};

/** Reads the kept file itself, never a symbolic link. An absent or malformed file cannot be conditionally replaced. */
function currentSettings(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) throw settingsRefusal('settings_not_regular', 'The kept settings are not a regular file.');
    const bytes = readFileSync(fd);
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); } catch { throw settingsRefusal('settings_unreadable', 'The kept settings are not valid JSON; review them before replacing them.'); }
    if (!plainSettings(value)) throw settingsRefusal('settings_shape', 'The kept settings must be one object.');
    return bytes;
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** Writes this computer's settings atomically. expected_sha256, when given, fences the exact existing file bytes.
 * All callers of this writer share its exclusive lock; unrelated direct filesystem writers must use this owner too. */
export function keepRunSettings(settings, home, { expected_sha256 } = {}) {
  const text = settingsText(settings);
  const conditional = expected_sha256 !== undefined;
  if (conditional && (typeof expected_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expected_sha256))) throw settingsRefusal('settings_digest', 'expected_sha256 must be the 64 lowercase hex digits of the existing settings file.');
  if (conditional && (typeof home !== 'string' || !isAbsolute(home))) throw settingsRefusal('settings_home', '--home must name the existing absolute home folder.');
  const folder = join(home, takerData.state_folder.replace(/^~\/?/, ''));
  const path = join(folder, 'take-open-work.computer.json');
  if (conditional) {
    // Refuse an ancestor link before a lock or temporary file could be written outside this explicit home.
    if (realpathSync(home) !== resolve(home) || realpathSync(folder) !== resolve(folder)) throw settingsRefusal('settings_path', 'The home and settings folder must be physical paths, without symbolic-link ancestors.');
    if (!lstatSync(path).isFile()) throw settingsRefusal('settings_not_regular', 'The kept settings are not a regular file.');
  } else mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = `${path}.write-lock`, part = `${path}.${process.pid}.${randomUUID()}.part`;
  let locked, partFd, madePart = false, published = false;
  try {
    try { locked = openSync(lock, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') throw settingsRefusal('settings_write_busy', 'Another settings writer holds the lock; read its result before trying again.', 3); throw error; }
    writeFileSync(locked, `${process.pid}\n`);
    const checkCurrent = () => {
      const bytes = currentSettings(path);
      if (digest(bytes) !== expected_sha256) throw settingsRefusal('settings_changed', 'The kept settings changed; read the current row and file before making another request.', 3);
      return bytes;
    };
    if (conditional && checkCurrent().equals(Buffer.from(text))) return path;
    partFd = openSync(part, 'wx', 0o600);
    madePart = true;
    writeFileSync(partFd, text);
    fsyncSync(partFd);
    closeSync(partFd); partFd = undefined;
    if (conditional) checkCurrent();
    renameSync(part, path);
    published = true;
    return path;
  } finally {
    let cleanupError;
    if (partFd !== undefined) { try { closeSync(partFd); } catch (error) { cleanupError = error; } }
    if (madePart) { try { unlinkSync(part); } catch (error) { if (error.code !== 'ENOENT') cleanupError ??= error; } }
    if (locked !== undefined) {
      try { closeSync(locked); } catch (error) { cleanupError ??= error; }
      try { unlinkSync(lock); } catch (error) { cleanupError ??= error; }
    }
    if (cleanupError) throw Object.assign(cleanupError, { settings_written: published });
  }
}

/** A settings-only request uses the same writer and answers only identities, never the settings or login values. */
export function keepSettingsOnly(input, home) {
  if (!plainSettings(input) || Object.keys(input).sort().join(',') !== 'expected_sha256,settings') throw settingsRefusal('settings_request', 'A settings-only request has exactly settings and expected_sha256; it takes no logins or run context.');
  if (typeof input.expected_sha256 !== 'string') throw settingsRefusal('settings_digest', 'A settings-only request requires the existing file\'s expected_sha256.');
  const sha256 = digest(settingsText(input.settings));
  const path = keepRunSettings(input.settings, home, { expected_sha256: input.expected_sha256 });
  let readback;
  try { readback = digest(currentSettings(path)); }
  catch (error) { throw Object.assign(error, { settings_written: true }); }
  if (readback !== sha256) throw Object.assign(settingsRefusal('settings_readback_changed', 'The file changed after this write; read the current row and file before continuing.', 3), { settings_written: true });
  return { kept: true, path, previous_sha256: input.expected_sha256, sha256, readback_sha256: readback, changed: sha256 !== input.expected_sha256, worker_started: false };
}

/** The logins the run was handed ({ name: value }): `logins` [{name}], element i read once from descriptor 5 + i. */
export function mountedLogins(logins, readDescriptor = fd => readFileSync(fd, 'utf8')) {
  if (logins === undefined || logins === null) return {};
  if (!Array.isArray(logins)) throw new Error('The run\'s logins are a list of {name}.');
  return Object.fromEntries(logins.map((row, index) => {
    if (typeof row?.name !== 'string' || !row.name) throw new Error(`Login ${index} of the run names no vault value.`);
    let value;
    try { value = readDescriptor(FIRST_LOGIN_FD + index).trim(); } catch { value = ''; }
    if (!value) throw new Error(`The run was not handed ${row.name} on descriptor ${FIRST_LOGIN_FD + index}.`);
    return [row.name, value];
  }));
}

/** The logins the settings' ai_auth rows pool that are not among `names` (the ones the run was handed). Pure. */
export function missingLogins(settings, names) {
  const pooled = Object.values(settings?.ai_auth ?? {}).flatMap(auth => [...(auth?.claude_token_names ?? []), ...(auth?.codex_logins ?? []), ...(typeof auth?.codex_login === 'string' ? [auth.codex_login] : [])]);
  return [...new Set(pooled)].filter(name => !names.includes(name));
}

async function main(argv) {
  if (argv.includes('--keep-settings-only')) {
    if (argv.length !== 3 || argv[0] !== '--keep-settings-only' || argv[1] !== '--home' || !argv[2]) throw settingsRefusal('settings_arguments', 'Use --keep-settings-only --home <existing absolute home>; this mode takes no worker arguments.');
    let input;
    try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { throw settingsRefusal('settings_request', 'The settings-only request must be valid JSON.'); }
    process.stdout.write(`${JSON.stringify(keepSettingsOnly(input, argv[2]))}\n`);
    return;
  }
  const values = runValues(argv);
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  if (!input.settings || typeof input.settings !== 'object' || Array.isArray(input.settings)) throw new Error('The run\'s input names no settings for this computer\'s taker.');
  // HOME first: the taker's modules read their folders from it when they load.
  process.env.HOME = values.kept_home;
  const logins = mountedLogins(input.logins);
  const names = Object.keys(logins);
  const settings = { ...runSettings(input.settings, values), ...(names.length ? { vault: { from: 'run mounts' } } : {}) };
  const missing = missingLogins(settings, names);
  if (missing.length) throw new Error(`The settings pool logins the run was not handed: ${missing.join(', ')}.`);
  const { keepRunValues } = await import('./vault-value.mjs');
  keepRunValues(logins);
  keepRunSettings(settings, values.kept_home);
  const log = line => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), part: 'take-given-tasks', said: line })}\n`);
  const helperRules = JSON.parse(readFileSync(new URL('./wake-sessions.json', import.meta.url), 'utf8'));
  const { chosenAi } = await import('./chosen-ai.mjs');
  if (!chosenAi(helperRules)) {
    process.stderr.write(`${takerData.words.no_chosen_ai}\n`);
    process.exitCode = 1;
    return;
  }
  const { start } = await import('./wake-handlers/take-open-work.mjs');
  start({ rules: helperRules, log });
  // The handler's timer does not hold the process open (it is unref'd for the helper); the engine's session does, through this.
  setInterval(() => {}, 2 ** 30);
}

const isEntryScript = () => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (isEntryScript()) {
  main(process.argv.slice(2)).catch(error => {
    if (process.argv.includes('--keep-settings-only')) process.stdout.write(`${JSON.stringify({ kept: false, outcome: error.settings_written ? 'written_needs_readback' : 'not_changed', code: error.code ?? 'settings_io', reason: error.message, worker_started: false })}\n`);
    else process.stderr.write(`${error.stack ?? error}\n`);
    process.exit(error.exit ?? 1);
  });
}
