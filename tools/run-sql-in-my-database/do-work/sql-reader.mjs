// tools/run-sql-in-my-database/do-work/sql-reader.mjs
//
// A tool run as a program on the caller's own computer reads its SQL there, never through the engine: code on a computer runs
// directly; the engine runs tool:run-sql-in-my-database only for a caller without the code (Dec 3 2026: SQL from a computer sent
// door -> gateway -> remote engine -> session -> node -> Postgres gave replies too large, broken paging and used-up slots).
//
// The local SQL reader is a setting of the computer, never a tool's input. The one place a computer names it is this tool's
// own computer settings file (read-data/sql-here.json `settings_file`, kept with sql_here.py --keep-settings): `local_reader`,
// a JSON list, the program and its leading words (Dec 3 2026, team-lead: one setting, one road; the environment variables
// that named it before are gone, so no step has to be passed one). A computer with no settings file keeps its engine road; a
// settings file that names no local_reader is refused by name. A program named in a tool's input would let a remote caller
// make the engine run any command where the tool runs (Dec 3 2026), so an input that names one (sql_reader) is refused by
// name. The reader answers one request per input line (sql_here.py --lines), this tool's own request ({ credential_name |
// database, sql, params } or { statements, then }) in, one object, { result } or { error }, out. It is started once for a run
// and kept, each request one line on its standard input and each answer one line back, in order, so its connection is opened
// once. A kept reader answers one call at a time in the order asked; one that ends fails every call still waiting, and the next
// call starts it again; it never keeps the run's process alive while no call waits. Why (Dec 3 2026, 8:05 PM CST): a library's
// vocabulary read made 15 calls; started once per call, each paid the program's start, the vault read and a new TLS
// connection, 2.2 to 8.2 s a call and 76 s in all on a loaded computer.
//     sqlReader(home?) -> argv | null
//     askTheReader(argv, request) -> { exit_code: 0, result } | { exit_code: 1, error }
//     keptReader(argv) -> request => the same answer, from one reader process kept for the run; await .close() before the run ends
//     pooledReaders(argv, size) -> request => the same answer, from the least busy of up to `size` kept readers; .warm(request)
//         opens the other readers' connections ahead
//     throughTheReader(run, home?) -> run, with every call of tool:run-sql-in-my-database answered by the reader
//     refuseAProgramInTheInput(input) -> throws when the input names a program
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';

const SQL_TOOL = 'tool:run-sql-in-my-database';
const PROGRAM_INPUTS = ['sql_reader'];

/** The OS account's own home (its passwd entry), never $HOME: a run the engine wakes sets HOME to its own run folder, where this
 *  computer's settings are not (Dec 4 2026). A caller's tests give a home of their own. */
const accountHome = () => userInfo().homedir;

/** This computer's settings file of the run-sql tool (read-data/sql-here.json `settings_file`), in `home`. */
export function settingsPath(home = accountHome()) {
  const { settings_file: file } = JSON.parse(readFileSync(fileURLToPath(new URL('../read-data/sql-here.json', import.meta.url)), 'utf8'));
  return file.replace(/^~(?=\/|$)/, home);
}

/** The local reader's argv from this computer's run-sql settings, or null when this computer keeps no settings file. */
export function sqlReader(home = accountHome()) {
  const path = settingsPath(home);
  let kept;
  try { kept = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`this computer's run-sql settings ${path} are not JSON`);
  }
  const reader = kept?.local_reader;
  if (!Array.isArray(reader) || !reader.length || !reader.every(part => typeof part === 'string' && part)) {
    throw new Error(`this computer's run-sql settings (${path}) name no local_reader: a JSON list, the program and its leading `
      + 'words (keep it with sql_here.py --keep-settings)');
  }
  return [reader[0].replace(/^~(?=\/|$)/, home), ...reader.slice(1)];
}

/** A tool's input never names a program: refused by name. */
export function refuseAProgramInTheInput(input) {
  const named = PROGRAM_INPUTS.filter(key => input && typeof input === 'object' && key in input);
  if (named.length) {
    throw new Error(`${named.join(', ')} is not an input: a program is never named in a tool's input (a remote caller could run any `
      + 'command); this computer names its local SQL reader in its run-sql settings (local_reader)');
  }
}

/** The engine run's answer from the reader's one object: { exit_code: 0, result } or { exit_code: 1, error }. */
function answerOf(text, said) {
  let answer;
  try { answer = JSON.parse(text.slice(text.indexOf('{'))); } catch { answer = null; }
  if (answer && answer.error === undefined && answer.result) return { exit_code: 0, result: answer.result };
  return { exit_code: 1, error: answer?.error ?? (said || 'the SQL reader gave no answer') };
}

/** Runs one request through the reader; answers as the engine answers a tool run. */
export function askTheReader(reader, request) {
  return new Promise((resolve, reject) => {
    const child = spawn(reader[0], reader.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      const answer = answerOf(Buffer.concat(out).toString('utf8').trim(), Buffer.concat(err).toString('utf8').trim()
        || `the SQL reader exited ${code}`);
      resolve(code === 0 || answer.exit_code === 1 ? answer : { exit_code: 1, error: `the SQL reader exited ${code}` });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

/** One reader process kept for the run, answering one request per line in the order asked. */
export function keptReader([program, ...rest]) {
  let child = null, buffered = '', said = '';
  let accepting = true, closing = null, latest = null;
  const live = new Set();
  const waiting = [];
  const hold = (on, owned = child) => [owned, owned?.stdin, owned?.stdout, owned?.stderr].forEach(handle => (on ? handle?.ref?.() : handle?.unref?.()));
  const start = () => {
    const started = spawn(program, rest, { stdio: ['pipe', 'pipe', 'pipe'] });
    // An input error can clear `child` before the process exits. Keep that owned
    // generation's close event until it really ends; null is not exit evidence.
    const generation = { child: started, ended: false, done: null };
    generation.done = new Promise(resolve => started.once('close', (code, signal) => {
      generation.ended = true;
      live.delete(generation);
      resolve({ code, signal });
    }));
    latest = generation;
    live.add(generation);
    started.stdout.setEncoding('utf8');
    started.stdout.on('data', chunk => {
      buffered += chunk;
      let end;
      while ((end = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        if (!line.trim()) continue;
        waiting.shift()?.resolve(answerOf(line, said.trim().slice(-400)));
      }
      if (!waiting.length && accepting) hold(false);
    });
    started.stderr.on('data', chunk => { said = (said + chunk).slice(-2000); });
    const ended = why => {
      if (child !== started) return;
      child = null;
      buffered = '';
      for (const next of waiting.splice(0)) {
        next.reject(new Error(`${program} ended before it answered: ${why}${said ? `: ${said.trim().slice(-400)}` : ''}`));
      }
    };
    started.on('error', error => ended(error.message));
    started.on('close', code => ended(`exit ${code}`));
    started.stdin.on('error', error => ended(error.message));
    return started;
  };
  const ask = request => new Promise((resolve, reject) => {
    if (!accepting) { reject(new Error('The SQL reader is closed.')); return; }
    if (!child) child = start();
    waiting.push({ resolve, reject });
    hold(true);
    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
  // Native runs must end their own descendants, not merely unref their handles.
  // EOF lets the reader finish every queued request and close its own database.
  // Keep all handles referenced while draining, and report an abnormal exit.
  ask.close = () => {
    if (closing) return closing;
    accepting = false;
    const owned = [...live];
    if (latest && !owned.includes(latest)) owned.push(latest);
    closing = Promise.all(owned.map(generation => {
      if (!generation.ended) {
        hold(true, generation.child);
        generation.child.stdin.end();
      }
      return generation.done;
    })).then(exits => {
      const failed = exits.find(exit => exit.code !== 0);
      if (failed) throw new Error(`The SQL reader did not close cleanly: ${failed.signal ?? `exit ${failed.code}`}.`);
    });
    return closing;
  };
  return ask;
}

/**
 * Several kept readers for a caller that asks many things at once: each request goes to the reader with the fewest requests
 * waiting (the first of them on a tie), so requests asked together are answered at the same time, each reader opening its one
 * connection once. `size` is the most readers started (each holds one connection to the server); a reader starts at its first
 * request, so a caller that asks one thing at a time starts one.
 */
export function pooledReaders(argv, size) {
  if (!Number.isInteger(size) || size < 1) throw new Error('A pool of readers needs a size of one or more.');
  const lanes = Array.from({ length: size }, () => ({ ask: keptReader(argv), waiting: 0 }));
  const ask = async request => {
    const lane = lanes.reduce((best, next) => (next.waiting < best.waiting ? next : best));
    lane.waiting += 1;
    try { return await lane.ask(request); } finally { lane.waiting -= 1; }
  };
  /** Starts every reader but the first and opens its connection (the request is one cheap read) while the caller's first request
   *  is being answered, so the requests asked together later do not each wait for a connection (about 2.5 s each, Dec 9 2026). */
  ask.warm = request => { for (const lane of lanes.slice(1)) lane.ask(request).catch(() => {}); };
  return ask;
}

/** `run(args, { tool, input })` with every call of the SQL tool answered by this computer's reader; unchanged without one. */
export function throughTheReader(run, home = accountHome()) {
  const reader = sqlReader(home);
  if (!reader) return run;
  const ask = keptReader(reader);
  return async (args, call) => (call?.tool === SQL_TOOL ? ask(call.input) : run(args, call));
}

