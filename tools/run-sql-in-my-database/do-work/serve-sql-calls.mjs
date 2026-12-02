// tools/run-sql-in-my-database/do-work/serve-sql-calls.mjs
//
// The kept process of `tool:run-sql-in-my-database-kept` (what-this-tool-does-and-how-to-run-it.json): the same statements as
// tool:run-sql-in-my-database (run-sql.mjs `runSql`, one statement, or several in one transaction), answered on connections this
// process keeps open, so a call costs the statement and not a process start, a vault read and a TLS and SCRAM handshake.
//
// Why (Dec 2 2026, sql-call-cost): one call of tool:run-sql-in-my-database through the Elestio engine took 1.3-3.1 s and through
// the Mac's 4-8.5 s, of which a new node process, its connect and the engine's preparation of a new run were nearly all; the
// statement itself takes about a millisecond. A workflow step that runs two statements paid it twice.
//
// How it is reached: the engine runs this file as a session that takes calls (the engine's src/tool_runs/tools/sessions.rs). One
// session runs per account and start input, so a session started on {database: D} holds D's login alone and one started on
// {credential_name: C} holds C's alone: the connection string is handed once, on descriptor 3, exactly as to a run, and the
// session's own proxy reaches only the hosts that value may go to. Each MCP `tools/call` named `run-sql` on standard input is one
// request of run-sql.mjs's shapes (sql with params, or statements with then, and statement_timeout_ms), answered on standard
// output as the call's result: structuredContent {columns, rows, row_count}, or isError with the database's own words.
//
// Non-Negotiable Invariants:
// - The connection string is read once from descriptor 3 and is never in a reply, an error's words, argv, a file or the
//   environment (`sayWithout` takes it and its password out of every error's words).
// - A call names no connection: database, credential_name, use, recipe, role_credential_name and value_credential_name are
//   refused, since the session's connection is the one its start input named and a call cannot pick another. A use (its
//   ticket is one run's, claimed once) and a role recipe (its role login or held value is one run's) run as
//   tool:run-sql-in-my-database, whose process is handed them for that run alone.
// - A connection serves one call at a time: a call takes a connection no other call holds, or opens one, and gives it back when
//   it answered. A transaction is never shared by two calls, and calls do not wait for each other.
// - Each call sets its own time on the connection it takes (run-sql.mjs `endStatementsBy`, lowered from the login's own value),
//   so a statement past the call's time is ended by the server itself and nothing a call sent outlives it.
// - A connection the server closed (its idle_session_timeout, a restart) or that failed under a call is dropped, never given
//   to the next call; a call that finds none open opens one.
// - Prepared statements never gather on a kept connection: every statement is the unnamed one (run-sql.mjs `runOne`).
// - The process ends itself, exit 0 (a clean end, which ends the session), when no call came for read-data/time-limits.json
//   `kept_idle_end_ms`; the next call starts the session again. It ends at once when its standard input closes.
import { readFileSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { endStatementsBy, openClient, runSql, sayWithout } from './run-sql.mjs';

const CONNECTION_DESCRIPTOR = 3;
const PROTOCOL_VERSION = '2025-06-18';
export const CALL_NAME = 'run-sql';
const TIME_LIMITS = JSON.parse(readFileSync(new URL('../read-data/time-limits.json', import.meta.url), 'utf8'));
// The input fields that name a connection or a value handed to one run: never a call's to give.
const NOT_A_CALLS = ['database', 'credential_name', 'use', 'fence', 'recipe', 'role_credential_name', 'value_credential_name'];
// What a call may give, as tools/list says it.
const CALL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sql: { type: 'string', minLength: 1, description: 'One statement, as written.' },
    params: { type: 'array', description: 'The values of $1, $2 and so on.' },
    statements: { type: 'array', minItems: 1, description: 'Several statements, each { sql, params }, in one transaction.' },
    then: { type: 'string', enum: ['rollback', 'commit'], description: 'How the statements end: rollback (a trial, the default) or commit.' },
    statement_timeout_ms: { type: 'integer', minimum: 1, description: 'How long the call\'s statements may run, in milliseconds.' },
  },
};

/** A call's request: its arguments when they name no connection or per-run value, else the refusal in plain words. */
export function requestOf(argumentsGiven) {
  const asked = argumentsGiven !== null && typeof argumentsGiven === 'object' && !Array.isArray(argumentsGiven) ? argumentsGiven : {};
  const named = NOT_A_CALLS.filter(field => asked[field] !== undefined && asked[field] !== null);
  if (named.length) {
    throw new Error(`A call of this session gives no ${named.join(', ')}: the session's connection is the one its start input named. A use, a fence or a role recipe runs as tool:run-sql-in-my-database.`);
  }
  return asked;
}

/** The connections one session keeps: each serves one call at a time, and one the server closed is dropped. `open` makes a
 * connected client (a test hands its own). */
export function keptConnections(connection, open = () => openClient(connection)) {
  const idle = [];
  const drop = client => {
    const at = idle.indexOf(client);
    if (at >= 0) idle.splice(at, 1);
    client.broken = true;
  };
  const take = async () => {
    const kept = idle.pop();
    if (kept) return kept;
    const client = await open();
    // An idle connection the server closes emits its error here, not under a call: it is dropped, never thrown.
    client.on('error', () => drop(client));
    client.on('end', () => drop(client));
    return client;
  };
  const giveBack = (client, failed) => {
    if (failed || client.broken) {
      drop(client);
      void client.end().catch(() => {});
      return;
    }
    idle.push(client);
  };
  const closeAll = async () => {
    const all = idle.splice(0);
    await Promise.all(all.map(client => client.end().catch(() => {})));
  };
  return { take, giveBack, closeAll, idleCount: () => idle.length };
}

/** One call: the request run on a kept connection under the call's own time. A database refusal keeps the connection (the
 * statement's transaction was rolled back by runSql); any other failure drops it. */
export async function answerCall(kept, connection, argumentsGiven) {
  const input = requestOf(argumentsGiven);
  let failed = false;
  const lent = async (_connection, timeLimit) => {
    const client = await kept.take();
    try {
      await endStatementsBy(client, timeLimit);
    } catch (error) {
      kept.giveBack(client, true);
      throw error;
    }
    return {
      query: async (...asked) => {
        try {
          return await client.query(...asked);
        } catch (error) {
          // A refusal the database answered carries its SQLSTATE; anything else (a closed socket, a protocol fault) leaves the
          // connection in a state no next call may trust.
          if (typeof error?.code !== 'string' || error.code.length !== 5) failed = true;
          throw error;
        }
      },
      end: async () => kept.giveBack(client, failed),
    };
  };
  // The call's own time: none of it was used before it came (runSql's usedMs is the process's age for a one-run process).
  return runSql({ connection, input, usedMs: 0, connect: lent });
}

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);

const resultOf = answer => ({ content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer, isError: false });

/** The session: reads descriptor 3 once, then answers each line of standard input until it closes or no call comes for
 * `kept_idle_end_ms`. Calls are answered as they finish, each under its own id. */
async function serve() {
  let connection = '';
  try { connection = readFileSync(CONNECTION_DESCRIPTOR, 'utf8').trim(); } catch { connection = ''; }
  const kept = keptConnections(connection);
  let busy = 0;
  let idleTimer;
  const end = async () => {
    await kept.closeAll();
    process.exit(0);
  };
  const waitIdle = () => {
    clearTimeout(idleTimer);
    if (busy === 0) idleTimer = setTimeout(() => { if (busy === 0) void end(); }, TIME_LIMITS.kept_idle_end_ms);
  };
  waitIdle();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('close', () => { void end(); });
  lines.on('line', line => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.id === undefined) return;
    const { id, method, params } = message;
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'run-sql-in-my-database-kept', version: '1' } } });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: [{ name: CALL_NAME, description: 'Run one SQL statement, or several in one transaction, on the session\'s own database connection.', inputSchema: CALL_SCHEMA }] } });
      return;
    }
    if (method !== 'tools/call' || params?.name !== CALL_NAME) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method} ${params?.name ?? ''}`.trim() } });
      return;
    }
    busy += 1;
    clearTimeout(idleTimer);
    answerCall(kept, connection, params.arguments)
      .then(answer => send({ jsonrpc: '2.0', id, result: resultOf(answer) }))
      .catch(error => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: sayWithout(error, connection) }], isError: true } }))
      .finally(() => { busy -= 1; waitIdle(); });
  });
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  void serve();
}
