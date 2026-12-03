// tools/cross-techniques-with-a-goal/do-work/direct-sql.mjs
//
// Purpose
//   Reads and writes the person's own database on the computer that holds the code and the vault's reader, with no door in
//   between (the rule of Dec 3 2026: code on this computer runs directly). The caller names the program that does it,
//   `sql_reader: { argv }`: it takes tool:run-sql-in-my-database's own input as JSON on standard input ({database, sql, params?} or
//   {database, statements, then}) and prints the tool's own answer ({"result": {rows, ...}} or {"error": ...}). The login stays
//   inside that program; this file never sees it. A reply has no size limit on this road, so no reader here pages by size.
//     directSql(run, reader) -> run, with every call of tool:run-sql-in-my-database answered by the reader, every other call by `run`
//
// Non-negotiable invariants
//   1. Only a call of tool:run-sql-in-my-database is answered by the reader; a model call or any other still goes through `run`.
//   2. No program, path, database or login is named here: the reader is the caller's argv.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { spawn } from 'node:child_process';

const SQL_TOOL = 'tool:run-sql-in-my-database';

export function directSql(run, reader) {
  if (!reader) return run;
  if (!Array.isArray(reader.argv) || !reader.argv.length || reader.argv.some(part => typeof part !== 'string')) {
    throw new Error('sql_reader is { argv: [program, ...arguments] }.');
  }
  const [program, ...rest] = reader.argv;
  return (args, input) => {
    if (input?.tool !== SQL_TOOL) return run(args, input);
    return new Promise((resolve, reject) => {
      const child = spawn(program, rest, { stdio: ['pipe', 'pipe', 'pipe'] });
      const out = [], err = [];
      child.stdout.on('data', chunk => out.push(chunk));
      child.stderr.on('data', chunk => err.push(chunk));
      child.on('error', reject);
      child.on('close', () => {
        const text = Buffer.concat(out).toString();
        const at = text.indexOf('{');
        if (at < 0) return reject(new Error((text + Buffer.concat(err).toString()).trim().slice(-400) || `${program} gave no answer`));
        try { resolve(JSON.parse(text.slice(at))); } catch (bad) { reject(bad); }
      });
      child.stdin.end(JSON.stringify(input.input));
    });
  };
}
