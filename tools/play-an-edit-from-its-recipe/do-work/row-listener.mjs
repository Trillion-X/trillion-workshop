/**
 * file: tools/play-an-edit-from-its-recipe/do-work/row-listener.mjs
 *
 * PURPOSE: Keeps one listening connection to the database that holds a piece's versions and tells the player, at once, each
 * time the owner's trigger announces a recorded row (NOTIFY row_changes, payload the row's position). A screen a person is
 * watching hears the change itself; it is not a workflow step and nothing polls.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. The listener uses the existing SQL connector and this account's held_value_reader. This parent names only the held
 *    database; no connection string crosses its arguments, standard streams or logs.
 * 2. When the connection is lost the listener is started again, and `onOpen` runs every time a LISTEN is in force, so the
 *    caller reads what moved while it was not listening (a move during the gap is never missed).
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const LISTENER = fileURLToPath(new URL('./listen-for-row-changes.py', import.meta.url));
const PYTHON = process.env.PLAY_AN_EDIT_PYTHON || 'python3';
const DATABASE = /^[a-z0-9_]+$/;
const FIRST_WAIT_MS = 1000;
const MOST_WAIT_MS = 30000;

/** Start the listener through the declared Python; its existing SQL connector owns all credential access. */
function startListener(database) {
  return spawn(PYTHON, ['-I', LISTENER, database, 'row_changes'], { stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Listen for `row_changes` on `database`. `onOpen()` runs each time a LISTEN is in force (first connect and every reconnect);
 * `onNotify(position)` runs for each announced row. `start` is the program starter (a test hands in its own).
 * Answers {stop()}.
 */
export function listenForRows({ database, onOpen, onNotify, onTrouble = () => {} }, start = startListener) {
  if (!DATABASE.test(database ?? '')) throw new Error('Name the database to listen to, a held database name such as ethos_for_who_runs_it.');
  let stopped = false;
  let child = null;
  let retry = null;
  let wait = FIRST_WAIT_MS;
  const run = () => {
    if (stopped) return;
    let finished = false;
    const ended = reason => {
      if (finished) return;
      finished = true;
      child = null;
      if (stopped) return;
      onTrouble(new Error(`${reason}; listening again.`));
      if (stopped) return;
      retry = setTimeout(run, wait);
      wait = Math.min(wait * 2, MOST_WAIT_MS);
    };
    try { child = start(database); }
    catch (error) { ended(`The row listener could not start (${error.code ?? error.name ?? 'unknown failure'})`); return; }
    let said = '';
    child.stderr?.on('data', chunk => { said = (said + chunk).slice(-300); });
    createInterface({ input: child.stdout }).on('line', line => {
      if (stopped || finished) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.listening) { wait = FIRST_WAIT_MS; Promise.resolve(onOpen()).catch(error => onTrouble(error)); }
      else if (message.channel === 'row_changes') Promise.resolve(onNotify(Number(message.payload))).catch(error => onTrouble(error));
    });
    child.on('error', error => ended(`The row listener could not start (${error.code ?? error.name ?? 'unknown failure'})`));
    child.on('exit', () => ended(`The row listener stopped (${said.trim().split('\n').slice(-1)[0] || 'no reason given'})`));
  };
  run();
  return { stop() { stopped = true; clearTimeout(retry); child?.kill(); } };
}
