import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { describeMechanism, watchForTransitions } from "../do-work/mechanisms/postgres-logical-replication.mjs";

import { watchForTransitions as compareRows } from "../do-work/mechanisms/postgres-row-comparison.mjs";
import { watchForTransitions as watchRanges } from "../do-work/mechanisms/row-changes.mjs";

const own = { slot: "fixture_slot", publication: "fixture_publication", look_again_seconds: 1 };
const system = { systemid: "123456789", timeline: 1, dbname: "fixture", xlogpos: "0/32" };
const healthy = {
  slot_type: "logical", plugin: "pgoutput", database: system.dbname, confirmed_at: "0/A",
  wal_status: "reserved", safe_wal_bytes: "100000000", cap_bytes: "100000000",
};

const note = (change = "added", extra = {}) => ({
  where: "fixture", txid: "4294967400", position: "1",
  place: "notes", change, at: "2026-11-29T00:00:00.123456-06:00",
  before: null, after: { words: "Kirk 🛰️" }, changed_by: "writer", ...extra,
});

function xlog(output) {
  const header = Buffer.alloc(25);
  header.write("w");
  header.writeBigUInt64BE(500n, 9);
  return Buffer.concat([header, output]);
}

function begin(lsn, xid = 104) {
  const frame = Buffer.alloc(21);
  frame.write("B");
  frame.writeBigUInt64BE(BigInt(lsn), 1);
  frame.writeUInt32BE(xid, 17);
  return xlog(frame);
}

function commit(lsn, end) {
  const frame = Buffer.alloc(26);
  frame.write("C");
  frame.writeBigUInt64BE(BigInt(lsn), 2);
  frame.writeBigUInt64BE(BigInt(end), 10);
  return xlog(frame);
}

function message(value, { prefix = "row-change.v1", transactional = true } = {}) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(10 + Buffer.byteLength(prefix) + 1 + 4);
  header.write("M");
  header[1] = Number(transactional);
  header.write(prefix, 10);
  header.writeUInt32BE(body.length, header.length - 4);
  return xlog(Buffer.concat([header, body]));
}

function keepalive() {
  const keep = Buffer.alloc(18);
  keep.write("k");
  keep.writeBigUInt64BE(600n, 1);
  keep[17] = 1;
  return keep;
}

function stub(frames, { identity = system, status = healthy } = {}) {
  const reads = [];
  const acknowledgements = [];
  let closeCount = 0;
  return {
    reads, acknowledgements,
    get closeCount() { return closeCount; },
    async openPostgres(connection) {
      assert.equal(connection, "fixture connection");
      return {
        system: identity,
        async slotStatus(slot) {
          reads.push(slot);
          return typeof status === "function" ? status(reads.length) : status;
        },
        subscribe() {
          const stream = Readable.from(frames);
          return { frames: stream, acknowledge: (lsn) => acknowledgements.push(lsn), stop: (error) => stream.destroy(error) };
        },
        async close() { closeCount += 1; },
      };
    },
  };
}

function watch(postgres, handlers = {}) {
  const kept = [];
  const received = [];
  const troubles = [];
  const run = watchForTransitions(own, {
    connection: "fixture connection",
    openPostgres: postgres.openPostgres,
    keepState: async (state) => { kept.push(state); },
    onTransition: async (event) => { received.push(event); return true; },
    onTrouble: async (event) => { troubles.push(event); return true; },
    ...handlers,
  });
  return { kept, received, troubles, run };
}

test("a live logical watcher requires a durable place before opening the slot", async () => {
  const postgres = stub([]);
  const { run } = watch(postgres, { durableState: false });
  await assert.rejects(run, /durable/i);
  assert.deepEqual(postgres.reads, []);
  assert.deepEqual(postgres.acknowledgements, []);
});

test("a fresh subscriber starts from its durable boundary and emits the legacy fact fields", async () => {
  const postgres = stub([
    begin(30), message(note("added", { position: "5" })), commit(30, 40),
    keepalive(), begin(52), message(note("changed", { before: { words: "old" } })), commit(52, 61),
  ]);
  const { kept, received, troubles, run } = watch(postgres);
  await assert.rejects(run, { reason: "replication-disconnected" });
  assert.equal(kept[0].logical_replication.started_at, "0/32");
  assert.deepEqual(kept.map((state) => state.logical_replication.committed_at), ["0/A", "0/28", "0/3D"]);
  assert.deepEqual(postgres.acknowledgements, [40n, 40n, 61n]);
  assert.equal(postgres.closeCount, 1);
  assert.equal(troubles[0].cause, "replication-disconnected");
  assert.equal(received.length, 1);
  const [{ state, ...event }] = received;
  assert.deepEqual(event, {
    condition: "became-reachable",
    observed_identity: { where: "fixture", place: "notes" },
    event_key: "fixture:4294967400:1",
    detail: {
      where: "fixture", place: "notes", change: "changed",
      at: "2026-11-29T06:00:00.123Z", key: "fixture:4294967400:1",
      before: '{"words":"old"}', after: '{"words":"Kirk 🛰️"}', by: "writer",
    },
  });
  assert.deepEqual(state.logical_replication.pending, { commit_lsn: "0/34", ordinal: 1, key: event.event_key });
  assert.deepEqual(Object.keys(event.detail), describeMechanism().detail_fields);
});

test("a refused transaction never advances or takes a new start boundary after restart", async () => {
  const work = [
    begin(52), message(note("added", { after: { text: "🛰️".repeat(251) } })),
    message(note("removed", { position: "2", before: { text: "gone" }, after: null, changed_by: "deleter" })),
    commit(52, 61),
  ];
  const postgres = stub([keepalive(), ...work]);
  const told = [];
  let durable;
  const first = watch(postgres, {
    keepState: async (state) => { durable = state; },
    onTransition: async (event) => {
      told.push(event);
      if (told.length !== 1) return false;
      durable = event.state;
      return true;
    },
  });
  await assert.rejects(first.run, { reason: "replication-delivery-refused" });
  assert.deepEqual(postgres.acknowledgements, [10n], "a keepalive confirms only the old slot position");
  assert.equal(told[0].detail.after, null);
  assert.equal(told[1].detail.by, "deleter");
  assert.equal(told[1].detail.after, null);

  const reopened = stub(work, { identity: { ...system, xlogpos: "0/80" } });
  const second = watch(reopened, { state: durable });
  await assert.rejects(second.run, { reason: "replication-disconnected" });
  assert.deepEqual(second.received, told.slice(1), "retry suppresses durable delivery and retains the refused event's ID");
  assert.equal(second.kept.length, 1);
  assert.equal(second.kept[0].logical_replication.started_at, "0/32");
  assert.equal(second.kept[0].logical_replication.committed_at, "0/3D");
  assert.equal(second.kept[0].logical_replication.pending, undefined);
  assert.deepEqual(reopened.acknowledgements, [61n]);

  const rewound = stub(work, { identity: { ...system, xlogpos: "0/90" } });
  const third = watch(rewound, { state: second.kept[0] });
  await assert.rejects(third.run, { reason: "replication-disconnected" });
  assert.deepEqual(third.received, []);
  assert.deepEqual(third.kept, []);
  assert.deepEqual(rewound.acknowledgements, [61n]);
});

test("a protected heartbeat advances the slot without emitting a fact; unrelated prefixes are ignored", async () => {
  const postgres = stub([
    begin(58),
    message({}, { prefix: "unrelated" }),
    message({}, { prefix: "row-change.heartbeat.v1" }),
    commit(58, 70),
  ]);
  const { received, run } = watch(postgres);
  await assert.rejects(run, { reason: "replication-disconnected" });
  assert.deepEqual(received, []);
  assert.deepEqual(postgres.acknowledgements, [70n]);
});

test("a matching committed cutover survives a rewind and promotes only later facts", async () => {
  const mirror = [begin(52), message(note()), commit(52, 61)];
  const boundary = [begin(62), message({ where: system.dbname, capture: "fixture" }, {
    prefix: "row-change.cutover.v1",
  }), commit(62, 70)];
  const direct = [begin(72), message(note("changed", { position: "2" })), commit(72, 80)];
  let saved = null;
  const seen = [];
  const keepState = async state => { saved = state; };
  const run = postgres => watchForTransitions({ ...own, cutover_capture: "fixture" }, {
    connection: "fixture connection", openPostgres: postgres.openPostgres, state: saved, keepState,
    onTransition: async event => { seen.push(event); await keepState(event.state); return true; },
  });
  const first = stub([...mirror, ...boundary]);
  await assert.rejects(run(first), { reason: "replication-disconnected" });
  assert.deepEqual(first.acknowledgements, [61n, 70n]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].comparison_delivery, undefined);
  assert.equal(saved.logical_replication.live_after, "0/46");
  const second = stub([...mirror, ...boundary, ...direct], { identity: { ...system, xlogpos: "0/50" } });
  await assert.rejects(run(second), { reason: "replication-disconnected" });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].event_key, "fixture:4294967400:2");
  assert.equal(seen[1].comparison_delivery, "fixture");
  assert.equal(saved.logical_replication.live_after, "0/46");
  assert.deepEqual(second.acknowledgements, [61n, 70n, 80n]);
});

test("a malformed, nontransactional, or foreign-xid protected change stops without advancing", async (t) => {
  for (const [shape, data] of [
    ["nontransactional", message(note(), { transactional: false })],
    ["invalid UTF-8", message(Buffer.from([0xff, 0xff]))],
    ["another database", message(note("added", { where: "other" }))],
    ["another xid", message(note("added", { txid: "7" }))],
    ["malformed packet", Buffer.from("wbad")],
  ]) {
    await t.test(shape, async () => {
      const postgres = stub([begin(52), data, commit(52, 61)]);
      const { received, run } = watch(postgres);
      await assert.rejects(run, { reason: "replication-protocol" });
      assert.deepEqual(received, []);
      assert.deepEqual(postgres.acknowledgements, []);
    });
  }
});

test("slot lag is reported without flushing it, while missing slots, uncapped WAL and changed timelines fail closed", async (t) => {
  await t.test("lag", async () => {
    const postgres = stub([], { status: { ...healthy, safe_wal_bytes: "24000000" } });
    const { run, troubles } = watch(postgres);
    await assert.rejects(run, { reason: "replication-disconnected" });
    assert.equal(troubles[0].cause, "replication-slot-behind");
    assert.deepEqual(postgres.acknowledgements, []);
  });
  for (const [reason, status] of [
    ["replication-slot-unavailable", null],
    ["replication-slot-lost", { ...healthy, invalidation_reason: "wal_removed" }],
    ["replication-cap-missing", { ...healthy, cap_bytes: "-1" }],
  ]) {
    await t.test(reason, async () => {
      const postgres = stub([], { status });
      const { run, troubles, kept } = watch(postgres);
      await assert.rejects(run, { reason });
      assert.equal(troubles[0].cause, reason);
      assert.deepEqual(kept, []);
      assert.deepEqual(postgres.acknowledgements, []);
    });
  }
  await t.test("timeline", async () => {
    const postgres = stub([]);
    const { run, kept } = watch(postgres);
    await assert.rejects(run, { reason: "replication-disconnected" });
    const reopened = stub([], { identity: { ...system, timeline: 2 } });
    await assert.rejects(watch(reopened, { state: kept[0] }).run, { reason: "replication-stream-replaced" });
    assert.deepEqual(reopened.acknowledgements, []);
  });
});

test("slot progress beyond the durable proof is refused, including after acquiring the slot", async () => {
  const enrollment = watch(stub([]));
  await assert.rejects(enrollment.run, { reason: "replication-disconnected" });
  const state = enrollment.kept[0];
  for (const status of [
    { ...healthy, confirmed_at: "0/40" },
    (read) => read === 1 ? healthy : { ...healthy, confirmed_at: "0/40" },
  ]) {
    const postgres = stub([begin(52), message(note()), commit(52, 61)], { status });
    const { run, received, troubles } = watch(postgres, { state });
    await assert.rejects(run, { reason: "replication-gap" });
    assert.equal(troubles[0].cause, "replication-gap");
    assert.deepEqual(received, []);
    assert.deepEqual(postgres.acknowledgements, []);
  }
});

test("an incomplete replay or failed commit receipt cannot be acknowledged", async () => {
  const incomplete = stub([begin(52), commit(52, 61)]);
  const enrollment = watch(stub([]));
  await assert.rejects(enrollment.run, { reason: "replication-disconnected" });
  const state = enrollment.kept[0];
  state.logical_replication.pending = { commit_lsn: "0/34", ordinal: 1, key: "fixture:4294967400:1" };
  await assert.rejects(watch(incomplete, { state }).run, { reason: "replication-gap" });
  assert.deepEqual(incomplete.acknowledgements, []);

  const unavailable = stub([begin(52), message(note()), commit(52, 61)]);
  const first = watch(unavailable, {
    keepState: async (state) => {
      if (state.logical_replication.committed_at === "0/3D") throw new Error("keeper failed");
    },
  });
  await assert.rejects(first.run, { reason: "replication-connection-failed" });
  assert.equal(first.received.length, 1);
  assert.deepEqual(unavailable.acknowledgements, []);
});

async function waitFor(check) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    const result = await check();
    if (result) return result;
    await sleep(20);
  }
  throw new Error("Timed out waiting for PostgreSQL replication feedback.");
}

test("row comparison refuses a routable or replay configuration before connecting", async () => {
  const handlers = {
    connect: assert.fail, kind: "something-changed", parityCaptureOnly: true,
    durableParityCapture: "fixture", keepState: assert.fail,
  };
  for (const bad of [{ parityCaptureOnly: false }, { kind: "another-kind" }, { durableParityCapture: null }]) {
    await assert.rejects(compareRows({}, { ...handlers, ...bad }), /durable, capture-only old side/);
  }
  await assert.rejects(compareRows({ from_the_start: true }, handlers), /forward-only checkpoint/);
  await assert.rejects(compareRows({}, { ...handlers, state: { after: null, parity_capture: "other" } }), /belongs to another/);
});

test("pgoutput matches real legacy add/change/delete facts and replays a refused transaction", {
  skip: process.env.TEST_POSTGRES_LOGICAL !== "1",
  timeout: 60_000,
}, async (t) => {
  const require = createRequire(new URL("../../run-sql-in-my-database/package.json", import.meta.url));
  const { default: EmbeddedPostgres } = await import(require.resolve("embedded-postgres"));
  const temporarySocket = createServer().listen(0, "127.0.0.1");
  await once(temporarySocket, "listening");
  const { port } = temporarySocket.address();
  temporarySocket.close();
  await once(temporarySocket, "close");
  const cluster = new EmbeddedPostgres({
    databaseDir: join(await mkdtemp(join(tmpdir(), "row-wal-")), "db"), port,
    user: "fixture", password: "fixture", persistent: false, onLog: () => {},
    postgresFlags: ["-c", "wal_level=logical", "-c", "max_slot_wal_keep_size=128MB"],
  });
  await cluster.initialise();
  await cluster.start();
  let sql;
  t.after(async () => {
    await sql?.end();
    await cluster.stop();
  });
  await cluster.createDatabase(system.dbname);
  sql = cluster.getPgClient(system.dbname, "127.0.0.1");
  await sql.connect();
  await sql.query(`
    CREATE PUBLICATION fixture_publication;
    CREATE TABLE notes (id integer PRIMARY KEY, words text);
    CREATE TABLE calendar_tasks (status text, details jsonb);
    CREATE TABLE row_changes (
      position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      txid xid8 DEFAULT pg_current_xact_id(), at timestamptz DEFAULT clock_timestamp(),
      place text, change text, before jsonb, after jsonb, changed_by text DEFAULT current_user,
      table_name text GENERATED ALWAYS AS (place) STORED,
      op text GENERATED ALWAYS AS (CASE change WHEN 'added' THEN 'INSERT' WHEN 'changed' THEN 'UPDATE' ELSE 'DELETE' END) STORED,
      write_tag text DEFAULT 'fixture-tag'
    );
    CREATE FUNCTION legacy_capture() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      INSERT INTO row_changes (place, change, before, after)
        VALUES (TG_TABLE_NAME, CASE TG_OP WHEN 'INSERT' THEN 'added' WHEN 'UPDATE' THEN 'changed' ELSE 'removed' END,
          CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END, CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
      RETURN NULL;
    END $f$;
    CREATE TRIGGER legacy_capture AFTER INSERT OR UPDATE OR DELETE ON notes FOR EACH ROW EXECUTE FUNCTION legacy_capture();
    CREATE TRIGGER legacy_capture AFTER INSERT ON calendar_tasks FOR EACH ROW EXECUTE FUNCTION legacy_capture();
    CREATE FUNCTION mirror_capture() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      PERFORM pg_logical_emit_message(true, 'row-change.v1', (
        to_jsonb(NEW) || jsonb_build_object('where', current_database(), 'txid', NEW.txid::text, 'position', NEW.position::text)
      )::text);
      RETURN NULL;
    END $f$;
    CREATE TRIGGER mirror_capture AFTER INSERT ON row_changes FOR EACH ROW EXECUTE FUNCTION mirror_capture();
  `);
  await sql.query(`
    CREATE ROLE fixture_stream LOGIN PASSWORD 'fixture';
    CREATE ROLE fixture_writer;
    CREATE ROLE fixture_deleter;
    GRANT SELECT, INSERT, UPDATE, DELETE ON notes TO fixture_writer, fixture_deleter;
    GRANT INSERT ON row_changes TO fixture_writer, fixture_deleter;
  `);
  await sql.query("SELECT * FROM pg_create_logical_replication_slot('fixture_slot', 'pgoutput')");
  const grantSlot = await readFile(new URL("../../keep-a-postgres-database-on-a-computer/read-data/watcher-slot-access.sql", import.meta.url), "utf8");
  await sql.query("BEGIN");
  for (const [key, value] of Object.entries({ worker: "fixture_stream", slot: "fixture_slot", publication: "fixture_publication" })) {
    await sql.query("SELECT set_config($1,$2,true)", [`watcher_replication.${key}`, value]);
  }
  await sql.query(grantSlot);
  await sql.query("COMMIT");
  await sql.query("INSERT INTO notes VALUES (1, 'before the watcher started')");
  const { rows: [baseline] } = await sql.query("SELECT txid::text, position::text FROM row_changes");
  const connect = async () => {
    const client = cluster.getPgClient(system.dbname, "127.0.0.1");
    await client.connect();
    return client;
  };
  const capture = "fixture-compare-only";
  let kept;
  const oldHandlers = {
    connect, connection: "fixture", kind: "something-changed", parityCaptureOnly: true,
    durableParityCapture: capture, keepState: assert.fail,
  };


  const initialized = new AbortController();
  await compareRows({}, {
    ...oldHandlers, signal: initialized.signal, onTransition: assert.fail,
    keepState(state) {
      kept = state;
      initialized.abort();
    },
  });
  assert.deepEqual(kept, { after: baseline, parity_capture: capture });
  const connection = `postgres://fixture_stream:fixture@127.0.0.1:${port}/fixture`;
  const slotPlace = async () => (await sql.query(
    "SELECT confirmed_flush_lsn::text AS lsn FROM pg_replication_slots WHERE slot_name = 'fixture_slot'",
  )).rows[0].lsn;
  let state;
  const first = [];
  const firstRun = watchForTransitions(own, {
    connection, keepState: async (value) => { state = value; },
    onTransition: async (event) => {
      first.push(event);
      if (first.length >= 2) return false;
      state = event.state;
      return true;
    },
  });
  const stopped = assert.rejects(firstRun, { reason: "replication-delivery-refused" });
  await waitFor(() => state);
  await sql.query("BEGIN; INSERT INTO notes VALUES (2, 'rolled back'); ROLLBACK;");
  await sql.query(`
    BEGIN;
    SET LOCAL ROLE fixture_writer;
    INSERT INTO notes VALUES (3, 'added');
    UPDATE notes SET words='changed' WHERE id=3;
    SET LOCAL ROLE fixture_deleter;
    DELETE FROM notes WHERE id=3;
    RESET ROLE;
    INSERT INTO calendar_tasks VALUES ('To do', '{"told_as":null}');
    COMMIT;
  `);
  await stopped;
  assert.equal(first.length, 2);
  const refusedCommit = first[1].state.logical_replication.pending.commit_lsn;
  const { rows: [{ acknowledged: advancedBeforeRetry }] } = await sql.query(
    "SELECT $1::pg_lsn >= $2::pg_lsn AS acknowledged", [await slotPlace(), refusedCommit],
  );
  assert.equal(advancedBeforeRetry, false);
  const abort = new AbortController();
  const second = [];
  const startAt = state.logical_replication.started_at;
  const retry = watchForTransitions(own, {
    connection, state, signal: abort.signal,
    keepState: async (value) => { assert.equal(value.logical_replication.started_at, startAt); state = value; },
    onTransition: async (event) => { second.push(event); state = event.state; return true; },
  });
  try {
    await waitFor(async () => {
      const { rows: [{ acknowledged }] } = await sql.query("SELECT $1::pg_lsn >= $2::pg_lsn AS acknowledged", [await slotPlace(), refusedCommit]);
      return acknowledged;
    });
  } finally {
    abort.abort();
    await retry;
  }
  const { rows } = await sql.query(`SELECT txid::text, position::text, place, change, at, before, after, changed_by
    FROM row_changes WHERE position > 1 ORDER BY position`);
  assert.deepEqual(second[0], first[1], "the refused change is retried with the same event key");
  assert.equal(second.length, 3, "the first completed delivery is not sent again");
  assert.deepEqual(second.map(({ detail }) => detail.by), ["fixture_writer", "fixture_deleter", "fixture"]);
  const accepted = [first[0], ...second];
  assert.deepEqual(accepted.map(({ detail }) => detail), rows.map((row) => ({
    where: system.dbname, place: row.place, change: row.change, at: row.at.toISOString(),
    key: `${system.dbname}:${row.txid}:${row.position}`,
    before: row.before && JSON.stringify(row.before), after: row.after && JSON.stringify(row.after), by: row.changed_by,
  })));

  const oldSeen = [];
  const stopOld = new AbortController();
  await compareRows({}, {
    ...oldHandlers, state: kept, signal: stopOld.signal,
    onTransition(event) {
      oldSeen.push(event);
      if (oldSeen.length === 2) {
        stopOld.abort();
        return false;
      }
      kept = event.state;
    },
  });
  assert.deepEqual(kept.after, { txid: rows[0].txid, position: rows[0].position });
  const restart = new AbortController();
  await compareRows({}, {
    ...oldHandlers, state: kept, signal: restart.signal,
    onTransition(event) {
      oldSeen.push(event);
      if (oldSeen.length === 5) restart.abort();
    },
  });
  assert.deepEqual(oldSeen[1], oldSeen[2], "a refused legacy change is retried with the same event key and checkpoint");
  const content = ({ state, ...event }) => event;
  assert.deepEqual([oldSeen[0], ...oldSeen.slice(2)].map(content), accepted.map(content));
  assert.equal(oldSeen.at(-1).filter_delivery, true, "an unfinished reply is kept as a filtered receipt");
  assert.ok(oldSeen.every(event => event.write_tag === "fixture-tag"));

  const live = new AbortController();
  const liveRanges = [];
  await watchRanges({}, {
    connect, connection: "fixture", credentialName: "fixture-connection", state: { after: baseline },
    signal: live.signal,
    onTransition(range) {
      liveRanges.push(range);
      live.abort();
    },
  });
  assert.equal(liveRanges.length, 1);
  assert.deepEqual(liveRanges[0].detail, {
    where: system.dbname, after: `${baseline.txid}:${baseline.position}`,
    through: `${rows.at(-1).txid}:${rows.at(-1).position}`, count: "4",
    changes_in: "row_changes", read_with: "fixture-connection",
  });
});
