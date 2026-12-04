/**
 * notice-when-something-shows-up/do-work/mechanisms/row-changes.mjs
 *
 * Purpose
 *   One waiting mechanism: wait for rows to change in a Postgres database, and
 *   tell each read's new changes once, as one range. The database keeps its own
 *   changes in a change table that one trigger function writes in the same
 *   transaction as the change (the database's own setup makes both; this leaf
 *   only reads), each with its place (txid, position): the change table is the
 *   queue, and Postgres keeps it. A NOTIFY on the table's channel only wakes this
 *   leaf early; it also reads again every look_again_seconds, so a notice lost
 *   while nothing listened costs nothing.
 *
 * Non-negotiable invariants
 *   - One read tells one fact, however many changes it finds: `after` (the kept
 *     place before this read, "txid:position", exclusive; "" for none), `through`
 *     (the newest change below the horizon, inclusive), `count` (how many changes
 *     lie between, as text), `changes_in` (the change table setting, named so a router
 *     that passes the fact on names no table of its own) and `read_with`
 *     (the vault name the waiter reads with, the one tool:run-sql-in-my-database
 *     takes), with `where` as the waiter names its source. The fact carries no row:
 *     workflow:route-each-row-change reads the range's rows from `changes_in` with
 *     `read_with`, page by page. Dec 1 2026: one fact per change filled the engine's
 *     owed facts on Elestio (owed_full) in a burst; a range of 200,000 changes is
 *     one fact.
 *   - Nothing is skipped and nothing is told twice. A read counts and bounds only
 *     the changes whose transaction is older than every transaction still running
 *     in this database (txid < the horizon, horizonSql), so a change committed later
 *     can never sort before one already passed; the count and the newest change
 *     are read in one statement against one horizon. The kept place is the
 *     `through` of the last range the engine accepted, kept only after it accepted
 *     it: a refused range is read again, with any change made since, from the same
 *     place.
 *   - A reader with no kept place starts from now: its first read keeps the
 *     newest change already committed below the horizon as its place, tells
 *     nothing before it, and keeps that place at once, so a crash before its
 *     first change does not replay the table either. Nov 20 2026, 2:15 PM
 *     CST: a reader first switched on for the person's own database on the
 *     always-on computer told all 189 old changes, and 122 owed causes were let
 *     go, the one it was switched on for among them. from_the_start (a
 *     setting) tells the whole table instead, for a reader that must see every
 *     change ever made.
 *   - The horizon is this database's own. The server's (pg_snapshot_xmin) waits
 *     for transactions in every database on it, and a transaction in another
 *     database can never write this one's change table: Nov 20 2026, 7:29:55 to
 *     7:41 and again from 7:58 AM CST, one session idle in a transaction on
 *     another database held every row change on the Mac back. A running
 *     transaction is left out of the horizon only when pg_locks and
 *     pg_stat_activity (both readable by any login) show its session connected
 *     to another database; any it cannot place (a prepared transaction, one
 *     that ended while it looked) still holds the horizon.
 *   - Each range is told under its own event key, <database>:<through txid>:<through position>,
 *     so telling it again is one fact to the engine. A replay's range names where it
 *     starts too (rangeKey), so a replay is never taken for the live range that ends
 *     at the same change.
 *   - It names no table of the person's: the change table and channel are
 *     settings (row_changes by default), and each changed row names its own table.
 *   - It never writes to the database. Its login needs to read the change table. Its kept place is not part of the
 *     database it watches: the carrier keeps it (do-work/tell-the-engine.mjs), in the computer's kept folder, or, when the
 *     run names places_in, in that database's kept_waiter_places table (do-work/kept-places.mjs). places_in may name the
 *     database this waiter watches: that table has no tell_row_change trigger (a table with one is refused), so keeping a
 *     place is never itself a change this waiter tells.
 *   - A range has no per-change comparison: a legacy comparison (parity, durable or not) compares facts change by
 *     change, and is refused at start (postgres-logical-replication.mjs tells changes one by one). Dec 2 2026, 3:5x PM
 *     CST: a range waiter on the Elestio computer kept a non-durable parity input from the Dec 1 cutover;
 *     every range it told was refused by the comparison ("A watcher comparison fact needs a source and its stable
 *     change key"), its place never moved past 1191274:57156 and its session crashed 23 times without one word that
 *     said why. Refused at start, the wake's failed start says it.
 *     This leaf is one way a Postgres database tells its changes, one transport
 *     among many: nothing shared names it, and another store tells its changes
 *     its own way (workflow:tell-me-when-something-changes).
 *   - The waiter tells ranges to the engine. The router reads each range and chooses what follows each change. Each
 *     pass that tells a range reports how many changes it held and where it ends.
 *   - Changes held back are told, once: committed changes that wait behind one
 *     transaction still running in this database for held_back_seconds are
 *     told as the waiter's trouble
 *     (handlers.onTrouble), naming the holding session's pid and database when
 *     this login may see them. Nov 20 2026, 7:29:55 to 7:41 AM CST: one session
 *     left idle in a transaction on another database (pid 415254) held every
 *     row change on the Mac back for 11 minutes, and nothing said so.
 *
 * Settings (mechanism_settings)
 *   connection_fd       the descriptor holding the connection string (default 4; a waiter that names its own credential_name reads it from the descriptor the run gave it instead)
 *   table, channel      the change table and its NOTIFY channel (row_changes)
 *   look_again_seconds  the longest wait between reads (default 30)
 *   from_the_start      true to tell every change already in the table when
 *                       there is no kept place (default false: start from now)
 *   replay_from         an ISO time: tell again, as one range, every change committed at or after it, from the change
 *                       before the first one (the kept place is neither used nor moved). Remove the setting once the replay
 *                       is done.
 *   replay_after        "txid:position": tell again, as one range, every change after that place
 *   replay_through      "txid:position": with replay_after, end at this change, inclusive; tell no range
 *                       until this end is visible below the horizon
 *   dry_run             with a replay setting: count the replay's changes per table and tell nothing
 *   held_back_seconds   how long committed changes may wait behind a running
 *                       transaction before that is told (default 120: longer
 *                       than the one minute after which the server ends a
 *                       session idle in a transaction, held_database's
 *                       idle_in_transaction_session_timeout, so a hold the server
 *                       ends itself is never told)
 */
import { readGivenCredential } from "./given-credential.mjs";
import { clientOptions, connectWithPg } from "./postgres-connection.mjs";

// How a connection is opened through the run's proxy is postgres-connection.mjs's; clientOptions is said on here too, where
// due-time.mjs and source-rows.mjs have always read it.
export { clientOptions };

export const MECHANISM_REF = "package::notice-when-something-shows-up::mechanism::row-changes";
const NAME = /^[a-z_][a-z0-9_]*$/;
const HELD_BACK_LOOK_LIMIT = 64;
// The most changes one live read tells as a range. The read walks the (txid, position) index from the place and stops here,
// so a poll reads at most this many index entries, whatever the place (Dec 4 2026: unbounded, a null or old place made every
// poll count the whole change table, 13,036 full reads a day of trillion_x_pursuits_for_who_runs_it.row_changes). A full
// range is read again at once, so a backlog is told as several ranges in order with no wait between them.
export const RANGE_LIMIT = 4096;
const REPLAY_PLACE = /^(\d+):(\d+)$/;
const XID_MAX = 2n ** 64n - 1n;
const POSITION_MAX = 2n ** 63n - 1n;

export function describeMechanism() {
  return {
    mechanism_ref: MECHANISM_REF,
    detail_fields: ["where", "after", "through", "count", "changes_in", "read_with"],
    conditions: ["became-reachable"],
  };
}

export function readSettings(settings = {}) {
  const number = (value, fallback) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
  const table = typeof settings.table === "string" && NAME.test(settings.table) ? settings.table : "row_changes";
  const channel = typeof settings.channel === "string" && NAME.test(settings.channel) ? settings.channel : table;
  const replayFrom = typeof settings.replay_from === "string" && !Number.isNaN(Date.parse(settings.replay_from)) ? settings.replay_from : null;
  let replayAfter = typeof settings.replay_after === "string" && REPLAY_PLACE.test(settings.replay_after) ? settings.replay_after : null;
  let replayThrough = settings.replay_through ?? null;
  if (replayThrough !== null) {
    const end = typeof replayThrough === "string" && REPLAY_PLACE.exec(replayThrough);
    if (!replayAfter || settings.replay_from != null || !end) {
      throw new Error("replay_through needs its own txid:position and a replay_after, without replay_from");
    }
    const start = REPLAY_PLACE.exec(replayAfter);
    const [startTxid, startPosition] = start.slice(1).map(BigInt);
    const [endTxid, endPosition] = end.slice(1).map(BigInt);
    if (startTxid > XID_MAX || endTxid > XID_MAX || startPosition > POSITION_MAX || endPosition > POSITION_MAX) {
      throw new Error("replay_after and replay_through must fit PostgreSQL xid8 and bigint");
    }
    if (endTxid < startTxid || (endTxid === startTxid && endPosition <= startPosition)) {
      throw new Error("replay_through must be after replay_after");
    }
    replayAfter = `${startTxid}:${startPosition}`;
    replayThrough = `${endTxid}:${endPosition}`;
  }
  return {
    connection_fd: number(settings.connection_fd, 4),
    table,
    channel,
    look_again_ms: number(settings.look_again_seconds, 30) * 1000,
    held_back_ms: number(settings.held_back_seconds, 120) * 1000,
    from_the_start: settings.from_the_start === true,
    replay_from: replayFrom,
    replay_after: replayAfter,
    replay_through: replayThrough,
    dry_run: settings.dry_run === true,
  };
}

/** The read that says whether committed changes wait behind a transaction running in this database: the horizon, a
 *  bounded count of changes at or after it, and the session holding it (pg_locks names its pid to any login; its state and
 *  start only when this login may see them). */
export const heldBackSql = (table) => `WITH h AS (SELECT ${horizonSql} AS horizon)
SELECT (SELECT horizon::text FROM h) AS xmin,
  (SELECT count(*) FROM (
     SELECT 1 FROM ${table} c WHERE c.txid >= (SELECT horizon FROM h)
     ORDER BY c.txid, c.position LIMIT ${HELD_BACK_LOOK_LIMIT}
   ) pending)::int AS waiting,
  current_database() AS database,
  (SELECT json_build_object('pid', a.pid, 'database', a.datname, 'state', a.state, 'since', a.xact_start)
     FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
     WHERE l.locktype = 'transactionid' AND l.mode = 'ExclusiveLock' AND l.granted
       AND l.transactionid::text::bigint = ((SELECT horizon FROM h)::text::bigint % 4294967296) LIMIT 1) AS holder`;

/** Who holds changes back, in words: the session's pid, database, state and since when, as far as they can be seen. */
export function heldBackWords({ waiting, database, holder }, heldMs) {
  const minutes = Math.max(1, Math.round(heldMs / 60000));
  const seen = [holder?.state, holder?.since ? `since ${new Date(holder.since).toISOString()}` : null].filter(Boolean).join(' ');
  const who = holder?.pid
    ? `session ${holder.pid} on ${holder.database ?? 'a database this login may not name'}${seen ? ` (${seen})` : ''}`
    : 'a session this login may not see';
  const changes = waiting === 1 ? '1 committed change has'
    : `${waiting >= HELD_BACK_LOOK_LIMIT ? 'At least ' : ''}${waiting} committed changes have`;
  return `${changes} waited in ${database} for ${minutes} min behind a transaction still running: ${who}. They are told once that transaction ends (pg_terminate_backend on its pid ends it).`;
}

/** The oldest transaction still running in this database, as of this statement's snapshot (the snapshot's xmax when none
 *  is): every running transaction ID in the snapshot but those whose session pg_locks and pg_stat_activity place in
 *  another database. A transaction ID is 32 bits in pg_locks and 64 in the snapshot, so they meet modulo 2^32. */
export const horizonSql = `coalesce((SELECT min(x) FROM pg_snapshot_xip(pg_current_snapshot()) x
    WHERE (x::text::bigint % 4294967296) NOT IN (SELECT l.transactionid::text::bigint FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'transactionid' AND l.mode = 'ExclusiveLock' AND l.granted AND a.datname IS NOT NULL AND a.datname <> current_database())),
  pg_snapshot_xmax(pg_current_snapshot()))`;

/** The place a reader with no kept place starts from: the newest change already committed below the horizon (none when the
 *  table holds none yet). */
// Qualify the sort columns: unqualified output names here refer to text, which sorts 10 before 9.
export const nowSql = (table) => `SELECT txid::text AS txid, position::text AS position FROM ${table} c
  WHERE txid < ${horizonSql} ORDER BY c.txid DESC, c.position DESC LIMIT 1`;

/** The first change committed at or after a replay time ($1), the change a replay tells first. */
export const firstSinceSql = (table) => `SELECT txid::text AS txid, position::text AS position FROM ${table} c
  WHERE txid < ${horizonSql} AND at >= $1::timestamptz ORDER BY c.txid, c.position LIMIT 1`;

/** The change just before a place ($1 txid, $2 position), or none: a replay reads from there, so that place is told too. */
export const beforeSql = (table) => `SELECT txid::text AS txid, position::text AS position FROM ${table} c
  WHERE txid < ${horizonSql} AND (txid, position) < ($1::xid8, $2::bigint) ORDER BY c.txid DESC, c.position DESC LIMIT 1`;

/** The place a replay starts after: the change before the first one at or after `replay_from`. With none at or after it,
 *  the newest change (nothing to replay); with no change before it, null (read from the table's start). */
async function replayStart(client, own) {
  const first = (await client.query(firstSinceSql(own.table), [own.replay_from])).rows?.[0];
  if (!first) {
    const newest = (await client.query(nowSql(own.table))).rows?.[0];
    return { after: newest ? { txid: newest.txid, position: newest.position } : null };
  }
  const before = (await client.query(beforeSql(own.table), [first.txid, first.position])).rows?.[0];
  return { after: before ? { txid: before.txid, position: before.position } : null };
}

/** The changes after a place ($1 txid, $2 position; null for the table's start). */
const afterPlaceSql = `(c.txid, c.position) > (coalesce($1::xid8, '0'::xid8), coalesce($2::bigint, 0))`;
const throughPlaceSql = " AND (c.txid, c.position) <= ($3::xid8, $4::bigint)";

/** One read's range: the first changes after the place and below the horizon (at most `limit` of them when one is given:
 *  the live read gives RANGE_LIMIT), their count and the last of them (no row when there are none). The changes are one
 *  index walk from the place (the CTE is read once), so the count is exactly the changes up to that last one. A replay reads
 *  its whole window, as it always has. */
export const rangeSql = (table, bounded = false, limit = null) => `WITH h AS (SELECT ${horizonSql} AS horizon),
w AS (SELECT c.txid, c.position FROM ${table} c WHERE c.txid < (SELECT horizon FROM h) AND ${afterPlaceSql}${bounded ? throughPlaceSql : ""}
  ORDER BY c.txid, c.position${limit === null ? "" : ` LIMIT ${Number(limit)}`})
SELECT (SELECT count(*) FROM w)::text AS count,
  newest.txid::text AS txid, newest.position::text AS position, current_database() AS database
FROM (SELECT w.txid, w.position FROM w ORDER BY w.txid DESC, w.position DESC LIMIT 1) newest`;

/** A dry run's count: the changes after a place and below the horizon, per table, read and told nowhere. */
export const countSinceSql = (table, bounded = false) => `SELECT c.table_name, count(*)::int AS changes FROM ${table} c
  WHERE c.txid < ${horizonSql} AND ${afterPlaceSql}${bounded ? throughPlaceSql : ""}
  GROUP BY c.table_name ORDER BY c.table_name`;

const placeOf = ({ txid, position }) => ({ txid, position });
/** A place as the fact says it: "txid:position", or "" for the table's start. */
export const placeText = (place) => place ? `${place.txid}:${place.position}` : "";

/** The event key of a range: its database and the change it ends at; a replay's names where it starts too. */
export const rangeKey = (database, through, { replay = false, after = null } = {}) =>
  `${database}:${through.txid}:${through.position}${replay ? `:after:${placeText(after) || "start"}` : ""}`;

/** The range after `after` ({txid, position} or null), or null when no change waits: {count, through, database}. */
function rangeParams(after, through) {
  const params = [after?.txid ?? null, after?.position ?? null];
  if (through) params.push(through.txid, through.position);
  return params;
}

async function readRange(client, table, after, through = null, limit = null) {
  const row = (await client.query(rangeSql(table, through !== null, limit), rangeParams(after, through))).rows?.[0];
  return row ? { count: Number(row.count), through: placeOf(row), database: row.database } : null;
}

/** The transition one range is told as: the place it starts after, the change it ends at, how many it holds, and where a
 *  reader reads them (the change table and the waiter's own credential). */
function rangeTransition(range, after, state, { own, readWith, replay = false }) {
  return {
    condition: "became-reachable",
    observed_identity: { where: range.database },
    event_key: rangeKey(range.database, range.through, { replay, after }),
    state,
    detail: {
      where: range.database, after: placeText(after), through: placeText(range.through), count: String(range.count),
      changes_in: own.table, read_with: readWith ?? null,
    },
  };
}

/** A replay: one range through its specified end or the newest change, with the waiter's live place unmoved; with
 *  dry_run, only visible changes are counted per table. */
async function replayRange(client, own, state, { onTransition, readWith }) {
  const resume = own.replay_after && REPLAY_PLACE.exec(own.replay_after);
  const after = resume ? { txid: resume[1], position: resume[2] }
    : own.replay_from ? (await replayStart(client, own)).after : state.after;
  const end = own.replay_through && REPLAY_PLACE.exec(own.replay_through);
  const through = end ? { txid: end[1], position: end[2] } : null;
  if (own.dry_run) {
    const { rows } = await client.query(countSinceSql(own.table, through !== null), rangeParams(after, through));
    return { dry_run: true, from: placeText(after), changes: Object.fromEntries(rows.map(row => [row.table_name, row.changes])) };
  }
  const range = await readRange(client, own.table, after, through);
  if (through && placeText(range?.through) !== placeText(through)) {
    throw new Error(`replay_through ${placeText(through)} is not visible in the change table below the horizon`);
  }
  if (!range) return { from: placeText(after), through: placeText(after), changes: 0, stopped: "caught-up" };
  const told = await onTransition(rangeTransition(range, after, state, { own, readWith, replay: true }));
  return { from: placeText(after), through: placeText(range.through), changes: range.count, stopped: told === false ? "refused" : "caught-up" };
}

/** A connection that is refused, or a read that fails while the waiter watches, is a crash, not the end of the waiter: the
 *  caller exits non-zero so the supervisor restarts it with backoff. A clean return from watchForTransitions means only
 *  that the waiter is done (its signal ended). Nov 20 2026, 4:24:35 PM CST: a proxy answering 502 made the one waiter that
 *  watched the person's own pursuit database return cleanly, the process exited 0, and no row change was told after that. */
export function crashed(error, why) {
  const failure = new Error(`${why}: ${error?.message ?? error}`, { cause: error });
  failure.crash = true;
  failure.reason = "connection-failed";
  return failure;
}

/** One look at whether changes wait behind a running transaction; told once per horizon after held_back_ms. A look that
 *  fails changes nothing: the changes are read as before, and the next look tries again. */
async function lookForHeldBack(client, own, held, handlers) {
  const now = (handlers.now ?? Date.now)();
  let found;
  try {
    found = (await client.query(heldBackSql(own.table))).rows?.[0];
  } catch {
    return held;
  }
  if (!found || !(found.waiting > 0)) return null;
  const same = held?.xmin === found.xmin ? held : { xmin: found.xmin, since: now, told: false };
  if (same.told || now - same.since < own.held_back_ms) return same;
  const told = await handlers.onTrouble?.({
    event_key: `${found.database}:held-back:${found.xmin}`,
    cause: 'row-changes-held-back',
    said: heldBackWords(found, now - same.since),
  });
  return { ...same, told: told !== false };
}

/**
 * Wait for row changes and tell each read's new changes once, as one range.
 * @param {object} settings the descriptor row's mechanism_settings
 * @param {object} handlers onTransition, onTrouble, signal, state (last kept {after}), keepState, where (the vault name its
 *   facts name), credentialName (the vault name it reads with, told as read_with), say, and for tests: connect,
 *   connection, now
 */
export async function watchForTransitions(settings, handlers) {
  const own = readSettings(settings);
  const signal = handlers.signal;
  const keepState = handlers.keepState ?? (async () => {});
  if (handlers.parityCapture || handlers.durableParityCapture) {
    throw new Error("A row-changes waiter tells ranges, which have no per-change comparison; switch it on without parity, or compare with postgres-logical-replication.mjs.");
  }
  const connection = handlers.connection ?? readGivenCredential(handlers, own.connection_fd);
  let client;
  try {
    client = await (handlers.connect ?? connectWithPg)(connection);
  } catch (error) {
    throw crashed(error, `row-changes could not connect to ${own.table}`);
  }
  let state = handlers.state?.after !== undefined ? handlers.state : { after: null };
  const say = handlers.say ?? ((line) => console.error(line));
  const where = handlers.where ?? null;
  const readWith = handlers.credentialName ?? null;
  // Whether a NOTIFY came since the last read began: a change committed while a range was told is read at once, not at the
  // next look_again.
  let notified = false;
  let wake = () => {};
  // The horizon changes wait behind, since when, and whether that hold was told.
  let held = null;
  client.on?.("notification", (message) => { if (message.channel === own.channel) { notified = true; wake(); } });
  try {
    await client.query(`LISTEN ${own.channel}`);
    const replayFrom = own.replay_from !== null && own.replay_from !== state.replayed_from;
    if (replayFrom || own.replay_after !== null || own.dry_run) {
      // Register the historical range in the durable keeper before touching the log.
      // A replay tells its own range and leaves the normal live place intact.
      state = { ...state, retention: { replay_from: own.replay_from, replay_after: own.replay_after } };
      await keepState(state);
      const result = await replayRange(client, own, state, { onTransition: handlers.onTransition, readWith });
      if (replayFrom && own.replay_after === null && result.stopped === "caught-up") {
        state = { ...state, replayed_from: own.replay_from };
      }
      return result;
    }
    if ("retention" in state) {
      const { retention, ...live } = state;
      state = live;
      await keepState(state);
    }
    if (state.after === null && !own.from_the_start) {
      const newest = (await client.query(nowSql(own.table))).rows?.[0];
      if (newest) {
        state = { ...state, after: placeOf(newest) };
        await keepState(state);
      }
    }
    while (!signal?.aborted) {
      notified = false;
      const range = await readRange(client, own.table, state.after, null, RANGE_LIMIT);
      if (range && !signal?.aborted) {
        const next = { ...state, after: range.through };
        const told = await handlers.onTransition(rangeTransition(range, state.after, next, { own, readWith }));
        if (told !== false) {
          state = next;
          say(JSON.stringify({ "row-changes": where, told: range.count, through: placeText(range.through) }));
        }
      }
      if (signal?.aborted) return;
      held = await lookForHeldBack(client, own, held, handlers);
      if (notified || (range && range.count >= RANGE_LIMIT)) continue;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, own.look_again_ms);
        wake = () => { clearTimeout(timer); resolve(); };
        signal?.addEventListener("abort", wake, { once: true });
      });
      wake = () => {};
    }
  } catch (error) {
    if (signal?.aborted) return;
    throw crashed(error, `row-changes lost ${own.table}`);
  } finally {
    await keepState(state).catch(() => {});
    await client.end?.().catch?.(() => {});
  }
}
