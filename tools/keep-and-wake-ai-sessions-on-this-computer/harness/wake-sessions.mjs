#!/usr/bin/env node
// harness/wake-sessions.mjs
//
// Purpose
//   The helper a computer keeps running for its person: it starts each handler module listed in wake-sessions.json
//   `handlers` that runs on its own timer (it exports start), and keeps running while they do. A computer's row names it
//   as one unit (tools/start-a-computer/do-work/install-init.mjs installUnit), a plain process of the person's own account.
//     node harness/wake-sessions.mjs [--origin ADDRESS] [--skip <handler>]...   start it; each named handler row is left out
//     node harness/wake-sessions.mjs --key-stdin ...      the account key is the first line of standard input, and the
//         helper ends with the program that started it
//     node harness/wake-sessions.mjs --key-credential NAME ...   the account key is the sealed credential NAME
//     node harness/wake-sessions.mjs --choose-ai <id>     keep the person's chosen AI (a row id of take-open-work.json ais)
//
// Non-negotiable invariants
//   1. Nothing here names a harness, a tool or a kind of work: the handler modules are DATA (wake-sessions.json), and
//      each one decides for itself what it does on its timer.
//   2. The account key is read by account-key.mjs (or the two flags above), kept in this process's memory, and handed
//      only to the handlers' start.
//   3. A handler that fails to start is said in the log; the others start.
//
// Handler module contract
//   export function start({ key, origin, rules, log }) -> whatever keeps it going (a timer); it runs for as long as the
//   helper runs. A module that exports no start is not started.
//
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chooseAi } from './chosen-ai.mjs';
import { endWithTheApp } from '../../run-on-a-persons-computer/end-with-the-app.mjs';
import { accountOrigin, requireAccountKey } from './account-key.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const settings = JSON.parse(readFileSync(join(HERE, 'wake-sessions.json'), 'utf8'));

// The person's chosen AI is kept in one place, read by the taker (chosen-ai.mjs).
export { chooseAi, chosenAi } from './chosen-ai.mjs';

/** Loads the handler modules named in the DATA file, in order. */
export const loadHandlers = async (rules = settings) => Promise.all(rules.handlers.map(async path => ({ path, ...(await import(pathToFileURL(resolve(HERE, path)).href)) })));

/** Starts each handler that runs by itself (it exports start); one that fails to start is logged, the rest start. */
export function startHandlers({ handlers, key, rules = settings, origin = accountOrigin({ asked: rules.origin }), log = line => process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), started: line })}\n`) }) {
  const started = [];
  for (const handler of handlers) {
    if (typeof handler.start !== 'function') continue;
    try { started.push(handler.start({ key, origin, rules, log })); }
    catch (error) { log(`${handler.path} did not start: ${error.message}`); }
  }
  return started;
}

const keychainKey = name => requireAccountKey({ item: name, timeout: 5000 });

// The account key: the first line of standard input when the program that started this helper hands it there.
async function keyFromStdin() {
  let text = '';
  for await (const chunk of process.stdin) { text += chunk; if (text.includes('\n')) break; }
  return text.split('\n')[0].trim();
}

// The account key a sealed credential holds (systemd hands it to the unit's credentials folder): read from that file only,
// never from the command line or a shell pipe.
export function keyFromCredential(name, folder = process.env.CREDENTIALS_DIRECTORY) {
  if (!folder || !name) throw new Error('No credential folder or name was given.');
  return readFileSync(join(folder, name), 'utf8').trim();
}

// The account address the helper's handlers talk to, named by its start command (`--origin ADDRESS`, the computer's row
// names it for its unit). Absent or without a value, the caller keeps the origin its settings name. A trailing slash is dropped.
export function originFlag(argv) {
  const at = argv.indexOf('--origin');
  return at > 0 && typeof argv[at + 1] === 'string' && argv[at + 1] ? argv[at + 1].replace(/\/$/, '') : null;
}

const isEntryScript = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (isEntryScript()) {
  const choose = process.argv.indexOf('--choose-ai');
  if (choose > 0) { process.stdout.write(`Chosen: ${chooseAi(process.argv[choose + 1])}\n`); process.exit(0); }
  const flaggedOrigin = originFlag(process.argv);
  if (flaggedOrigin) settings.origin = flaggedOrigin;
  const skipped = process.argv.flatMap((arg, at) => (arg === '--skip' && process.argv[at + 1] ? [process.argv[at + 1]] : []));
  const handlerRules = { ...settings, handlers: settings.handlers.filter(path => !skipped.includes(path)) };
  const credential = process.argv.indexOf('--key-credential');
  const accountKey = process.argv.includes('--key-stdin') ? await keyFromStdin()
    : credential > 0 ? keyFromCredential(process.argv[credential + 1])
      : keychainKey(settings.keychain_item);
  if (!accountKey) { process.stderr.write('No account key was given on standard input.\n'); process.exit(1); }
  // Started by the app: ends with it, so a replaced app never leaves this helper running beside the new one.
  if (process.argv.includes('--key-stdin')) endWithTheApp();
  startHandlers({ handlers: await loadHandlers(handlerRules), key: accountKey });
}
