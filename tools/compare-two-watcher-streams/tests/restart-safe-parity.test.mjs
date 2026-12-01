import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { collectParity } from '../do-work/compare-two-watcher-streams.mjs';
import { databasePlaces, keptKeyOf, PLACES_SETUP_SQL } from '../../notice-when-something-shows-up/do-work/kept-places.mjs';
import { engineCarrier } from '../../notice-when-something-shows-up/do-work/tell-the-engine.mjs';
import { watchForTransitions } from '../../notice-when-something-shows-up/do-work/mechanisms/postgres-logical-replication.mjs';

const schema = readFileSync(new URL('../read-data/parity-store.sql', import.meta.url), 'utf8');
const capture = 'restart-proof';
const tool = 'tool:notice-when-something-shows-up';
const source = 'fixture-connection';
const addressLabel = 'where::something-changed';
const wake = side => `proof/${side}`;
const keeper = side => keptKeyOf({ wake: wake(side), addressLabel }).as;
const openKey = 'postgres:101:11';
const closeKey = 'postgres:102:12';
const rule = { slot: 'fixture_slot', publication: 'fixture_publication', cutover_capture: capture, health_seconds: 3600 };

const lostConnection = () => Object.assign(new Error('worker connection reset'), { code: 'ECONNRESET' });
const sqlClient = db => ({ query: (sql, params) => db.query(sql, params) });

function worker(db, side, incarnation, { client = sqlClient(db), reconnect } = {}) {
  const places = databasePlaces({
    client, reconnect, tool, where: source, keptOn: 'fixture-host', run: `${side}:${incarnation}`,
  });
  return engineCarrier({
    places, wake: wake(side), waiters: [],
    parity: { capture, side, durable: true, ...(side === 'old' ? { capture_only: true } : {}) },
    say: line => assert.equal(JSON.parse(line).watcher_parity, undefined, 'durable proof depends on session output'),
    fetchImpl: () => assert.fail('comparison-only change hit the engine'),
  });
}

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(PLACES_SETUP_SQL);
  // Match the single prepared statement the database owner uses to install it.
  await db.query('DO $setup$ BEGIN\n' + schema + '\nEND $setup$');
  await db.query('DO $setup$ BEGIN\n' + schema + '\nEND $setup$');
  await db.exec(`CREATE FUNCTION watcher_parity.mark_boundary(text, text)
    RETURNS TABLE(event_key text, emitted_at timestamptz)
    LANGUAGE sql AS $$ SELECT '${openKey}'::text, '2026-11-27 12:00:00-06'::timestamptz $$`);
  await db.query(`INSERT INTO watcher_parity.captures(id, source, cursors, durable_keepers)
    VALUES($1,$2,'{}',jsonb_build_object(
      'old',jsonb_build_object('key',$3::text,'role',session_user),
      'shadow',jsonb_build_object('key',$4::text,'role',session_user)))`,
  [capture, source, keeper('old'), keeper('shadow')]);
  const report = async () => (await db.query('SELECT watcher_parity.report($1) AS report', [capture])).rows[0].report;
  const rows = async () => (await db.query(
    'SELECT side,event_key,observations,conflict FROM watcher_parity.receipts ORDER BY side,position',
  )).rows;
  const open = async () => (await db.query('SELECT * FROM watcher_parity.open_durable($1)', [capture])).rows[0];
  const finish = () => db.query(`UPDATE watcher_parity.captures SET closed_at='2026-11-28 12:00:00-06',close_key=$2,
    old_through_byte=0,shadow_through_byte=0,old_complete=true,old_horizon='105',boundary_xmax='104',
    close_lsn='0/41',shadow_flush_lsn='0/4F',source_count=2 WHERE id=$1`, [capture, closeKey]);
  return { db, report, rows, open, finish };
}

function initialShadow() {
  return { logical_replication: {
    slot: rule.slot, publication: rule.publication, systemid: '123456789', timeline: '1', database: 'postgres',
    started_at: '0/A', committed_at: '0/A', cutover_capture: capture,
  } };
}

function record(side, key, { position = key.split(':').at(-1), words = 'one change', state } = {}) {
  const txid = key.split(':').at(-2);
  return {
    addressLabel, eventKey: key,
    payload: { kind: 'something-changed', where: source, key, place: 'notes', change: 'added', after: words },
    state: state ?? (side === 'old'
      ? { parity_capture: capture, after: { txid, position } }
      : { logical_replication: { ...initialShadow().logical_replication,
        pending: { commit_lsn: '0/31', ordinal: 1, key } } }),
  };
}

async function arm(f) {
  const old = worker(f.db, 'old', 'setup');
  const shadow = worker(f.db, 'shadow', 'setup');
  await assert.rejects(f.open(), /checkpoints must be ready/);
  await old.keepState(addressLabel, { parity_capture: capture, after: null });
  await shadow.keepState(addressLabel, initialShadow());
  assert.equal((await f.open()).event_key, openKey);
  assert.equal((await f.open()).event_key, openKey, 'opening is idempotent');
  return { old, shadow };
}

test('the incumbent capture can remain unopened, and the collector reads durable reports without sessions', async t => {
  const f = await fixture(t);
  const old = worker(f.db, 'old', 'before-opening');
  await old.writeRecord(record('old', 'postgres:100:10'));
  assert.deepEqual(await f.rows(), [], 'pre-opening movement keeps only the checkpoint');
  await arm(f);
  assert.equal(await collectParity(capture, {
    readCapture: async () => ({ durable: true }),
    readPage: () => assert.fail('a durable window has no output frontier'),
    report: f.report,
  }).then(result => result.status), 'collecting');
  const refused = await f.db.query("SELECT watcher_parity.keep_page($1,0,'{}','[]','session ended') AS kept", [capture]);
  assert.equal(refused.rows[0].kept, false, 'a stale byte collector cannot fail the durable window');
});

test('a crash before writing either half leaves neither, and a lost commit response never doubles a receipt', async t => {
  const f = await fixture(t);
  await arm(f);
  const working = sqlClient(f.db);
  const crashing = worker(f.db, 'old', 'crash', {
    client: { async query(sql, params) {
      if (sql.includes('keep_observation')) throw lostConnection();
      return working.query(sql, params);
    } },
  });
  await assert.rejects(crashing.writeRecord(record('old', openKey)), /could not|unreachable|connection reset/);
  assert.deepEqual(await f.rows(), []);
  const recovering = worker(f.db, 'old', 'recover', {
    client: { async query(sql, params) {
      const answer = await working.query(sql, params);
      if (sql.includes('keep_observation')) throw lostConnection();
      return answer;
    } },
    reconnect: async () => working,
  });
  assert.equal((await recovering.readCurrent(addressLabel, null, source)).state.after, null);
  await recovering.writeRecord(record('old', openKey));
  assert.deepEqual(await f.rows(), [{ side: 'old', event_key: openKey, observations: 1, conflict: false }]);
  assert.equal((await recovering.readCurrent(addressLabel)).state.after.position, '11');
});

test('a broken receipt rolls back the checkpoint, and a stale worker cannot write after a new worker claims it', async t => {
  const f = await fixture(t);
  const first = await arm(f);
  const corrupt = worker(f.db, 'old', 'corrupt', {
    client: { query(sql, params) {
      if (sql.includes('keep_observation')) {
        const receipt = { ...JSON.parse(params[6]), digest: 'invalid' };
        params[2] = JSON.stringify({ ...JSON.parse(params[2]), parity_receipt: receipt });
        params[6] = JSON.stringify(receipt);
      }
      return f.db.query(sql, params);
    } },
  });
  await assert.rejects(corrupt.writeRecord(record('old', openKey)), /check constraint/);
  assert.deepEqual(await f.rows(), []);
  const successor = worker(f.db, 'old', 'next');
  assert.equal((await successor.readCurrent(addressLabel)).state.after, null);
  await assert.rejects(first.old.writeRecord(record('old', openKey)), error => error.placeTaken === true);
  await successor.writeRecord(record('old', openKey));
  await successor.writeRecord(record('old', openKey, { words: 'conflicting repeat' }));
  assert.deepEqual(await f.rows(), [{ side: 'old', event_key: openKey, observations: 2, conflict: true }]);
});

test('receipt and state-only checkpoint writes require synchronous commit even with an asynchronous session default', async t => {
  const f = await fixture(t);
  const { old } = await arm(f);
  async function withAsyncCommit(write) {
    await f.db.query('BEGIN');
    try {
      await f.db.query('SET LOCAL synchronous_commit = off');
      await write();
      assert.equal((await f.db.query('SHOW synchronous_commit')).rows[0].synchronous_commit, 'on');
      await f.db.query('COMMIT');
    } catch (error) {
      await f.db.query('ROLLBACK');
      throw error;
    }
  }
  await withAsyncCommit(() => old.writeRecord(record('old', openKey)));
  await withAsyncCommit(() => old.keepState(addressLabel, record('old', openKey).state));
  assert.equal((await f.rows())[0].observations, 1);
});

test('the receipt function refuses a valid checkpoint and event from a login outside the capture binding', async t => {
  const f = await fixture(t);
  const { old } = await arm(f);
  await f.db.query("UPDATE watcher_parity.captures SET durable_keepers = jsonb_set(durable_keepers, '{old,role}', '\"another_login\"') WHERE id = $1",
    [capture]);
  await assert.rejects(old.writeRecord(record('old', openKey)), /does not belong to the durable comparison/);
  assert.deepEqual(await f.rows(), []);
  const replacement = worker(f.db, 'old', 'after-refusal');
  assert.equal((await replacement.readCurrent(addressLabel)).state.after, null);
});

function frame(type, lsn, payload) {
  const wire = Buffer.alloc(25);
  wire.write('w');
  if (type === 'B' || type === 'C') {
    const packet = Buffer.alloc(type === 'B' ? 21 : 26);
    packet.write(type);
    packet.writeBigUInt64BE(BigInt(lsn), type === 'B' ? 1 : 2);
    if (type === 'B') packet.writeUInt32BE(payload, 17);
    else packet.writeBigUInt64BE(BigInt(payload), 10);
    return Buffer.concat([wire, packet]);
  }
  const body = Buffer.from(JSON.stringify(payload));
  const prefix = 'row-change.v1';
  const header = Buffer.alloc(15 + prefix.length);
  header.write('M');
  header[1] = 1;
  header.write(prefix, 10);
  header.writeUInt32BE(body.length, 11 + prefix.length);
  return Buffer.concat([wire, header, body]);
}

function wal(key, begin, end) {
  const [where, txid, position] = key.split(':');
  return [
    frame('B', begin, Number(txid)),
    frame('M', begin, { where, txid, position, place: 'notes', change: 'added',
      at: '2026-11-27T18:00:00Z', before: null, after: {}, changed_by: 'writer' }),
    frame('C', begin, end),
  ];
}

async function logical(carrier, frames, beforeCommit, ack, confirmed = '0/A') {
  const stop = new AbortController();
  const kept = await carrier.readCurrent(addressLabel, null, source);
  return watchForTransitions(rule, {
    durableState: true, durableParityCapture: capture, signal: stop.signal, state: kept?.state,
    connection: 'fixture', onTrouble: () => true,
    openPostgres: async () => ({
      system: { systemid: '123456789', timeline: 1, dbname: 'postgres', xlogpos: '0/90' },
      slotStatus: async () => ({ slot_type: 'logical', plugin: 'pgoutput', database: 'postgres',
        wal_status: 'reserved', safe_wal_bytes: '1000', cap_bytes: '2000', confirmed_at: confirmed }),
      subscribe: () => {
        const stream = Readable.from(frames);
        return { frames: stream, acknowledge: end => ack(end, stop), stop: () => stream.destroy() };
      },
      close: async () => {},
    }),
    keepState: async state => {
      await beforeCommit(state);
      await carrier.keepState(addressLabel, state);
    },
    onTransition: async event => {
      await carrier.writeRecord(record('shadow', event.event_key, { state: event.state }));
      return true;
    },
  });
}

test('the logical watcher resumes after a receipt, after the commit checkpoint, and after slot acknowledgement', async t => {
  const f = await fixture(t);
  const { old } = await arm(f);
  await old.writeRecord(record('old', openKey));
  await old.writeRecord(record('old', closeKey));
  const first = worker(f.db, 'shadow', 'after-event');
  const stream = wal(openKey, 49, 61);
  await assert.rejects(logical(first, stream, () => { throw lostConnection(); },
    () => assert.fail('uncommitted position was acknowledged')), /replication.*failed/i);
  assert.deepEqual((await f.rows()).filter(r => r.side === 'shadow').map(r => r.event_key), [openKey]);
  const second = worker(f.db, 'shadow', 'before-ack');
  await assert.rejects(logical(second, stream, () => {}, end => {
    assert.equal(end, 61n);
    throw lostConnection();
  }), /replication.*failed/i);
  const third = worker(f.db, 'shadow', 'after-ack');
  const acks = [];
  await logical(third, [...stream, ...wal(closeKey, 65, 79)], () => {}, (end, stop) => {
    acks.push(end);
    if (end === 79n) stop.abort();
  });
  assert.deepEqual(acks, [61n, 79n]);
  assert.deepEqual((await f.rows()).map(r => r.observations), [1, 1, 1, 1]);
  const fourth = worker(f.db, 'shadow', 'slot-retained');
  await logical(fourth, wal(closeKey, 65, 79), () => assert.fail('an acknowledged commit was kept again'), (end, stop) => {
    assert.equal(end, 79n);
    stop.abort();
  }, '0/4F');
  await f.finish();
  assert.equal((await f.report()).status, 'matched');
  const { rows } = await f.db.query('SELECT watcher_parity.seal($1) AS seal', [capture]);
  assert.equal(rows[0].seal.status, 'matched');
});
