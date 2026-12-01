/**
 * notice-when-something-shows-up/do-work/mechanisms/row-changes.mjs
 *
 * Purpose
 *   One waiting mechanism: wait for rows to change in a Postgres database, and
 *   report each change once. The database keeps its own changes in a change
 *   table that one trigger function writes in the same transaction as the change
 *   (the database's own setup makes both; this leaf only reads). A NOTIFY on the
 *   table's channel only wakes this leaf early; it also reads again every
 *   look_again_seconds, so a notice lost while nothing listened costs nothing.
 *
 * Non-negotiable invariants
 *   - Nothing is skipped and nothing is told twice. Rows are read in
 *     (txid, position) order and only those whose transaction is older than
 *     every transaction still running in this database (txid < the horizon,
 *     horizonSql), so a change committed later can never sort before one
 *     already passed. The kept place is the last told (txid, position).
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
 *   - Each change is told under its own event key, <database>:<txid>:<position>,
 *     so telling it again is one fact to the engine.
 *   - It names no table of the person's: the change table and channel are
 *     settings (row_changes by default), and each change says its own table.
 *   - It never writes to the database. Its login needs to read the change table. Its kept place is not part of the
 *     database it watches: the carrier keeps it (do-work/tell-the-engine.mjs), in the computer's kept folder, or, when the
 *     run names places_in, in that database's kept_waiter_places table (do-work/kept-places.mjs). places_in may name the
 *     database this waiter watches: that table has no tell_row_change trigger (a table with one is refused), so keeping a
 *     place is never itself a change this waiter tells.
 *   - Who made each change is told as by: the change table's changed_by (a column the database fills with the login
 *     that made the change, `changed_by text DEFAULT current_user`), null for a table that keeps none.
 *   - A change carries itself: before and after as JSON text when each fits a fact
 *     field (CARRIED_BYTES), else null, so a woken run needs no reader tool; key is
 *     the change's own key in this database's words, for a run that reads more.
 *     This leaf is one way a Postgres database tells its changes, one transport
 *     among many: nothing shared names it, and another store tells its changes
 *     its own way (workflow:tell-me-when-something-changes).
 *   - The waiter tells changes to the engine. The router chooses what follows
 *     each change. Each pass reports how many changes the engine accepted.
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
 *   most_per_read       the most changes one read takes (default 500)
 *   from_the_start      true to tell every change already in the table when
 *                       there is no kept place (default false: start from now)
 *   replay_from         an ISO time: tell again every change committed at or after it, from the change before the first
 *                       one (the kept place is not used). Each is told under its usual event key, so the engine admits
 *                       only the ones it has not told. Remove the setting once the replay is done.
 *   replay_after        "txid:position": start a replay after a place reached by an earlier batch
 *   tables, batch       restrict a replay to these table names or stop after this many changes are told
 *   dry_run             count the replay per table without telling it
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
const REPLAY_PLACE = /^(\d+):(\d+)$/;
// A told fact holds at most 1,024 bytes a field (the engine's fact inbox, tools/wake/src/host-events.json); a value longer than this is left out.
export const CARRIED_BYTES = 1000;
// A change's kind in the fact's own words: the store's INSERT, UPDATE and DELETE become added, changed and removed.
export const changeOf = (op) => ({ INSERT: "added", UPDATE: "changed", DELETE: "removed" })[op] ?? String(op).toLowerCase();
export const carried = (value) => {
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return Buffer.byteLength(text) <= CARRIED_BYTES ? text : null;
};

export function describeMechanism() {
  return {
    mechanism_ref: MECHANISM_REF,
    detail_fields: ["where", "place", "change", "at", "key", "before", "after", "by"],
    conditions: ["became-reachable"],
  };
}

export function readSettings(settings = {}) {
  const number = (value, fallback) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
  const table = typeof settings.table === "string" && NAME.test(settings.table) ? settings.table : "row_changes";
  const channel = typeof settings.channel === "string" && NAME.test(settings.channel) ? settings.channel : table;
  const replayFrom = typeof settings.replay_from === "string" && !Number.isNaN(Date.parse(settings.replay_from)) ? settings.replay_from : null;
  const replayAfter = typeof settings.replay_after === "string" && REPLAY_PLACE.test(settings.replay_after) ? settings.replay_after : null;
  return {
    connection_fd: number(settings.connection_fd, 4),
    table,
    channel,
    look_again_ms: number(settings.look_again_seconds, 30) * 1000,
    most_per_read: number(settings.most_per_read, 500),
    held_back_ms: number(settings.held_back_seconds, 120) * 1000,
    from_the_start: settings.from_the_start === true,
    replay_from: replayFrom,
    replay_after: replayAfter,
    tables: Array.isArray(settings.tables) && settings.tables.length > 0 && settings.tables.every(name => typeof name === "string" && NAME.test(name))
      ? settings.tables : null,
    batch: number(settings.batch, null),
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

/** The read that takes the next changes after `after` ({txid, position} or null), oldest first. */
const afterPlaceSql = `(txid, position) > (coalesce($1::xid8, '0'::xid8), coalesce($2::bigint, 0))`;
export const readSql = (table) => `SELECT position::text AS position, txid::text AS txid, at, table_name, op, before, after, to_jsonb(c) ->> 'changed_by' AS by, to_jsonb(c) ->> 'write_tag' AS write_tag, current_database() AS database
  FROM ${table} c
  WHERE txid < ${horizonSql} AND ${afterPlaceSql}
  ORDER BY c.txid, c.position LIMIT $3`;

export const countSinceSql = (table) => `SELECT table_name, count(*)::int AS changes FROM ${table}
  WHERE txid < ${horizonSql} AND ${afterPlaceSql}
    AND ($3::text[] IS NULL OR table_name = ANY($3::text[]))
  GROUP BY table_name ORDER BY table_name`;

const placeOf = ({ txid, position }) => ({ txid, position });
const placeText = (place) => place ? `${place.txid}:${place.position}` : null;

const FINISHED_TASK_STATUS = new Set(["Done", "Broken", "Not needed"]);

function hasTaskReply(row) {
  const details = row?.details;
  return details !== null && typeof details === "object" && !Array.isArray(details)
    && Object.hasOwn(details, "told_as");
}

// Match the calendar-task trigger before limiting the fact's before and after fields.
// Still hand the change to the carrier so filtering keeps the checkpoint and parity receipt.
export function filtersUnfinishedTaskChange(place, before, after) {
  if (place !== "calendar_tasks" || (!hasTaskReply(before) && !hasTaskReply(after))) return false;
  return !hasTaskReply(after) || !FINISHED_TASK_STATUS.has(after.status) || before?.status === after.status;
}

function transitionOf(change, state) {
  const key = `${change.database}:${change.txid}:${change.position}`;
  return {
    condition: "became-reachable",
    observed_identity: { where: change.database, place: change.table_name },
    event_key: key,
    ...(change.write_tag == null ? {} : { write_tag: change.write_tag }),
    ...(filtersUnfinishedTaskChange(change.table_name, change.before, change.after) ? { filter_delivery: true } : {}),
    state,
    detail: {
      where: change.database, place: change.table_name, change: changeOf(change.op),
      at: new Date(change.at).toISOString(), key,
      before: carried(change.before), after: carried(change.after), by: change.by ?? null,
    },
  };
}

async function replayChanges(client, own, state, { onTransition, signal }) {
  const resume = own.replay_after && REPLAY_PLACE.exec(own.replay_after);
  let place = resume ? { txid: resume[1], position: resume[2] }
    : own.replay_from ? (await replayStart(client, own)).after : state.after;
  if (own.dry_run) {
    const { rows } = await client.query(countSinceSql(own.table), [place?.txid ?? null, place?.position ?? null, own.tables]);
    return { dry_run: true, from: placeText(place), changes: Object.fromEntries(rows.map(row => [row.table_name, row.changes])) };
  }
  let total = 0;
  const told = new Map();
  const result = (stopped) => ({ total, told: Object.fromEntries(told), last: placeText(place), stopped });
  while (!signal?.aborted) {
    const { rows } = await client.query(readSql(own.table), [place?.txid ?? null, place?.position ?? null, own.most_per_read]);
    for (const change of rows) {
      if (signal?.aborted) return result("aborted");
      if (own.tables === null || own.tables.includes(change.table_name)) {
        const transition = transitionOf(change, state);
        if (await onTransition(transition) === false) return result("refused");
        total += 1;
        if (!transition.filter_delivery) told.set(change.table_name, (told.get(change.table_name) ?? 0) + 1);
      }
      place = placeOf(change);
      if (own.batch !== null && total >= own.batch) return result("batch");
    }
    if (rows.length < own.most_per_read) return result("caught-up");
  }
  return result("aborted");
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
 * Wait for row changes and report each once.
 * @param {object} settings the descriptor row's mechanism_settings
 * @param {object} handlers onTransition, onTrouble, signal, state (last kept {after}), keepState, where (the vault name its
 *   facts name), say, and for tests: connect, connection, now
 */
export async function watchForTransitions(settings, handlers) {
  const own = readSettings(settings);
  const signal = handlers.signal;
  const keepState = handlers.keepState ?? (async () => {});
  const parityCapture = handlers.durableParityCapture;
  if (parityCapture && (own.from_the_start || own.replay_from !== null || own.replay_after !== null || own.dry_run)) {
    throw new Error("A durable legacy comparison uses its own forward-only checkpoint.");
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
  let passTold = 0;
  let passFiltered = 0;
  const reportPass = () => {
    if (passTold || passFiltered) {
      say(JSON.stringify({ "row-changes": where, told: passTold, not_told: passFiltered, judged: passFiltered > 0 }));
    }
    passTold = 0;
    passFiltered = 0;
  };
  let wake = () => {};
  // The horizon changes wait behind, since when, and whether that hold was told.
  let held = null;
  client.on?.("notification", (message) => { if (message.channel === own.channel) wake(); });
  try {
    await client.query(`LISTEN ${own.channel}`);
    const replayFrom = own.replay_from !== null && own.replay_from !== state.replayed_from;
    if (replayFrom || own.replay_after !== null || own.dry_run) {
      // Register the historical range in the durable keeper before touching the log.
      // A replay moves its own cursor and leaves the normal live place intact.
      state = { ...state, retention: { replay_from: own.replay_from, replay_after: own.replay_after } };
      await keepState(state);
      const result = await replayChanges(client, own, state, handlers);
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
    if (parityCapture && state.parity_capture !== undefined && state.parity_capture !== parityCapture) {
      throw new Error("The legacy checkpoint belongs to another durable comparison.");
    }
    if (state.parity_capture === undefined && (parityCapture || (state.after === null && !own.from_the_start))) {
      const newest = state.after === null ? (await client.query(nowSql(own.table))).rows?.[0] : undefined;
      if (newest || parityCapture) {
        state = { ...state, after: newest ? placeOf(newest) : state.after };
        if (parityCapture) state.parity_capture = parityCapture;
        await keepState(state);
      }
    }
    // One pass reads until it is caught up or the engine refuses a change.
    while (!signal?.aborted) {
      const { rows } = await client.query(readSql(own.table), [state.after?.txid ?? null, state.after?.position ?? null, own.most_per_read]);
      let refused = false;
      for (const change of rows) {
        if (signal?.aborted) return;
        const next = { ...state, after: placeOf(change) };
        const transition = transitionOf(change, next);
        const told = await handlers.onTransition(transition);
        if (told === false) { refused = true; break; }
        state = next;
        if (transition.filter_delivery) passFiltered += 1;
        else passTold += 1;
      }
      if (rows.length === own.most_per_read && !refused) continue;
      reportPass();
      if (signal?.aborted) return;
      held = await lookForHeldBack(client, own, held, handlers);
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
    reportPass();
    await keepState(state).catch(() => {});
    await client.end?.().catch?.(() => {});
  }
}
