/**
 * The PostgreSQL slot decides where transport resumes. The carrier records
 * deliveries before the slot can confirm them: a pending transaction's last
 * accepted message and the last complete accepted commit. PostgreSQL can
 * rewind a slot after a crash. The delivery proof suppresses its old messages,
 * and an interrupted admission still uses the same event key.
 *
 * The pgoutput publication is empty. The producer writes transactional WAL
 * messages carrying the change's full xid, legacy change position and actor.
 * Protocol v1 does not send changes from an in-progress transaction. We can
 * deliver its messages as they arrive without buffering the entire transaction,
 * and only acknowledge its end after every selected message was accepted.
 */
import { Readable } from "node:stream";
import { readGivenCredential } from "./given-credential.mjs";
import { clientOptions } from "./postgres-connection.mjs";
import { openScopedPostgres } from "./postgres-scoped-replication.mjs";

export const MECHANISM_REF = "package::notice-when-something-shows-up::mechanism::postgres-logical-replication";
const CHANGE_PREFIX = "row-change.v1";
const HEARTBEAT_PREFIX = "row-change.heartbeat.v1";
const CUTOVER_PREFIX = "row-change.cutover.v1";
const EPOCH_MS = Date.UTC(2000, 0, 1);
const XID_MASK = 0xffffffffn;
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const CAPTURE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

// A told fact holds at most 1,024 bytes a field (the engine's fact inbox, tools/wake/src/host-events.json); a value longer than this is left out.
export const CARRIED_BYTES = 1000;
/** A change's before or after as JSON text when it fits a fact field (CARRIED_BYTES), else null, so a woken run needs no
 *  reader tool for a change that fits. */
export const carried = (value) => {
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return Buffer.byteLength(text) <= CARRIED_BYTES ? text : null;
};

const FINISHED_TASK_STATUS = new Set(["Done", "Broken", "Not needed"]);

function hasTaskReply(row) {
  const details = row?.details;
  return details !== null && typeof details === "object" && !Array.isArray(details)
    && Object.hasOwn(details, "told_as");
}

// Match the calendar-task trigger before limiting the fact's before and after fields: a reply task's change is told only
// when it finishes. Still hand the change to the carrier so filtering keeps the checkpoint and parity receipt. The
// row-changes waiter tells ranges, and workflow:route-each-row-change applies the same rule where it reads their rows.
export function filtersUnfinishedTaskChange(place, before, after) {
  if (place !== "calendar_tasks" || (!hasTaskReply(before) && !hasTaskReply(after))) return false;
  return !hasTaskReply(after) || !FINISHED_TASK_STATUS.has(after.status) || before?.status === after.status;
}

export function describeMechanism() {
  return {
    mechanism_ref: MECHANISM_REF,
    detail_fields: ["where", "place", "change", "at", "key", "before", "after", "by"],
    conditions: ["became-reachable"],
  };
}

const trouble = (reason, message) => Object.assign(new Error(message), { reason, crash: true });

function settingsOf(settings) {
  const { slot, publication, cutover_capture: cutoverCapture, transport = "scoped-sql" } = settings;
  for (const [name, value] of Object.entries({ slot, publication })) {
    if (typeof value !== "string" || !IDENTIFIER.test(value)) {
      throw trouble("replication-settings", `Give ${name} as a lower-case PostgreSQL identifier.`);
    }
  }
  const seconds = (name, fallback) => {
    const value = settings[name] ?? fallback;
    if (!Number.isSafeInteger(value) || value <= 0 || value > 3600) {
      throw trouble("replication-settings", `${name} must be an integer from 1 to 3600.`);
    }
    return value * 1000;
  };
  const connectionFd = settings.connection_fd ?? 4;
  if (!Number.isSafeInteger(connectionFd) || connectionFd < 3) {
    throw trouble("replication-settings", "connection_fd must name a mounted credential descriptor.");
  }
  if (cutoverCapture !== undefined && (typeof cutoverCapture !== "string" || !CAPTURE_ID.test(cutoverCapture))) {
    throw trouble("replication-settings", "cutover_capture must name the comparison this slot can promote.");
  }
  if (transport !== "scoped-sql" && transport !== "wire") {
    throw trouble("replication-settings", "Use scoped-sql or wire for the replication transport.");
  }
  return { slot, publication, cutoverCapture, connectionFd, transport,
    checkMs: seconds("health_seconds", 30), feedbackMs: seconds("feedback_seconds", 10),
    idleMs: seconds("look_again_seconds", 8) };
}

function parseLsn(lsn) {
  if (typeof lsn !== "string" || !/^[0-9a-f]{1,8}\/[0-9a-f]{1,8}$/i.test(lsn)) {
    throw trouble("replication-protocol", "PostgreSQL returned a malformed WAL position.");
  }
  const [high, low] = lsn.split("/");
  return (BigInt(`0x${high}`) << 32n) | BigInt(`0x${low}`);
}

function formatLsn(lsn) {
  return `${(lsn >> 32n).toString(16).toUpperCase()}/${(lsn & XID_MASK).toString(16).toUpperCase()}`;
}

function standbyStatus(lsn) {
  const status = Buffer.alloc(34);
  status[0] = 0x72;
  for (const offset of [1, 9, 17]) status.writeBigUInt64BE(lsn, offset);
  status.writeBigInt64BE(BigInt(Date.now() - EPOCH_MS) * 1000n, 25);
  return status;
}

function pgoutput(packet) {
  switch (packet[0]) {
    case 0x42: // Begin: final LSN, commit time, xid.
      if (packet.length === 21) return { kind: "begin", lsn: packet.readBigUInt64BE(1), xid: packet.readUInt32BE(17) };
      break;
    case 0x43: // Commit: flags, commit LSN, end LSN, commit time.
      if (packet.length === 26 && packet[1] === 0) {
        return { kind: "commit", lsn: packet.readBigUInt64BE(2), end: packet.readBigUInt64BE(10) };
      }
      break;
    case 0x4d: { // Logical message: transactional flag, LSN, zero-terminated prefix, length and body.
      if (packet.length < 15 || packet[1] > 1) break;
      const end = packet.indexOf(0, 10);
      if (end < 10 || end + 5 > packet.length || packet.readUInt32BE(end + 1) !== packet.length - end - 5) break;
      return { kind: "message", transactional: packet[1] === 1, prefix: packet.toString("utf8", 10, end), body: packet.subarray(end + 5) };
    }
    case 0x4f: // An upstream origin can be declared before the changes of a transaction.
      if (packet.length >= 10 && packet.indexOf(0, 9) === packet.length - 1) return { kind: "origin" };
      break;
  }
  throw trouble("replication-protocol", "Unexpected or malformed pgoutput message. Use protocol v1 and an empty publication.");
}

function frameOf(packet) {
  if (packet[0] === 0x77 && packet.length > 25) return pgoutput(packet.subarray(25));
  if (packet[0] === 0x6b && packet.length === 18 && packet[17] <= 1) {
    // This advertised end may be ahead of decoded work. Reply with our own LSN.
    return { kind: "keepalive", reply: packet[17] === 1 };
  }
  throw trouble("replication-protocol", "Malformed replication CopyData frame.");
}

function payloadOf(body) {
  try {
    return JSON.parse(UTF8.decode(body));
  } catch {
    throw trouble("replication-protocol", "A protected logical message does not contain valid UTF-8 JSON.");
  }
}

function changeOf(body, database, xid) {
  const note = payloadOf(body);
  const timestamp = typeof note?.at === "string" ? Date.parse(note.at) : NaN;
  if (
    note?.where !== database || typeof note.place !== "string" || !note.place
    || typeof note.txid !== "string" || !DECIMAL.test(note.txid) || note.txid.length > 20
    || (BigInt(note.txid) & XID_MASK) !== BigInt(xid)
    || typeof note.position !== "string" || !DECIMAL.test(note.position) || note.position.length > 19
    || !["added", "changed", "removed"].includes(note.change) || !Number.isFinite(timestamp)
    || !Object.hasOwn(note, "before") || !Object.hasOwn(note, "after")
    || (note.changed_by !== null && typeof note.changed_by !== "string")
    || (note.write_tag != null && typeof note.write_tag !== "string")
  ) {
    throw trouble("replication-protocol", "A protected change does not match its database, transaction, or expected changes shape.");
  }
  const key = `${database}:${note.txid}:${note.position}`;
  return {
    condition: "became-reachable",
    observed_identity: { where: database, place: note.place },
    event_key: key,
    ...(note.write_tag == null ? {} : { write_tag: note.write_tag }),
    ...(filtersUnfinishedTaskChange(note.place, note.before, note.after) ? { filter_delivery: true } : {}),
    detail: {
      where: database, place: note.place, change: note.change, at: new Date(timestamp).toISOString(),
      key, before: carried(note.before), after: carried(note.after), by: note.changed_by,
    },
  };
}

const SLOT_STATUS = `
SELECT s.slot_type, s.plugin, s.database, s.temporary, s.two_phase, s.active_pid,
       s.confirmed_flush_lsn::text AS confirmed_at, s.invalidation_reason, s.wal_status,
       s.safe_wal_size::text AS safe_wal_bytes,
       pg_size_bytes(current_setting('max_slot_wal_keep_size'))::text AS cap_bytes
FROM pg_catalog.pg_replication_slots AS s
WHERE s.slot_name = $1`;

async function openPostgres(connection) {
  const { default: pg } = await import("pg");
  const catalog = new pg.Client({
    ...await clientOptions(connection),
    connectionTimeoutMillis: 65_000,
    statement_timeout: 5_000,
    query_timeout: 10_000,
  });
  const sender = new pg.Client({
    ...await clientOptions(connection),
    connectionTimeoutMillis: 65_000,
    replication: "database",
  });
  let frames;
  let catalogError;
  catalog.on("error", (error) => { catalogError = error; });
  sender.on("error", (error) => frames?.destroy(error));
  const close = () => Promise.allSettled([sender.end(), catalog.end()]);
  try {
    await catalog.connect();
    await sender.connect();
    const { rows: [system] } = await sender.query("IDENTIFY_SYSTEM");
    return {
      system,
      senderPid: sender.processID,
      async slotStatus(slot) {
        if (catalogError) throw catalogError;
        return (await catalog.query(SLOT_STATUS, [slot])).rows[0];
      },
      subscribe({ slot, publication }) {
        const wire = sender.connection;
        let started = false;
        let readyToRead;
        let noStream;
        const ready = new Promise((resolve, reject) => { readyToRead = resolve; noStream = reject; });
        frames = new Readable({ objectMode: true, highWaterMark: 4, read() { wire.stream.resume(); } });
        // When a refusal arrives before the next iterator read, the iterator
        // still receives the error from destroy. It is never thrown at the process.
        frames.on("error", noStream);
        wire.once("replicationStart", () => { started = true; readyToRead(); });
        frames.once("close", () => {
          if (!started) noStream(trouble("replication-disconnected", "The replication connection ended before streaming."));
        });
        sender.once("end", () => {
          if (!started) frames.destroy(trouble("replication-disconnected", "The replication connection ended before streaming."));
          else frames.push(null);
        });
        const query = new pg.Query(`START_REPLICATION SLOT "${slot}" LOGICAL 0/0 (proto_version '1', publication_names '${publication}', messages 'true')`);
        query.handleCopyData = ({ chunk }) => {
          if (!frames.push(chunk)) wire.stream.pause();
        };
        query.on("error", (error) => frames.destroy(error));
        query.on("end", () => {
          if (!started) frames.destroy(trouble("replication-disconnected", "The replication command ended before streaming."));
          else frames.push(null);
        });
        sender.query(query);
        return {
          frames,
          ready,
          acknowledge: (lsn) => { if (started) wire.sendCopyFromChunk(standbyStatus(lsn)); },
          stop: (error) => frames.destroy(error),
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function checkpoint(system, own, previous) {
  const { systemid, timeline, dbname, xlogpos } = system ?? {};
  if (typeof systemid !== "string" || !DECIMAL.test(systemid) || Number(timeline) < 1 || !Number.isSafeInteger(Number(timeline))
      || typeof dbname !== "string" || !dbname) {
    throw trouble("replication-protocol", "IDENTIFY_SYSTEM did not return a database and server timeline.");
  }
  const identity = { systemid, timeline: String(timeline), database: dbname, slot: own.slot, publication: own.publication,
    ...(own.cutoverCapture === undefined ? {} : { cutover_capture: own.cutoverCapture }) };
  if (previous == null) {
    parseLsn(xlogpos);
    return { logical_replication: { ...identity, started_at: xlogpos } };
  }
  const kept = previous.logical_replication;
  if (!kept || kept.cutover_capture !== own.cutoverCapture || Object.entries(identity).some(([key, value]) => kept[key] !== value)) {
    throw trouble("replication-stream-replaced", "The kept start boundary belongs to another replication stream or timeline.");
  }
  parseLsn(kept.started_at);
  const committed = parseLsn(kept.committed_at);
  if (parseLsn(xlogpos) < committed) {
    throw trouble("replication-gap", "The server's WAL ends before this reader's kept deliveries.");
  }
  if (kept.live_after !== undefined && (own.cutoverCapture === undefined || parseLsn(kept.live_after) > committed)) {
    throw trouble("replication-delivery-state", "The cutover must be in the reader's kept commit range.");
  }
  const pending = kept.pending;
  if (pending !== undefined && (
    parseLsn(pending?.commit_lsn) < committed
    || !Number.isSafeInteger(pending.ordinal) || pending.ordinal < 1
    || typeof pending.key !== "string" || !pending.key.startsWith(`${dbname}:`)
  )) {
    throw trouble("replication-delivery-state", "The kept pending transaction is invalid.");
  }
  return previous;
}

function validSlot(status, own, database) {
  const description = `Replication slot ${own.slot}`;
  if (!status || status.slot_type !== "logical" || status.plugin !== "pgoutput" || status.database !== database
      || status.temporary || status.two_phase) {
    throw trouble("replication-slot-unavailable", `${description} must be an existing, permanent pgoutput slot for this database.`);
  }
  if (status.invalidation_reason || status.wal_status === "lost" || status.confirmed_at === null) {
    throw trouble("replication-slot-lost", `${description} lost its WAL continuity. Its owner must reconcile the gap before resuming.`);
  }
  if (typeof status.cap_bytes !== "string" || !DECIMAL.test(status.cap_bytes) || BigInt(status.cap_bytes) === 0n) {
    throw trouble("replication-cap-missing", `${description} needs a positive server max_slot_wal_keep_size.`);
  }
  return parseLsn(status.confirmed_at);
}

async function deliver(stream, { acknowledge, decode, state, database, cutoverCapture, signal, onTransition, keepState }) {
  const startedAt = parseLsn(state.logical_replication.started_at);
  let committed = parseLsn(state.logical_replication.committed_at);
  let pending = state.logical_replication.pending;
  const withDelivery = (fields) => ({
    ...state,
    logical_replication: { ...state.logical_replication, ...fields },
  });
  let transaction;
  for await (const packet of stream) {
    if (signal?.aborted) return;
    const frame = decode(packet);
    switch (frame.kind) {
      case "keepalive":
        if (frame.reply) await acknowledge();
        break;
      case "begin": {
        if (transaction || frame.lsn === 0n) throw trouble("replication-protocol", "An invalid pgoutput transaction began.");
        const delivered = frame.lsn < committed;
        if (!delivered && pending && parseLsn(pending.commit_lsn) !== frame.lsn) {
          throw trouble("replication-gap", "The stream did not return to the transaction whose deliveries were kept.");
        }
        transaction = { lsn: frame.lsn, xid: frame.xid, delivered, beforeStart: frame.lsn < startedAt, ordinal: 0 };
        break;
      }
      case "origin":
        if (!transaction) throw trouble("replication-protocol", "An upstream origin arrived outside a transaction.");
        break;
      case "message": {
        if (frame.prefix !== CHANGE_PREFIX && frame.prefix !== HEARTBEAT_PREFIX && frame.prefix !== CUTOVER_PREFIX) break;
        if (!transaction || !frame.transactional) {
          throw trouble("replication-protocol", "A protected logical message arrived outside a transaction.");
        }
        if (transaction.delivered || transaction.beforeStart) break;
        if (transaction.cutover) {
          throw trouble("replication-cutover", "The cutover must be the only protected message in its transaction.");
        }
        if (frame.prefix === CUTOVER_PREFIX) {
          const marker = payloadOf(frame.body);
          if (cutoverCapture === undefined || marker?.capture !== cutoverCapture || marker?.where !== database
              || Object.keys(marker).length !== 2 || transaction.hasProtected || pending
              || state.logical_replication.live_after !== undefined) {
            throw trouble("replication-cutover", "The cutover did not match this comparison or its kept boundary.");
          }
          transaction.cutover = true;
          break;
        }
        transaction.hasProtected = true;
        if (frame.prefix === HEARTBEAT_PREFIX) {
          const payload = payloadOf(frame.body);
          if (!payload || Array.isArray(payload) || typeof payload !== "object" || Object.keys(payload).length !== 0) {
            throw trouble("replication-protocol", "A protected heartbeat must contain an empty object.");
          }
          break;
        }
        transaction.ordinal += 1;
        const change = changeOf(frame.body, database, transaction.xid);
        if (pending && transaction.ordinal <= pending.ordinal) {
          if (transaction.ordinal === pending.ordinal && change.event_key !== pending.key) {
            throw trouble("replication-gap", "The resumed transaction's last kept message no longer matches.");
          }
          break;
        }
        const delivery = { commit_lsn: formatLsn(transaction.lsn), ordinal: transaction.ordinal, key: change.event_key };
        const next = withDelivery({ pending: delivery });
        const transition = state.logical_replication.live_after === undefined
          ? { ...change, state: next }
          : { ...change, state: next, comparison_delivery: cutoverCapture };
        if (await onTransition(transition) !== true) {
          throw trouble("replication-delivery-refused", "A change was refused. Its transaction has not been acknowledged.");
        }
        state = next;
        pending = delivery;
        break;
      }
      case "commit": {
        if (!transaction || transaction.lsn !== frame.lsn || frame.end <= frame.lsn) {
          throw trouble("replication-protocol", "The pgoutput commit does not end the current transaction.");
        }
        if (transaction.delivered) {
          if (frame.end > committed) throw trouble("replication-gap", "A resumed transaction overlaps the kept commit boundary.");
        } else {
          if (pending && transaction.ordinal < pending.ordinal) {
            throw trouble("replication-gap", "The resumed transaction has fewer messages than the kept delivery proof.");
          }
          const next = withDelivery({ committed_at: formatLsn(frame.end) });
          if (transaction.cutover) next.logical_replication.live_after = formatLsn(frame.end);
          delete next.logical_replication.pending;
          await keepState(next);
          state = next;
          committed = frame.end;
          pending = undefined;
        }
        transaction = undefined;
        await acknowledge(frame.end);
        break;
      }
    }
  }
  if (!signal?.aborted) throw trouble("replication-disconnected", "The PostgreSQL replication stream ended.");
}

export async function watchForTransitions(settings = {}, handlers) {
  const own = settingsOf(settings);
  const { signal, onTransition, onTrouble, keepState } = handlers;
  if (signal?.aborted) return;
  if (handlers.durableParityCapture && own.cutoverCapture !== handlers.durableParityCapture) {
    throw trouble("replication-settings", "The durable comparison and logical stream must name the same capture.");
  }
  if (handlers.durableState === false || typeof keepState !== "function" || typeof onTransition !== "function") {
    throw trouble("replication-settings", "The replication watcher needs a durable start boundary and a recipient that confirms receipt.");
  }
  const connection = handlers.connection ?? readGivenCredential(handlers, own.connectionFd);
  let postgres;
  let stream;
  let healthTimer;
  let feedbackTimer;
  let lagWasReported = false;
  const report = async (reason, message) => {
    return await onTrouble?.({ event_key: `postgres-logical-replication:${own.slot}:${reason}`, cause: reason, said: message });
  };
  const stop = () => stream?.stop();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const open = handlers.openPostgres ?? (own.transport === "wire" ? openPostgres : openScopedPostgres);
    postgres = await open(connection, own);
    if (postgres.scoped && (postgres.system?.slot_name !== own.slot || postgres.system?.publication_name !== own.publication)) {
      throw trouble("replication-slot-unavailable", "The database granted a different slot or publication.");
    }
    let state = checkpoint(postgres.system, own, handlers.state);
    const { database } = state.logical_replication;
    const inspectSlot = async (expectsOwner = false) => {
      const status = await postgres.slotStatus(own.slot);
      const confirmed = validSlot(status, own, database);
      const heldBy = postgres.scoped ? status.lease_pid : status.active_pid;
      if (expectsOwner && postgres.senderPid != null && heldBy !== postgres.senderPid) {
        throw trouble("replication-slot-unavailable", "The monitoring connection did not see this subscriber hold its slot.");
      }
      const bytes = status.safe_wal_bytes;
      const atRisk = status.wal_status === "unreserved"
        || (typeof bytes === "string" && /^-?[0-9]+$/.test(bytes) && BigInt(bytes) * 4n <= BigInt(status.cap_bytes));
      if (atRisk && !lagWasReported) {
        lagWasReported = await report("replication-slot-behind", `Replication slot ${own.slot} is falling behind its WAL cap (status ${status.wal_status}, ${bytes ?? "unknown"} safe bytes remaining).`) === true;
      }
      if (!atRisk) lagWasReported = false;
      return confirmed;
    };
    let confirmed = await inspectSlot();
    if (signal?.aborted) return;
    const guardProgress = (position) => {
      if (position > parseLsn(state.logical_replication.committed_at)) {
        throw trouble("replication-gap", "The slot confirmed WAL beyond this reader's kept deliveries.");
      }
    };
    if (handlers.state == null) {
      state = { logical_replication: { ...state.logical_replication, committed_at: formatLsn(confirmed) } };
      await keepState(state);
    } else {
      guardProgress(confirmed);
    }
    if (signal?.aborted) return;
    stream = postgres.subscribe(own);
    await stream.ready;
    if (signal?.aborted) return;
    // After START, this connection holds the slot. Recheck progress before
    // delivery in case a previous holder moved it while we were connecting.
    confirmed = await inspectSlot(true);
    guardProgress(confirmed);
    const acknowledge = async (end = confirmed) => {
      if (signal?.aborted) return;
      if (postgres.scoped && end <= confirmed) return;
      if (end > confirmed) confirmed = end;
      const returned = await stream.acknowledge(confirmed);
      if (postgres.scoped && parseLsn(returned) !== confirmed) {
        throw trouble("replication-gap", "The slot did not confirm the delivered commit boundary.");
      }
    };
    if (!postgres.scoped) {
      feedbackTimer = setInterval(() => { acknowledge().catch(error => stream.stop(error)); }, own.feedbackMs);
    }
    const checkAgain = async () => {
      try {
        const serverConfirmed = await inspectSlot(true);
        if (serverConfirmed > confirmed) {
          throw trouble("replication-stream-replaced", "The replication slot moved past this reader's last acknowledgement.");
        }
        if (!signal?.aborted && !stream.frames.destroyed && !stream.stopped) healthTimer = setTimeout(checkAgain, own.checkMs);
      } catch (error) {
        stream.stop(error);
      }
    };
    healthTimer = setTimeout(checkAgain, own.checkMs);
    await deliver(stream.frames, { acknowledge, decode: postgres.scoped ? pgoutput : frameOf, state, database,
      cutoverCapture: own.cutoverCapture, signal, onTransition, keepState });
  } catch (error) {
    if (signal?.aborted) return;
    if (error?.placeTaken) throw error;
    // Driver errors can include connection input. Report only a checked code.
    const code = typeof error?.code === "string" && /^[A-Z0-9_]{1,24}$/.test(error.code) ? ` (${error.code})` : "";
    const failure = error?.crash ? error : trouble("replication-connection-failed", `PostgreSQL replication for slot ${own.slot} failed${code}.`);
    try {
      await report(failure.reason, failure.message);
    } catch { /* The supervisor still sees the failing slot when reporting fails. */ }
    throw failure;
  } finally {
    clearTimeout(healthTimer);
    clearInterval(feedbackTimer);
    signal?.removeEventListener("abort", stop);
    await postgres?.close();
  }
}
