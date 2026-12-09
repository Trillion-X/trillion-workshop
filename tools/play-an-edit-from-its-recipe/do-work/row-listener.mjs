/**
 * file: tools/play-an-edit-from-its-recipe/do-work/row-listener.mjs
 *
 * PURPOSE: Keeps one listening connection to the database that holds a piece's versions and tells the player, at once, each
 * time the owner's trigger announces a recorded row (NOTIFY row_changes, payload the row's position). A screen a person is
 * watching hears the change itself; it is not a workflow step and nothing polls.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. The connection string comes from the vault reader into the listener program's standard input and nowhere else (never an
 *    argument, a file, a log).
 * 2. When the connection is lost the listener is started again, and `onOpen` runs every time a LISTEN is in force, so the
 *    caller reads what moved while it was not listening (a move during the gap is never missed).
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const LISTENER = fileURLToPath(new URL('./listen-for-row-changes.py', import.meta.url));
const READER = process.env.READ_A_HELD_VALUE || '/Users/brianakhtar/dev/trillion-apps/scripts/read-a-held-value.sh';
const PYTHON = process.env.PLAY_AN_EDIT_PYTHON || '/opt/homebrew/anaconda3/bin/python3';
const DATABASE = /^[a-z0-9_]+$/;
const FIRST_WAIT_MS = 1000;
const MOST_WAIT_MS = 30000;

/** Start the vault reader piped into the listener; answers the listener child (its stdout carries the lines). */
function startListener(database) {
  const reader = spawn('sh', [READER, 'read', `${database}-connection`], { stdio: ['ignore', 'pipe', 'ignore'] });
  const child = spawn(PYTHON, ['-I', LISTENER, database, 'row_changes'], { stdio: ['pipe', 'pipe', 'pipe'] });
  reader.stdout.pipe(child.stdin);
  child.on('exit', () => reader.kill());
  return child;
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
  let wait = FIRST_WAIT_MS;
  const run = () => {
    if (stopped) return;
    child = start(database);
    let said = '';
    child.stderr?.on('data', chunk => { said = (said + chunk).slice(-300); });
    createInterface({ input: child.stdout }).on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.listening) { wait = FIRST_WAIT_MS; Promise.resolve(onOpen()).catch(error => onTrouble(error)); }
      else if (message.channel === 'row_changes') Promise.resolve(onNotify(Number(message.payload))).catch(error => onTrouble(error));
    });
    child.on('exit', () => {
      if (stopped) return;
      onTrouble(new Error(`The row listener stopped (${said.trim().split('\n').slice(-1)[0] || 'no reason given'}); listening again.`));
      setTimeout(run, wait);
      wait = Math.min(wait * 2, MOST_WAIT_MS);
    });
  };
  run();
  return { stop() { stopped = true; child?.kill(); } };
}
