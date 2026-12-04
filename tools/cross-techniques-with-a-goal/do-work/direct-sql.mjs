// tools/cross-techniques-with-a-goal/do-work/direct-sql.mjs
//
// Purpose
//   Reads and writes the person's own database on the computer that holds the code and the vault's reader, with no door in
//   between (the rule of Dec 3 2026: code on this computer runs directly). The caller names the program that does it,
//   `sql_reader: { argv, lines? }`: it takes tool:run-sql-in-my-database's own input as JSON on standard input ({database, sql, params?} or
//   {database, statements, then}) and prints the tool's own answer ({"result": {rows, ...}} or {"error": ...}). The login stays
//   inside that program; this file never sees it. A reply has no size limit on this road, so no reader here pages by size.
//   With `lines: true` the program is started once for the whole run and kept: each input is one line on its standard input and
//   each answer one line on its standard output, in order, so its connection is opened once (on this Mac the held-database
//   reader's --lines). Without it the program is started once per call.
//     directSql(run, reader) -> run, with every call of tool:run-sql-in-my-database answered by the reader, every other call by `run`
//
// Why lines (Dec 3 2026, 8:05 PM CST): the library's vocabulary read made 15 calls; started once per call, each paid the
// program's start, the vault read and a new TLS connection, 2.2 to 8.2 s a call and 76 s in all on a loaded Mac.
//
// Non-negotiable invariants
//   1. Only a call of tool:run-sql-in-my-database is answered by the reader; a model call or any other still goes through `run`.
//   2. No program, path, database or login is named here: the reader is the caller's argv.
//   3. A kept reader answers one call at a time, in the order asked; one that ends fails every call still waiting, and the next
//      call starts it again. It never keeps the run's process alive while no call waits.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { spawn } from 'node:child_process';

const SQL_TOOL = 'tool:run-sql-in-my-database';

export function directSql(run, reader) {
  if (!reader) return run;
  if (!Array.isArray(reader.argv) || !reader.argv.length || reader.argv.some(part => typeof part !== 'string')) {
    throw new Error('sql_reader is { argv: [program, ...arguments], lines?: true }.');
  }
  const ask = reader.lines === true ? keptReader(reader.argv) : input => oneRun(reader.argv, input);
  return (args, input) => input?.tool === SQL_TOOL ? ask(input.input) : run(args, input);
}

function answerOf(text, program, said = '') {
  const at = text.indexOf('{');
  if (at < 0) throw new Error((text + said).trim().slice(-400) || `${program} gave no answer`);
  return JSON.parse(text.slice(at));
}

function oneRun([program, ...rest], input) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, rest, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', () => {
      try { resolve(answerOf(Buffer.concat(out).toString(), program, Buffer.concat(err).toString())); } catch (bad) { reject(bad); }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

function keptReader([program, ...rest]) {
  let child = null, buffered = '', said = '';
  const waiting = [];
  const hold = on => [child, child?.stdin, child?.stdout, child?.stderr].forEach(handle => on ? handle?.ref?.() : handle?.unref?.());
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
        const next = waiting.shift();
        if (!next) continue;
        try { next.resolve(answerOf(line, program)); } catch (bad) { next.reject(bad); }
      }
      if (!waiting.length) hold(false);
    });
    started.stderr.on('data', chunk => { said = (said + chunk).slice(-2000); });
    const ended = why => {
      if (child !== started) return;
      child = null; buffered = '';
      for (const next of waiting.splice(0)) next.reject(new Error(`${program} ended before it answered: ${why}${said ? `: ${said.trim().slice(-400)}` : ''}`));
    };
    started.on('error', error => ended(error.message));
    started.on('close', code => ended(`exit ${code}`));
    started.stdin.on('error', error => ended(error.message));
    return started;
  };
  return input => new Promise((resolve, reject) => {
    if (!child) child = start();
    waiting.push({ resolve, reject });
    hold(true);
    child.stdin.write(`${JSON.stringify(input)}\n`);
  });
}
