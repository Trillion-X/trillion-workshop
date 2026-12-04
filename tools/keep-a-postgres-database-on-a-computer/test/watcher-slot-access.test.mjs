import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(new URL('../../run-sql-in-my-database/package.json', import.meta.url));
const { default: EmbeddedPostgres } = await import(require.resolve('embedded-postgres'));
const install = readFileSync(new URL('../read-data/watcher-slot-access.sql', import.meta.url), 'utf8');

async function installWith(db, worker = 'feed_reader', slot = 'owner_feed', publication = 'row_change_messages') {
  await db.query('BEGIN');
  try {
    for (const [key, value] of Object.entries({ worker, slot, publication })) {
      await db.query('SELECT set_config($1,$2,true)', ['watcher_replication.' + key, value]);
    }
    await db.query({ name: 'install_feed', text: install });
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

function completedPositions(rows) {
  return rows.filter(row => row.data[0] === 67).map(row => {
    const position = row.data.readBigUInt64BE(10);
    return ((position >> 32n).toString(16) + '/' + (position & 0xffffffffn).toString(16)).toUpperCase();
  });
}

test('a plain watcher can repeat and confirm only the offered commits of its own protected slot', { timeout: 60000 }, async t => {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  reservation.close();
  await once(reservation, 'close');

  const directory = await mkdtemp(join(tmpdir(), 'scoped-wal-reader-'));
  const postgres = new EmbeddedPostgres({
    databaseDir: join(directory, 'db'), port, user: 'fixture', password: 'fixture',
    persistent: false, onLog: () => {},
    // The WAL cap is left at Postgres's default (none) so the test can show the install refuses an uncapped server.
    postgresFlags: ['-c', 'wal_level=logical'],
  });
  await postgres.initialise();
  await postgres.start();
  const clients = new Set();
  t.after(async () => {
    await Promise.all([...clients].map(client => client.end()));
    await postgres.stop();
    await rmdir(directory);
  });
  async function open(database, role = null) {
    const client = postgres.getPgClient(database, '127.0.0.1');
    clients.add(client);
    await client.connect();
    if (role) await client.query('SET SESSION AUTHORIZATION ' + role);
    return client;
  }
  async function close(client) {
    clients.delete(client);
    await client.end();
  }

  const admin = await open('postgres');
  await admin.query(`
    CREATE ROLE feed_owner NOLOGIN;
    CREATE ROLE feed_reader LOGIN;
    CREATE ROLE extra_reader LOGIN;
    CREATE ROLE elevated_reader LOGIN REPLICATION;
  `);
  await postgres.createDatabase('owned_feed');
  await postgres.createDatabase('other_feed');
  await admin.query('ALTER DATABASE owned_feed OWNER TO feed_owner');
  const owner = await open('owned_feed');
  const other = await open('other_feed');
  await owner.query(`
    SET ROLE feed_owner;
    CREATE PUBLICATION row_change_messages;
    CREATE TABLE public.business_data(id integer);
    CREATE PUBLICATION includes_business_data FOR TABLE public.business_data;
    RESET ROLE;
  `);
  await other.query("SELECT pg_create_logical_replication_slot('other_feed','pgoutput')");
  const slotCount = async name => (await admin.query(
    'SELECT count(*)::int AS n FROM pg_replication_slots WHERE slot_name = $1', [name])).rows[0].n;
  await assert.rejects(installWith(owner, 'elevated_reader'), /no membership or elevated role rights/);
  await assert.rejects(installWith(owner, 'feed_reader', 'other_feed'), /not a local permanent pgoutput slot/);
  await assert.rejects(installWith(owner, 'feed_reader', 'owner_feed', 'includes_business_data'), /must be empty/);
  assert.equal(await slotCount('owner_feed'), 0, 'a refused install makes no slot');

  const capTo = async value => {
    await admin.query(`ALTER SYSTEM SET max_slot_wal_keep_size = '${value}'`);
    await admin.query('SELECT pg_reload_conf()');
    for (let i = 0; i < 50 && (await owner.query("SELECT current_setting('max_slot_wal_keep_size') AS v")).rows[0].v !== value; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  await assert.rejects(installWith(owner), /positive max_slot_wal_keep_size/);
  assert.equal(await slotCount('owner_feed'), 0, 'an uncapped server gets no slot');
  await capTo('128MB');

  await installWith(owner);
  assert.equal(await slotCount('owner_feed'), 1, 'the install makes its named slot');
  await installWith(owner);
  assert.equal(await slotCount('owner_feed'), 1, 'a repeated install keeps the one slot');
  await assert.rejects(installWith(owner, 'extra_reader'), /different database, slot, publication or login/);
  await assert.rejects(installWith(owner, 'feed_reader', 'second_feed'), /different database, slot, publication or login/);
  assert.equal(await slotCount('second_feed'), 0, 'a mismatched install makes no slot');

  const watcher = await open('owned_feed', 'feed_reader');
  const thirdParty = await open('owned_feed', 'extra_reader');
  try {
    await assert.rejects(thirdParty.query('SELECT * FROM watcher_replication.identify()'), /permission denied/);
    await assert.rejects(watcher.query('SELECT * FROM watcher_replication.feed'), /permission denied/);
    await assert.rejects(watcher.query("SELECT pg_drop_replication_slot('other_feed')"), /replication/);
    await assert.rejects(watcher.query('SELECT * FROM watcher_replication.peek(1)'), /does not hold/);
    const { rows: [identity] } = await watcher.query('SELECT * FROM watcher_replication.identify()');
    assert.match(identity.systemid, /^[0-9]+$/);
    assert.equal(identity.timeline, '1');
    assert.equal(identity.dbname, 'owned_feed');
    assert.equal(identity.slot_name, 'owner_feed');
    assert.equal(identity.publication_name, 'row_change_messages');
    assert.match(identity.xlogpos, /^[0-9A-F]+\/[0-9A-F]+$/);
    const competitor = await open('owned_feed', 'feed_reader');
    await assert.rejects(competitor.query('SELECT * FROM watcher_replication.identify()'), /does not hold/);
    await assert.rejects(watcher.query('SELECT * FROM watcher_replication.peek(257)'), /limit from 1 to 256/);

    const { rows: [initial] } = await watcher.query('SELECT * FROM watcher_replication.slot_status()');
    assert.equal(initial.database, 'owned_feed');
    assert.equal(initial.slot_type, 'logical');
    assert.equal(initial.plugin, 'pgoutput');
    assert.equal(initial.active_pid, null, 'the SQL adapter releases the walsender between polls');
    assert.equal(initial.lease_pid, watcher.processID);
    assert.equal(initial.cap_bytes, String(128 * 1024 * 1024));
    await owner.query(`
      BEGIN;
      SELECT pg_logical_emit_message(true, 'row-change.v1', 'first');
      SELECT pg_logical_emit_message(true, 'row-change.v1', 'second');
      COMMIT;
      BEGIN;
      SELECT pg_logical_emit_message(true, 'row-change.v1', 'rollback');
      ROLLBACK;
    `);
    await assert.rejects(watcher.query("SELECT watcher_replication.ack('F/F')"), /not been offered/);
    const read = async (client, limit = 1) => (await client.query('SELECT * FROM watcher_replication.peek($1)', [limit])).rows;
    const first = await read(watcher);
    assert.equal(first.filter(row => row.data[0] === 77).length, 2, 'the bounded hint includes the complete transaction');
    assert.deepEqual(await read(watcher), first, 'no acknowledgement means the exact payload is repeatable');
    const [through] = completedPositions(first);
    assert.ok(through);

    await close(watcher);
    await competitor.query('SELECT * FROM watcher_replication.identify()');
    await assert.rejects(competitor.query('SELECT watcher_replication.ack($1)', [through]), /not been offered/);
    assert.deepEqual(await read(competitor), first);
    const ack = async () => (await competitor.query('SELECT watcher_replication.ack($1)::text AS kept', [through])).rows[0].kept;
    assert.equal(await ack(), through);
    assert.equal(await ack(), through, 'the acknowledgement is idempotent');
    assert.deepEqual(await read(competitor), []);

    await owner.query("SELECT pg_logical_emit_message(true, 'row-change.v1', 'third')");
    await owner.query("SELECT pg_logical_emit_message(true, 'row-change.v1', 'fourth')");
    const batch = await read(competitor, 256);
    const [next, last] = completedPositions(batch);
    assert.ok(next && last);
    const confirm = async position => (await competitor.query(
      'SELECT watcher_replication.ack($1)::text AS at', [position],
    )).rows[0].at;
    assert.equal(await confirm(next), next, 'advancing one commit does not consume the rest of the batch');
    assert.deepEqual(completedPositions(await read(competitor)), [last]);
    assert.equal(await confirm(last), last);

    // Only the neighbouring database writes. The idle reader should offer a
    // heartbeat without advancing its slot ahead of the consumer's checkpoint.
    for (let i = 0; i < 2; i += 1) {
      await other.query("SELECT pg_logical_emit_message(true, 'other-feed.v1', 'not yours')");
      await other.query('SELECT pg_switch_wal()');
    }
    const { rows: [lagged] } = await owner.query(`SELECT
      pg_wal_lsn_diff(pg_current_wal_flush_lsn(), confirmed_flush_lsn) >= 16777216 AS behind
      FROM pg_replication_slots WHERE slot_name = 'owner_feed'`);
    assert.equal(lagged.behind, true);
    assert.deepEqual(await read(competitor), []);
    assert.equal((await competitor.query('SELECT confirmed_at FROM watcher_replication.slot_status()')).rows[0].confirmed_at, last);

    await owner.query("SELECT pg_logical_emit_message(true, 'row-change.v1', 'after-heartbeat')");
    const idleThenChange = await read(competitor, 256);
    const messages = idleThenChange.filter(row => row.data[0] === 77).map(row => row.data);
    assert.equal(messages.length, 2);
    assert.ok(messages[0].includes(Buffer.from('row-change.heartbeat.v1\0')));
    assert.ok(messages[1].includes(Buffer.from('after-heartbeat')));
    const [heartbeat, afterHeartbeat] = completedPositions(idleThenChange);
    assert.equal(await confirm(heartbeat), heartbeat);
    assert.deepEqual(completedPositions(await read(competitor)), [afterHeartbeat]);
    assert.equal(await confirm(afterHeartbeat), afterHeartbeat);

    await owner.query('SET ROLE feed_owner; ALTER PUBLICATION row_change_messages ADD TABLE public.business_data; RESET ROLE');
    await assert.rejects(read(competitor), /no longer empty/);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_replication_slots WHERE slot_name='other_feed'")).rows[0].n, 1);
  } finally {
    await close(thirdParty);
  }
});
