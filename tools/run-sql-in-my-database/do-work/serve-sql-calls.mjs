// tools/run-sql-in-my-database/do-work/serve-sql-calls.mjs
//
// The process of `tool:run-sql-in-my-database` (what-this-tool-does-and-how-to-run-it.json). The engine keeps it open as the
// row's session and sends it every run of the row as one MCP `tools/call` named `run-sql` (trillion-rust
// src/tool_runs/tools/served_runs.rs: the row's `invoke.session.runs`), so a run costs its statements, not a process start, a
// vault read and a TLS and SCRAM handshake. Each request is run-sql.mjs's own `runSql` (sql with params, statements with then,
// or a role recipe, and statement_timeout_ms), answered as the call's result: structuredContent {columns, rows, row_count}, or
// isError with the database's own words.
//
// Why (Dec 2 2026, sql-call-cost lane): one run took 1.3-3.1 s through the Elestio engine and 4-8.5 s through the Mac's, nearly
// all of it a new run's preparation, a new node process and a new connect; the statement takes about a millisecond. And kept
// connections need a cap: about 85 idle backends from parallel callers put Elestio out of memory at 4:47-5:00 PM CST that day.
//
// One session runs per account and start input (the engine starts it on the run's database, credential_name, use,
// role_credential_name and value_credential_name), so a session holds only the values its start input names, each handed
// once on its descriptor as to a run: the connection on 3, a recipe's role connection on 4, a recipe's held value on 6.
//
// Non-Negotiable Invariants:
// - A descriptor is read once, when the first request whose input names it comes, and only then: an unmounted number may be
//   one Node itself opened, and reading it would wait for ever. No value is ever in a reply, an error's words, argv, a file
//   or the environment (`sayWithout` takes each value and its password out of every error's words).
// - What a run gets for itself alone comes in the call's `_meta`: the task's `cause` and the use ticket signed for this request
//   (`tickets["5"]`, the descriptor a one-run process got it on). A ticket is claimed once, so none is kept.
// - At most `cap` connections are open at once: read-data/time-limits.json `most_connections`, or the login's own CONNECTION
//   LIMIT when that is smaller (pg_roles.rolconnlimit, read live on the first connection, never copied: other programs share
//   it). A request past the cap waits for a connection in the order it came and never opens one more.
// - A server that refuses a connection because the login or the server is full (SQLSTATE 53300) is waited for: nothing opens
//   for `full_wait_first_ms`, doubling to `full_wait_most_ms`, and no request is refused for it. A request is refused only
//   when its own time ends before a connection is free, and then nothing of it ran.
// - A connection serves one request at a time, so a transaction is never shared. One the server closed, or one a request saw
//   fail outside the database's own refusal, is dropped and never given to the next.
// - Each request sets its own time on the connection it takes (run-sql.mjs `endStatementsBy`, from the login's own value).
// - A connection idle for `kept_idle_close_ms` is closed, so a quiet session holds no backend. The process ends itself (exit 0,
//   a clean end, which ends the session) when no call came for `kept_idle_end_ms`; the next run starts it again. It ends at
//   once when its standard input closes.
// - Prepared statements never gather on a kept connection: every statement is the unnamed one (run-sql.mjs `runOne`).
import { readFileSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { endStatementsBy, namesTarget, openClient, runOne, runSql, sayWithout } from './run-sql.mjs';

const PROTOCOL_VERSION = '2025-06-18';
export const CALL_NAME = 'run-sql';
const TICKET_DESCRIPTOR = '5';
export const TIME_LIMITS = JSON.parse(readFileSync(new URL('../read-data/time-limits.json', import.meta.url), 'utf8'));

/** The value on `descriptor`, read once; '' when nothing is there. */
const reading = descriptor => {
  let value;
  return () => {
    if (value === undefined) {
      try { value = readFileSync(descriptor, 'utf8').trim(); } catch { value = ''; }
    }
    return value;
  };
};

/** How many connections this process may hold to one database: the login's own CONNECTION LIMIT or `most_connections`, the
 * smaller; `most_connections` when the login sets none. */
export const capOf = (connectionLimit, limits = TIME_LIMITS) =>
  (Number.isInteger(connectionLimit) && connectionLimit > 0 ? Math.min(connectionLimit, limits.most_connections) : limits.most_connections);

// The server's SQLSTATE for a connection it refuses because the login or the server is full (too many connections).
const FULL = '53300';

/**
 * The connections one session keeps for its one login: at most `cap` open, every request served in the order it came, each
 * idle connection closed after `idleCloseMs`. A refusal for a full login or server pauses all opening (`fullWaitFirstMs`,
 * doubling up to `fullWaitMostMs`) while the requests keep waiting. `open` makes a connected client (a test hands its own);
 * `limitOf` reads the login's own limit on the first connection.
 */
export function keptConnections(open, { idleCloseMs = TIME_LIMITS.kept_idle_close_ms, limitOf = readLimit,
  fullWaitFirstMs = TIME_LIMITS.full_wait_first_ms, fullWaitMostMs = TIME_LIMITS.full_wait_most_ms } = {}) {
  const idle = [];
  const waiting = [];
  let opened = 0;
  let cap;
  let pausedUntil = 0;
  let fullWait = fullWaitFirstMs;
  // Until the first connection says the login's limit, one connection is opened and every other request waits for it.
  const mayOpen = () => Date.now() >= pausedUntil && (cap === undefined ? opened === 0 : opened < cap);
  const drop = client => {
    const at = idle.indexOf(client);
    if (at >= 0) idle.splice(at, 1);
    if (!client.broken) {
      client.broken = true;
      opened -= 1;
      clearTimeout(client.idleTimer);
    }
  };
  const end = client => {
    drop(client);
    void client.end().catch(() => {});
    serveNext();
  };
  const settle = (request, client) => {
    request.settled = true;
    clearTimeout(request.timer);
    request.resolve(client);
  };
  const refuse = (request, error) => {
    if (request.settled) return;
    request.settled = true;
    clearTimeout(request.timer);
    request.reject(error);
  };
  const giveBack = (client, failed) => {
    if (failed || client.broken) {
      end(client);
      return;
    }
    const next = waiting.shift();
    if (next) {
      settle(next, client);
      return;
    }
    idle.push(client);
    client.idleTimer = setTimeout(() => end(client), idleCloseMs);
  };
  // Open one connection for `request`; the request may have run out of time by the time it opens, and then it is kept.
  const openFor = async request => {
    opened += 1;
    let client;
    try {
      client = await open();
    } catch (error) {
      opened -= 1;
      if (error?.code === FULL) {
        // Full: nothing opens until the pause ends; the request waits first in line, under its own time.
        pausedUntil = Date.now() + fullWait;
        setTimeout(serveNext, fullWait);
        fullWait = Math.min(fullWait * 2, fullWaitMostMs);
        if (!request.settled) waiting.unshift(request);
      } else {
        refuse(request, error);
      }
      serveNext();
      return;
    }
    fullWait = fullWaitFirstMs;
    // An idle connection the server closes emits its error here, not under a request: it is dropped, never thrown.
    client.on('error', () => { drop(client); serveNext(); });
    client.on('end', () => { drop(client); serveNext(); });
    if (cap === undefined) {
      try {
        cap = capOf(await limitOf(client));
      } catch (error) {
        end(client);
        refuse(request, error);
        return;
      }
    }
    if (request.settled) giveBack(client, false);
    else settle(request, client);
    // The requests that waited for the limit may now open up to it.
    serveNext();
  };
  // A connection is free or may be opened: the first request waiting takes it.
  function serveNext() {
    while (waiting.length) {
      const kept = idle.pop();
      if (kept) {
        clearTimeout(kept.idleTimer);
        settle(waiting.shift(), kept);
      } else if (mayOpen()) {
        void openFor(waiting.shift());
      } else {
        return;
      }
    }
  }
  /** A connection for one request, waiting its turn for at most `withinMs` (the request's own time). */
  const take = (withinMs = Infinity) => new Promise((resolve, reject) => {
    const request = { resolve, reject, settled: false };
    if (Number.isFinite(withinMs)) {
      request.timer = setTimeout(() => {
        const at = waiting.indexOf(request);
        if (at >= 0) waiting.splice(at, 1);
        refuse(request, new Error(`no connection to this database came free within the run's ${withinMs} ms: the login's connections here (${cap ?? 1} at most) were all in use or the server was full; nothing was run.`));
      }, withinMs);
    }
    waiting.push(request);
    serveNext();
  });
  const closeAll = async () => {
    const all = idle.splice(0);
    for (const client of all) drop(client);
    await Promise.all(all.map(client => client.end().catch(() => {})));
  };
  return { take, giveBack, closeAll, open: () => opened, waiting: () => waiting.length, cap: () => cap, paused: () => Date.now() < pausedUntil };
}

/** The login's own CONNECTION LIMIT, as the server keeps it (-1 when it sets none). */
async function readLimit(client) {
  const { rows: [row] } = await runOne(client, 'SELECT rolconnlimit AS n FROM pg_catalog.pg_roles WHERE rolname = current_user');
  return row?.n;
}

/** One request, as a run of the tool: run on a kept connection under its own time. A database refusal keeps the connection
 * (runSql rolled its transaction back); any other failure drops it. */
export async function answerCall(kept, held, input, meta = {}) {
  let failed = false;
  const lent = async (_connection, timeLimit) => {
    const client = await kept.take(timeLimit);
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
          // connection in a state no next request may trust.
          if (typeof error?.code !== 'string' || error.code.length !== 5) failed = true;
          throw error;
        }
      },
      end: async () => kept.giveBack(client, failed),
    };
  };
  if (!namesTarget(input)) throw new Error('no credential_name (or other target) in the input: give credential_name (the name of the held connection) or database (the name of one of the databases). No connection was opened.');
  const ticket = typeof meta.tickets?.[TICKET_DESCRIPTOR] === 'string' ? meta.tickets[TICKET_DESCRIPTOR] : '';
  const cause = meta.cause ?? undefined;
  // The request's own time: none of it was used before it came (runSql's usedMs is a one-run process's age).
  return runSql({ connection: held.connection(), roleConnection: held.roleConnection(input), ticket, heldValue: held.heldValue(input),
    input, cause, usedMs: 0, connect: lent });
}

/** The values this session was handed, each read once when a request first names it. */
const heldValues = () => {
  const connection = reading(3);
  const role = reading(4);
  const value = reading(6);
  const named = field => input => (typeof input?.[field] === 'string' && input[field] !== '');
  return {
    connection,
    roleConnection: input => (named('role_credential_name')(input) ? role() : ''),
    heldValue: input => (named('value_credential_name')(input) ? value() : ''),
  };
};

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const resultOf = answer => ({ content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer, isError: false });

/** The session: answers each line of standard input until it closes or no call comes for `kept_idle_end_ms`. Calls are
 * answered as they finish, each under its own id. */
async function serve() {
  const held = heldValues();
  const secrets = [];
  const remember = read => () => { const value = read(); if (value && !secrets.includes(value)) secrets.push(value); return value; };
  held.connection = remember(held.connection);
  const kept = keptConnections(() => openClient(held.connection()));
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
      send({ jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'run-sql-in-my-database', version: '1' } } });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: [{ name: CALL_NAME, description: 'One request of tool:run-sql-in-my-database, on the session\'s own connections.', inputSchema: { type: 'object' } }] } });
      return;
    }
    if (method !== 'tools/call' || params?.name !== CALL_NAME) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method} ${params?.name ?? ''}`.trim() } });
      return;
    }
    busy += 1;
    clearTimeout(idleTimer);
    const input = params.arguments ?? {};
    const roleConnection = remember(() => held.roleConnection(input));
    const heldValue = remember(() => held.heldValue(input));
    answerCall(kept, { connection: held.connection, roleConnection, heldValue }, input, params._meta ?? {})
      .then(answer => send({ jsonrpc: '2.0', id, result: resultOf(answer) }))
      .catch(error => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: sayWithout(error, ...secrets, params._meta?.tickets?.[TICKET_DESCRIPTOR] ?? '') }], isError: true } }))
      .finally(() => { busy -= 1; waitIdle(); });
  });
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  void serve();
}
