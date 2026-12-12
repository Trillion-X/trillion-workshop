#!/usr/bin/env node
// harness/take-open-work-in-a-run.mjs
//
// Retired entrypoint. Historical implementation and settings contracts are preserved in Git history.
// The compatibility exports cannot write the obsolete settings file or launch a worker.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HOLES = { granted_program: '--program', granted_work: '--work', kept_home: '--home' };
/** The descriptor the first mounted login is on (the row's key `logins[].name`, fd 5). */
export const FIRST_LOGIN_FD = 5;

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

// Compatibility exports only. Historical settings remain readable as ordinary files; no retired writer remains.
const retired = () => Object.assign(new Error("Dedicated task taker retired; the actual requesting AI owns its work."), { code: "retired_task_taker", exit: 2 });
export function keepRunSettings() { throw retired(); }
export function keepSettingsOnly() { throw retired(); }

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

// Historical helpers above are retained for reading/test fixtures; this executable no longer writes settings or starts a worker.
async function main() {
  throw Object.assign(new Error("Dedicated task taker retired; the actual requesting AI owns its work."), {code: "retired_task_taker", exit: 2});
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
