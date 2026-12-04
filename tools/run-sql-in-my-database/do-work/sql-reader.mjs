// tools/run-sql-in-my-database/do-work/sql-reader.mjs
//
// A tool run as a program on the caller's own computer reads its SQL there, never through the engine: code on a computer runs
// directly; the engine runs tool:run-sql-in-my-database only for a caller without the code (Dec 3 2026: SQL from a computer sent
// door -> gateway -> remote engine -> session -> node -> Postgres gave replies too large, broken paging and used-up slots).
//
// The local SQL reader is a setting of the computer, never a tool's input: the environment variable SQL_READER_COMMAND holds it
// as a JSON list (the program and its arguments). A program named in a tool's input would let a remote caller make the engine
// run any command where the tool runs (Dec 3 2026), so an input that names one (sql_reader) is refused by name. The reader takes
// this tool's own request on standard input ({ credential_name | database, sql, params } or { statements, then }) and prints
// one object, { result } or { error }, the answer the engine gives a call of this tool. SQL_READER_READS_ONLY=1 says the reader
// only reads: a tool sends its writes through its engine road then. Without SQL_READER_COMMAND a tool keeps its engine road.
// SQL_READER_LINES=1 says the reader answers one request per input line (sql_here.py --lines): it is started once for a run
// and kept, each request one line on its standard input and each answer one line back, in order, so its connection is opened
// once. A kept reader answers one call at a time in the order asked; one that ends fails every call still waiting, and the next
// call starts it again; it never keeps the run's process alive while no call waits. Why (Dec 3 2026, 8:05 PM CST): a library's
// vocabulary read made 15 calls; started once per call, each paid the program's start, the vault read and a new TLS
// connection, 2.2 to 8.2 s a call and 76 s in all on a loaded computer.
//     sqlReader(env) -> argv | null
//     askTheReader(argv, request) -> { exit_code: 0, result } | { exit_code: 1, error }
//     keptReader(argv) -> request => the same answer, from one reader process kept for the run
//     throughTheReader(run, env) -> run, with every call of tool:run-sql-in-my-database answered by the reader
//     refuseAProgramInTheInput(input) -> throws when the input names a program
import { spawn } from 'node:child_process';

const SQL_TOOL = 'tool:run-sql-in-my-database';
const PROGRAM_INPUTS = ['sql_reader'];

/** The reader's argv from SQL_READER_COMMAND, or null when this computer names none. */
export function sqlReader(env = process.env) {
  const given = env.SQL_READER_COMMAND;
  if (!given) return null;
  let reader;
  try { reader = JSON.parse(given); } catch { reader = null; }
  if (!Array.isArray(reader) || !reader.length || !reader.every(part => typeof part === 'string' && part)) {
    throw new Error('SQL_READER_COMMAND must be a JSON list: the program and its arguments');
  }
  return reader;
}

/** Whether the reader only reads (SQL_READER_READS_ONLY=1). */
export const readerReadsOnly = (env = process.env) => env.SQL_READER_READS_ONLY === '1';

/** A tool's input never names a program: refused by name. */
export function refuseAProgramInTheInput(input) {
  const named = PROGRAM_INPUTS.filter(key => input && typeof input === 'object' && key in input);
  if (named.length) {
    throw new Error(`${named.join(', ')} is not an input: a program is never named in a tool's input (a remote caller could run any `
      + 'command); this computer names its SQL reader in SQL_READER_COMMAND');
  }
}

/** Whether the reader answers one request per line on one kept process (SQL_READER_LINES=1). */
export const readerLines = (env = process.env) => env.SQL_READER_LINES === '1';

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

/** One reader process kept for the run, answering one request per line in the order asked (SQL_READER_LINES=1). */
export function keptReader([program, ...rest]) {
  let child = null, buffered = '', said = '';
  const waiting = [];
  const hold = on => [child, child?.stdin, child?.stdout, child?.stderr].forEach(handle => (on ? handle?.ref?.() : handle?.unref?.()));
  const start = () => {
    const started = spawn(program, rest, { stdio: ['pipe', 'pipe', 'pipe'] });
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
      if (!waiting.length) hold(false);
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
  return request => new Promise((resolve, reject) => {
    if (!child) child = start();
    waiting.push({ resolve, reject });
    hold(true);
    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

/** `run(args, { tool, input })` with every call of the SQL tool answered by this computer's reader; unchanged without one. */
export function throughTheReader(run, env = process.env) {
  const reader = sqlReader(env);
  if (!reader) return run;
  const ask = readerLines(env) ? keptReader(reader) : request => askTheReader(reader, request);
  return async (args, call) => (call?.tool === SQL_TOOL ? ask(call.input) : run(args, call));
}
