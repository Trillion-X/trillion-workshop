/**
 * tools/live-namespace/do-work/vault-reader.mjs
 *
 * This computer's vault reader for the direct Files road: `held_value_reader` in the run-sql tool's computer settings file
 * (tools/run-sql-in-my-database read-data/sql-here.json `settings_file`, kept with `sql_here.py --keep-settings`), a JSON list
 * of the program and its leading words; `<words> read NAME` writes NAME's value on stdout, for a pipe only. That one key names
 * the vault reader for every reader on a computer (team-lead's ruling, Dec 4 2026: sql_here, wf, meaning.mjs and Files).
 *
 * The file is found in the OS account's own home (its passwd entry, os.userInfo), never $HOME: a run the engine wakes sets
 * HOME to its own run folder, where no settings are. This tool's cards lay only its own folders, so the path is read here
 * rather than imported from the run-sql tool.
 *
 * Why (Dec 4 2026): FILES_VAULT_READER, an environment variable no step carries, was the only way to name the reader; a run
 * without it refused, and from 12:08 AM CST every Workshop commit failed the place mover's run check on the Mac.
 */
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

export const SETTINGS_FILE = '.config/run-sql-in-my-database/settings.json';

/** The run-sql settings file in the OS account's own home. */
export function settingsFile(home = userInfo().homedir) {
  return join(home, SETTINGS_FILE);
}

/**
 * The vault reader's words, or null when this computer keeps no run-sql settings file (it has no direct road). A file that is
 * not JSON, or that names no held_value_reader, is refused by name.
 */
export function vaultReader(home = userInfo().homedir) {
  const file = settingsFile(home);
  let kept;
  try {
    kept = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`this computer's run-sql settings ${file} could not be read as JSON (${error.message})`);
  }
  const words = kept && typeof kept === 'object' ? kept.held_value_reader : undefined;
  if (!Array.isArray(words) || !words.length || !words.every(word => typeof word === 'string' && word)) {
    throw new Error(`held_value_reader is not set in ${file}: name this computer's vault reader there (a JSON list: the program and its leading words; it answers \`read NAME\` with a held value)`);
  }
  return words;
}

/** The reader started for one held name: its stdout carries the value to a descriptor, and nothing else reads it. */
export function readOne(words, name, spawn) {
  const [program, ...head] = words;
  const one = spawn(program, [...head, 'read', name], { stdio: ['ignore', 'pipe', 'ignore'] });
  one.on('exit', code => { if (code) process.stderr.write(`the vault reader gave no value for ${name} (exit ${code})\n`); });
  return one;
}
