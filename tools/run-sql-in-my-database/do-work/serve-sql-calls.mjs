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
// One session runs per account and host fence, not per database (the row's `invoke.session.runs.share_by_hosts`; Dec 3 2026,
// lead: one session per database kept 13 of Elestio's 32 sessions busy and refused new databases' runs): every database whose
// login may go to the same hosts is served here. The engine reads each call's values from the vault as it would a run's and
// hands them in the call's `_meta.held`, by the descriptor a one-run process got each on: the connection on "3", a recipe's
// role connection on "4", a recipe's held value on "6". It never hands this process a value whose hosts differ from the
// session's, so the process's fence is every value's own. A session is also started with its first caller's values on those
// descriptors (the engine's first run of a fence; wf's own session of the row, trillion-x run_here.rs, whose calls hand
// none): a call that hands no value is run on the session's own.
//
// Non-Negotiable Invariants:
// - A value lives only in the pool of its connection (`connectionPools`), keyed by its BLAKE3, never by the value; a pool with
//   no connection open and no request waiting is dropped, and its value with it. The session's own connection (descriptor 3)
//   is read once, when the process starts: with nothing there the read fails at once (ENXIO on macOS, EINVAL on Linux;
//   measured Dec 3 2026), and its pool opens one connection at once so the first call finds it open (Dec 3 2026, lead: a
//   session started early still left the connect, 1.8-3.3 s, to its first call). A failed open is dropped: the first call
//   opens its own and says why. Descriptors 4 and 6 are read only when a call that hands none names them: an unmounted number
//   there may be one Node itself opened. A recipe's role connection and held value
//   live only as long as their one request. No value is ever in a reply, an error's words, argv, a file or the environment
//   (`sayWithout` takes the call's own values and their passwords out of every error's words), and no list of values is kept.
// - What a run gets for itself alone comes in the call's `_meta`: its values, the task's `cause` and the use ticket signed for
//   this request (`tickets["5"]`). A ticket is claimed once, so none is kept.
// - Each connection's pool holds at most `cap` connections at once: read-data/time-limits.json `most_connections`, or the login's own CONNECTION
//   LIMIT when that is smaller (pg_roles.rolconnlimit, read live on each connection that opens before it is known, never
//   copied: other programs share it). Requests that queue on a cold pool open up to `most_connections` at once, so a burst
//   pays one connect, not one after another; a connection past a smaller login limit serves its one request and is closed.
//   A request past the cap waits for a connection in the order it came and never opens one more.
// - A server that refuses a connection because the login or the server is full (SQLSTATE 53300) is waited for: nothing opens
//   for `full_wait_first_ms`, doubling to `full_wait_most_ms`, and no request is refused for it. A request waits for a
//   connection for what is left of its run (run-sql.mjs `runLeftOf`: the row's invoke.max_run_ms less `margin_ms`), not for
//   its statements' time: a cold connect to Elestio takes 1.8-3.3 s, and waiting only the statements' 3000 ms refused every
//   one of a Mac app home's 8 reads at 12:16:51 AM CST Dec 10 2026. It is refused when its run's time ends, when the
//   connect itself fails, or when the engine cancels it, and then nothing of it ran.
// - A connection serves one request at a time, so a transaction is never shared. One the server closed, or one a request saw
//   fail outside the database's own refusal, is dropped and never given to the next.
// - Each request sets its own time on the connection it takes (run-sql.mjs `endStatementsBy`, from the login's own value),
//   counted from when the connection is handed to it, never past what is left of its run.
// - A connection idle for `kept_idle_close_ms` is closed, so a quiet session holds no backend. The process ends itself (exit 0,
//   a clean end, which ends the session) when no call came for `kept_idle_end_ms`; the next run starts it again. It ends at
//   once when its standard input closes.
// - Prepared statements never gather on a kept connection: every statement is the unnamed one (run-sql.mjs `runOne`).
import { readFileSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { blake3 } from '../../content-identity/read-data/blake3.mjs';
import { endStatementsBy, namesTarget, openClient, runLeftOf, runOne, runSql, sayWithout, tlsModeOf } from './run-sql.mjs';

const PROTOCOL_VERSION = '2025-06-18';
export const CALL_NAME = 'run-sql';
// The descriptor a one-run process gets each value on, which names it in a call's `_meta`.
const CONNECTION = '3';
const ROLE_CONNECTION = '4';
const TICKET = '5';
const HELD_VALUE = '6';
export const TIME_LIMITS = JSON.parse(readFileSync(new URL('../read-data/time-limits.json', import.meta.url), 'utf8'));

/** How many connections this process may hold to one database: the login's own CONNECTION LIMIT or `most_connections`, the
 * smaller; `most_connections` when the login sets none. */
export const capOf = (connectionLimit, limits = TIME_LIMITS) =>
  (Number.isInteger(connectionLimit) && connectionLimit > 0 ? Math.min(connectionLimit, limits.most_connections) : limits.most_connections);

// The server's SQLSTATE for a connection it refuses because the login or the server is full (too many connections).
const FULL = '53300';
// The words of a request the engine cancelled before a connection came for it.
const cancelledBeforeConnection = () => new Error('the call was cancelled before a connection came for it: nothing of it ran.');

/**
 * The connections one session keeps for its one login: at most `cap` open, every request served in the order it came, each
 * idle connection closed after `idleCloseMs`. A refusal for a full login or server pauses all opening (`fullWaitFirstMs`,
 * doubling up to `fullWaitMostMs`) while the requests keep waiting. `open` makes a connected client (a test hands its own);
 * `limitOf` reads the login's own limit on each connection that opens before it is known; `most` is the declared maximum
 * (time-limits.json `most_connections`), which a cold pool may open at once when requests queue.
 */
export function keptConnections(open, { idleCloseMs = TIME_LIMITS.kept_idle_close_ms, limitOf = readLimit,
  fullWaitFirstMs = TIME_LIMITS.full_wait_first_ms, fullWaitMostMs = TIME_LIMITS.full_wait_most_ms, onEmpty = () => {},
  budget = unlimited, most = TIME_LIMITS.most_connections } = {}) {
  const idle = [];
  const waiting = [];
  let opened = 0;
  let cap;
  let pausedUntil = 0;
  let fullWait = fullWaitFirstMs;
  // The requests a connection is being opened for now; one already settled (its time ended, or `prime`'s) is a spare: the
  // connection it brings serves the next request waiting, so no request opens another for itself while one is coming.
  const opening = new Set();
  const spares = () => { let n = 0; for (const request of opening) if (request.settled) n += 1; return n; };
  // Until a connection says the login's limit, up to `most` open at once for the requests that queue; then up to `cap`.
  // The process's whole budget (`connectionBudget`) is spent too: a slot is made by closing the longest idle connection of
  // another pool, and when every connection is in use the request waits for one to come back.
  const mayOpen = () => Date.now() >= pausedUntil && opened < (cap ?? most) && budget.room(pool);
  // Nothing open and nothing waiting: the pool's owner may let it go (`connectionPools`).
  const emptied = () => { if (opened === 0 && waiting.length === 0) onEmpty(); };
  const drop = client => {
    const at = idle.indexOf(client);
    if (at >= 0) idle.splice(at, 1);
    if (!client.broken) {
      client.broken = true;
      opened -= 1;
      budget.released();
      clearTimeout(client.idleTimer);
    }
  };
  const end = client => {
    drop(client);
    void client.end().catch(() => {});
    serveNext();
    emptied();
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
    // A connection opened before the login's smaller limit was known is closed once it has served its request.
    if (failed || client.broken || (cap !== undefined && opened > cap)) {
      end(client);
      return;
    }
    const next = waiting.shift();
    if (next) {
      settle(next, client);
      return;
    }
    client.idleSince = Date.now();
    idle.push(client);
    client.idleTimer = setTimeout(() => end(client), idleCloseMs);
    budget.idled();
  };
  // Open one connection for `request`; the request may have run out of time by the time it opens, and then it is kept.
  const openFor = async request => {
    opened += 1;
    budget.opened();
    opening.add(request);
    let client;
    try {
      client = await open();
    } catch (error) {
      opening.delete(request);
      opened -= 1;
      budget.released();
      if (error?.code === FULL) {
        // Full: nothing opens until the pause ends; the request waits first in line, under its own time. Opens refused
        // together in one round pause once; the next round's refusal doubles the pause.
        if (Date.now() >= pausedUntil) {
          pausedUntil = Date.now() + fullWait;
          setTimeout(serveNext, fullWait);
          fullWait = Math.min(fullWait * 2, fullWaitMostMs);
        }
        if (!request.settled) waiting.unshift(request);
      } else {
        refuse(request, error);
      }
      serveNext();
      emptied();
      return;
    }
    fullWait = fullWaitFirstMs;
    // An idle connection the server closes emits its error here, not under a request: it is dropped, never thrown.
    client.on('error', () => { drop(client); serveNext(); });
    client.on('end', () => { drop(client); serveNext(); });
    if (cap === undefined) {
      try {
        const limit = await limitOf(client);
        cap ??= capOf(limit, { most_connections: most });
      } catch (error) {
        opening.delete(request);
        end(client);
        refuse(request, error);
        return;
      }
    }
    opening.delete(request);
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
      } else if (waiting.length > spares() && mayOpen()) {
        void openFor(waiting.shift());
      } else {
        return;
      }
    }
  }
  /** A connection for one request, waiting its turn for at most `withinMs` (what is left of its run); `signal` is the
   * engine's cancel of the request, which takes it out of the line. */
  const take = (withinMs = Infinity, { signal } = {}) => new Promise((resolve, reject) => {
    const request = { resolve, reject, settled: false };
    const leave = error => {
      const at = waiting.indexOf(request);
      if (at >= 0) waiting.splice(at, 1);
      setImmediate(emptied);
      refuse(request, error);
    };
    if (signal?.aborted) {
      reject(cancelledBeforeConnection());
      return;
    }
    signal?.addEventListener('abort', () => leave(cancelledBeforeConnection()), { once: true });
    if (Number.isFinite(withinMs)) {
      request.timer = setTimeout(() => leave(new Error(`no connection to this database came free within the run's ${withinMs} ms: the login's connections here (${cap ?? most} at most) were all in use or the server was full; nothing was run.`)), withinMs);
    }
    waiting.push(request);
    serveNext();
  });
  const closeAll = async () => {
    const all = idle.splice(0);
    for (const client of all) drop(client);
    await Promise.all(all.map(client => client.end().catch(() => {})));
  };
  /** Open one connection now and keep it idle, when none is open or asked for; a failed open is dropped, never thrown. Its
   * request is a spare (settled from the start), so the first call waits for it instead of opening another. */
  const prime = () => {
    if (opened > 0 || waiting.length > 0) return;
    void openFor({ resolve() {}, reject() {}, settled: true });
  };
  const pool = { take, giveBack, closeAll, prime, serve: serveNext, oldestIdle: () => idle.reduce((oldest, client) => (!oldest || client.idleSince < oldest.idleSince ? client : oldest), undefined), endIdle: end, open: () => opened, idle: () => idle.length, waiting: () => waiting.length, cap: () => cap,
    paused: () => Date.now() < pausedUntil };
  budget.join(pool);
  return pool;
}

/** No limit across pools: one pool alone (a test's, or a caller that keeps one login). */
const unlimited = { room: () => true, opened() {}, released() {}, join() {}, leave() {}, idled() {} };

/**
 * What one process may hold across all its pools: at most `most` connections in all (read-data/time-limits.json
 * `most_connections_in_all`). Each pool is capped to one database already; this caps their sum, because one process serves
 * every database whose login may reach the same hosts, and 31 databases at 2 each held 62 idle backends of Elestio's 140
 * at 11:08 AM CST Dec 4 2026. A pool that needs a slot when the budget is spent closes the longest idle connection of
 * another pool; with none idle it waits, and any connection that closes or is given back serves the pools that wait.
 */
export function connectionBudget(most = TIME_LIMITS.most_connections_in_all) {
  const pools = new Set();
  let used = 0;
  const serveAll = () => queueMicrotask(() => { for (const other of [...pools]) other.serve(); });
  return {
    join: pool => { pools.add(pool); },
    leave: pool => { pools.delete(pool); },
    opened: () => { used += 1; },
    released: () => { used -= 1; serveAll(); },
    idled: serveAll,
    room: pool => {
      if (used < most) return true;
      let oldest;
      for (const other of pools) {
        if (other === pool) continue;
        const candidate = other.oldestIdle();
        if (candidate && (!oldest || candidate.idleSince < oldest.client.idleSince)) oldest = { client: candidate, other };
      }
      if (!oldest) return false;
      oldest.other.endIdle(oldest.client);
      return used < most;
    },
    used: () => used,
    size: () => pools.size,
  };
}

/**
 * One pool per connection value and requested TLS mode (`keptConnections`), keyed by their BLAKE3: a verified call cannot
 * reuse a weaker connection. A pool that empties (its last connection closed, no request waiting) is
 * dropped with its value. `open` makes a connected client for a value (a test hands its own).
 */
export function connectionPools(open = openClient, options = {}) {
  const pools = new Map();
  const budget = options.budget ?? connectionBudget();
  const of = (connection, tls = undefined) => {
    const mode = tlsModeOf(tls);
    const key = Buffer.from(blake3(Buffer.from(JSON.stringify([connection, mode ?? null]), 'utf8'))).toString('hex');
    let pool = pools.get(key);
    if (!pool) {
      pool = keptConnections(() => open(connection, undefined, mode), { ...options, budget, onEmpty: () => { if (pools.get(key) === pool) { pools.delete(key); budget.leave(pool); } } });
      pools.set(key, pool);
    }
    return pool;
  };
  const closeAll = async () => {
    const all = [...pools.values()];
    pools.clear();
    await Promise.all(all.map(pool => pool.closeAll()));
  };
  return { of, closeAll, size: () => pools.size, keys: () => [...pools.keys()] };
}

/** The login's own CONNECTION LIMIT, as the server keeps it (-1 when it sets none). */
async function readLimit(client) {
  const { rows: [row] } = await runOne(client, 'SELECT rolconnlimit AS n FROM pg_catalog.pg_roles WHERE rolname = current_user');
  return row?.n;
}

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

/** The values the session was started with: its connection on descriptor 3, read when the process starts, and a recipe's role
 * connection (4) and held value (6), each read only when a call that hands none names it. */
export const startedValues = () => {
  const connection = reading(Number(CONNECTION))();
  const role = reading(Number(ROLE_CONNECTION));
  const value = reading(Number(HELD_VALUE));
  const names = (input, field) => typeof input?.[field] === 'string' && input[field] !== '';
  return {
    connection,
    roleConnection: input => (names(input, 'role_credential_name') ? role() : ''),
    heldValue: input => (names(input, 'value_credential_name') ? value() : ''),
  };
};

/** The values a call runs on: each one it was handed (`_meta.held`, by descriptor), else the session's own (`started`). */
export const handedValues = (meta, input = {}, started = { connection: '', roleConnection: () => '', heldValue: () => '' }) => {
  const held = meta?.held ?? {};
  const text = descriptor => (typeof held[descriptor] === 'string' ? held[descriptor] : '');
  return { connection: text(CONNECTION) || started.connection, roleConnection: text(ROLE_CONNECTION) || started.roleConnection(input),
    heldValue: text(HELD_VALUE) || started.heldValue(input), ticket: typeof meta?.tickets?.[TICKET] === 'string' ? meta.tickets[TICKET] : '' };
};

/** One request, as a run of the tool: run on a kept connection of its own connection's pool. It waits for that connection
 * for what is left of its run (`runLeftOf`), and its statements' own time (`timeLimit`, run-sql.mjs timeLimitOf) starts when
 * the connection is handed to it, never past the run's end. A database refusal keeps the connection (runSql rolled its
 * transaction back); any other failure drops it. `watched` is the request's watch (`cancelling`): `signal` takes a request
 * still waiting out of the line, and `lentTo(client)` is told each connection the request takes, so a cancel can reach its
 * statement; it throws when the request was cancelled before its connection came, and then nothing of it runs.
 * `runLeft(usedMs)` is the run's time left (a test hands its own). */
export async function answerCall(pools, input, meta = {}, started = undefined, { lentTo = () => {}, signal } = {}, runLeft = runLeftOf) {
  const arrived = Date.now();
  let failed = false;
  const lent = async (connection, timeLimit, _fallbackName, tls) => {
    const kept = pools.of(connection, tls);
    const client = await kept.take(runLeft(Date.now() - arrived), { signal });
    try {
      lentTo(client);
    } catch (error) {
      kept.giveBack(client, false);
      throw error;
    }
    const statementsMs = Math.min(timeLimit, runLeft(Date.now() - arrived));
    try {
      if (statementsMs <= 0) throw new Error('This run has no time left to send a statement.');
      await endStatementsBy(client, statementsMs);
    } catch (error) {
      kept.giveBack(client, statementsMs > 0);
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
  const { connection, roleConnection, heldValue, ticket } = handedValues(meta, input, started);
  if (!connection) throw new Error('no connection came with this call or this session: the engine hands each call its database\'s connection. No connection was opened.');
  const cause = meta.cause ?? undefined;
  // The request's own time: none of it was used before it came (runSql's usedMs is a one-run process's age).
  return runSql({ connection, roleConnection, ticket, heldValue, input, cause, usedMs: 0, connect: lent });
}

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);

/**
 * The requests running now, by their MCP id, and the cancel of one (MCP `notifications/cancelled` {requestId}), which the
 * engine sends when nothing waits for a call any more: its caller went away or its time ended (trillion-rust sessions.rs
 * `Caller::cancel`). A request still waiting for a connection leaves the line and never runs; one whose statement runs has it cancelled by the
 * server (pg_cancel_backend from a connection of its own, the same login: a login may cancel its own backends), so it
 * answers the database's "canceling statement due to user request" and its transaction is rolled back. Why: Dec 4 2026,
 * 2:27-2:42 AM CST on Elestio, four copies of one jsonb batch statement ran on about 885 s at about 370 MB each after
 * their callers had gone, and the computer ran out of memory.
 */
export function cancelling(open = openClient) {
  const running = new Map();
  const watch = (id, connection, tls = undefined) => {
    const entry = { connection, tls, client: undefined, cancelled: false, stop: new AbortController() };
    running.set(id, entry);
    return {
      signal: entry.stop.signal,
      lentTo: client => {
        if (entry.cancelled) throw cancelledBeforeConnection();
        entry.client = client;
      },
      done: () => running.delete(id),
    };
  };
  const cancel = async requestId => {
    const entry = running.get(requestId);
    if (!entry || entry.cancelled) return false;
    entry.cancelled = true;
    entry.stop.abort();
    const pid = entry.client?.processID;
    if (!pid || !entry.connection) return true;
    let canceller;
    try {
      canceller = await open(entry.connection, undefined, entry.tls);
      await runOne(canceller, 'SELECT pg_cancel_backend($1)', [pid]);
    } catch {
      // The statement still ends by its own time (endStatementsBy); a cancel that could not be sent changes nothing else.
    } finally {
      await canceller?.end().catch(() => {});
    }
    return true;
  };
  return { watch, cancel, running: () => running.size };
}
// The answer is the call's structuredContent, which the engine reads (served_runs.rs) and wf reads (run_here.rs); its text
// says so in a line, so one answer is not sent twice and fits the message limit (Dec 3 2026, sql-big-replies: the whole answer
// in both made a reply 2-3 times its rows).
const resultOf = answer => ({ content: [{ type: 'text', text: `${answer?.row_count ?? 0} rows; the answer is in structuredContent` }],
  structuredContent: answer, isError: false });

/** The session: answers each line of standard input until it closes or no call comes for `kept_idle_end_ms`. Calls are
 * answered as they finish, each under its own id. */
async function serve() {
  const pools = connectionPools();
  const calls = cancelling();
  const started = startedValues();
  if (started.connection) pools.of(started.connection).prime();
  let busy = 0;
  let idleTimer;
  const end = async () => {
    await pools.closeAll();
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
    if (message?.method === 'notifications/cancelled') {
      void calls.cancel(message.params?.requestId);
      return;
    }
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
    const meta = params._meta ?? {};
    const watched = calls.watch(id, handedValues(meta, input, started).connection, input.tls);
    answerCall(pools, input, meta, started, watched)
      .then(answer => send({ jsonrpc: '2.0', id, result: resultOf(answer) }))
      .catch(error => {
        // The call's own values are taken out of its words: this process keeps no list of them.
        const { connection, roleConnection, heldValue, ticket } = handedValues(meta, input, started);
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: sayWithout(error, connection, roleConnection, heldValue, ticket) }], isError: true } });
      })
      .finally(() => { watched.done(); busy -= 1; waitIdle(); });
  });
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  void serve();
}
