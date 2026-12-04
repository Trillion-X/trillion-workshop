// The row-changes leaf: each read tells one range (after, through, count) of the changes it found, in (txid, position)
// order below the horizon; a refused range is read again from the same place, the kept place resumed after a restart, a
// NOTIFY waking it before look_again. Over a stand-in client and over a real change table (PGlite): 2,000 changes are one
// fact, and 200,000 are ranges of at most RANGE_LIMIT, told back to back in order. Made-up rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { RANGE_LIMIT, beforeSql, clientOptions, countSinceSql, describeMechanism, firstSinceSql, heldBackSql, heldBackWords, nowSql, rangeKey, rangeSql, readSettings, watchForTransitions } from '../do-work/mechanisms/row-changes.mjs';
import { factOf } from '../do-work/tell-the-engine.mjs';
import { THIS_TOOL, troublePayload } from '../do-work/emit-arrival-fact.mjs';

const change = (txid, position, at = '2026-11-18T14:00:00Z', table_name = 'notes') => ({ txid: String(txid), position: String(position), at, table_name });
const order = (a, b) => Number(BigInt(a.txid) - BigInt(b.txid)) || Number(BigInt(a.position) - BigInt(b.position));
const afterPlace = (txid, position) => row => txid === null || BigInt(row.txid) > BigInt(txid) || (row.txid === txid && BigInt(row.position) > BigInt(position));
// A stand-in client: answers each read from the committed changes it holds, and can announce on a channel.
function client(changes) {
  const asked = [];
  const listeners = [];
  const stand = {
    asked, changes,
    on: (kind, listener) => listeners.push(listener),
    notify: channel => listeners.forEach(listener => listener({ channel })),
    // What the look for held-back changes answers, look by look (the last one again once they run out).
    held: [{ xmin: '1', waiting: 0, database: 'p_made_up', holder: null }],
    query: async (sql, params = []) => {
      if (sql.includes('AS waiting')) {
        const held = asked.held = (asked.held ?? 0) + 1;
        const next = stand.held[Math.min(held, stand.held.length) - 1];
        if (next instanceof Error) throw next;
        return { rows: [next] };
      }
      if (sql.startsWith('LISTEN')) { asked.push(sql); return { rows: [] }; }
      if (sql.includes('AS count')) {
        // One read's range: how many changes after the place, and the newest of them.
        asked.push(params);
        const found = changes.filter(afterPlace(params[0], params[1])).sort(order);
        const newest = found.at(-1);
        return { rows: newest ? [{ count: String(found.length), txid: newest.txid, position: newest.position, database: 'p_made_up' }] : [] };
      }
      if (sql.includes('GROUP BY')) {
        const counts = {};
        for (const row of changes.filter(afterPlace(params[0], params[1]))) counts[row.table_name] = (counts[row.table_name] ?? 0) + 1;
        return { rows: Object.entries(counts).sort().map(([table_name, n]) => ({ table_name, changes: n })) };
      }
      if (sql.includes('at >= $1')) {
        // The first change committed at or after a replay time.
        const first = changes.filter(row => Date.parse(row.at) >= Date.parse(params[0])).sort(order)[0];
        return { rows: first ? [{ txid: first.txid, position: first.position }] : [] };
      }
      if (sql.includes('(txid, position) <')) {
        // The change just before a place.
        const [txid, position] = params;
        const before = changes.filter(row => !afterPlace(txid, String(BigInt(position) - 1n))(row)).sort(order).at(-1);
        return { rows: before ? [{ txid: before.txid, position: before.position }] : [] };
      }
      // The newest committed change: where a reader with no kept place starts.
      asked.push('NOW');
      const newest = [...changes].sort(order).at(-1);
      return { rows: newest ? [{ txid: newest.txid, position: newest.position }] : [] };
    },
    end: async () => {},
  };
  return stand;
}
const run = async (stand, { state = null, tell = async () => true, stopAfter = 1, settings = {}, durableParityCapture, parityCapture, say } = {}) => {
  const control = new AbortController();
  const told = [];
  let kept = null;
  const done = watchForTransitions({ look_again_seconds: 3600, from_the_start: true, ...settings }, {
    connection: 'postgresql://made-up', connect: async () => stand, signal: control.signal, state, durableParityCapture, parityCapture,
    where: 'notes-connection', credentialName: 'notes-connection', say: say ?? (() => {}),
    keepState: async value => { kept = value; },
    onTransition: async transition => { const ok = await tell(transition); if (ok !== false) told.push(transition); if (told.length >= stopAfter) control.abort(); return ok; },
  });
  return { done, control, told, kept: () => kept };
};
const rangeOf = item => [item.detail.after, item.detail.through, item.detail.count];

test('it declares its fields and reads its settings, refusing a table name that is not a plain name', () => {
  assert.deepEqual(describeMechanism().detail_fields, ['where', 'after', 'through', 'count', 'changes_in', 'read_with']);
  assert.deepEqual(describeMechanism().conditions, ['became-reachable']);
  assert.deepEqual(readSettings({}), { connection_fd: 4, table: 'row_changes', channel: 'row_changes', look_again_ms: 30000, held_back_ms: 120000, from_the_start: false, replay_from: null, replay_after: null, replay_through: null, dry_run: false });
  assert.equal('most_per_read' in readSettings({ most_per_read: 5, batch: 1, tables: ['notes'] }), false, 'nothing splits or limits a read');
  assert.equal(readSettings({ from_the_start: 'yes' }).from_the_start, false, 'only true replays the table');
  assert.equal(readSettings({ replay_from: '2026-11-21T05:00:00-06:00' }).replay_from, '2026-11-21T05:00:00-06:00');
  assert.equal(readSettings({ replay_from: 'this morning' }).replay_from, null, 'a time that does not parse is no replay');
  assert.equal(readSettings({ replay_after: '9:10' }).replay_after, '9:10');
  assert.equal(readSettings({ replay_after: '9;10' }).replay_after, null);
  assert.throws(() => readSettings({ replay_through: '9:10' }), /needs its own txid:position and a replay_after/);
  assert.throws(() => readSettings({ replay_after: '9:1', replay_through: '9;10' }), /needs its own txid:position/);
  assert.throws(() => readSettings({ replay_after: '9:1', replay_through: '9:2', replay_from: '2026-11-21' }), /without replay_from/);
  assert.throws(() => readSettings({ replay_after: '10:2', replay_through: '10:2' }), /must be after replay_after/);
  assert.throws(() => readSettings({ replay_after: '10:1', replay_through: '9:99' }), /must be after replay_after/);
  assert.throws(() => readSettings({ replay_after: '10:1', replay_through: '18446744073709551616:2' }), /must fit PostgreSQL/);
  assert.throws(() => readSettings({ replay_after: '10:1', replay_through: '11:9223372036854775808' }), /must fit PostgreSQL/);
  assert.equal(readSettings({ held_back_seconds: 5 }).held_back_ms, 5000);
  assert.equal(readSettings({ table: 'x; DROP TABLE y' }).table, 'row_changes');
  assert.match(rangeSql('row_changes'), /WITH h AS \(SELECT coalesce\(\(SELECT min\(x\) FROM pg_snapshot_xip\(pg_current_snapshot\(\)\) x/, 'the horizon is this database\'s own');
  assert.match(rangeSql('row_changes'), /a\.datname <> current_database\(\)\)\),\s+pg_snapshot_xmax\(pg_current_snapshot\(\)\)\)/, 'only a transaction placed in another database is left out');
  assert.doesNotMatch(rangeSql('row_changes'), /pg_snapshot_xmin/, 'never the server\'s horizon');
  assert.equal(rangeSql('row_changes').match(/\(SELECT horizon FROM h\)/g).length, 1, 'the count and the last change are read from one window under one horizon');
  assert.match(rangeSql('row_changes'), /ORDER BY w\.txid DESC, w\.position DESC LIMIT 1/);
  assert.doesNotMatch(rangeSql('row_changes'), /c\.position LIMIT \d+/, 'a replay reads its whole window');
  assert.match(rangeSql('row_changes', false, RANGE_LIMIT), new RegExp(`ORDER BY c\\.txid, c\\.position LIMIT ${RANGE_LIMIT}\\)`), 'a live read walks the index from its place and stops at RANGE_LIMIT');
  assert.equal(rangeKey('p', { txid: '9', position: '3' }), 'p:9:3');
  assert.equal(rangeKey('p', { txid: '9', position: '3' }, { replay: true, after: null }), 'p:9:3:after:start');
});

test('a burst is one fact: every change after the place, through the newest, counted, under the newest change\'s key', async () => {
  const stand = client([change(10, 2), change(9, 3), change(10, 1)]);
  const lines = [];
  const { done, told, kept } = await run(stand, { say: line => lines.push(JSON.parse(line)) });
  await done;
  assert.equal(told.length, 1);
  assert.deepEqual(rangeOf(told[0]), ['', '10:2', '3']);
  assert.equal(told[0].event_key, 'p_made_up:10:2');
  assert.deepEqual(told[0].detail, { where: 'p_made_up', after: '', through: '10:2', count: '3', changes_in: 'row_changes', read_with: 'notes-connection' });
  assert.deepEqual(told[0].observed_identity, { where: 'p_made_up' });
  assert.deepEqual(kept(), { after: { txid: '10', position: '2' } });
  assert.deepEqual(lines, [{ 'row-changes': 'notes-connection', told: 3, through: '10:2' }]);
  assert.equal(stand.asked[0], 'LISTEN row_changes');
});

test('the fact the carrier tells holds six text fields and no row', () => {
  const transition = { detail: { where: 'p_made_up', after: '9:1', through: '10:2', count: '3', changes_in: 'row_changes', read_with: 'notes-connection' } };
  const payload = { kind: 'something-changed', ...transition.detail };
  const fact = factOf({ addressLabel: 'where::something-changed', payload }, 'where::something-changed@p_made_up:10:2');
  assert.deepEqual(fact, { kind: 'something-changed', event_id: 'where::something-changed@p_made_up:10:2',
    payload: { where: 'p_made_up', after: '9:1', through: '10:2', count: '3', changes_in: 'row_changes', read_with: 'notes-connection' } });
});

test('a refused range is read again from the same place, with the changes made since, and nothing is told twice', async () => {
  const stand = client([change(1, 1), change(2, 2)]);
  let refusals = 1;
  const { done, told, control } = await run(stand, { stopAfter: 1, settings: { look_again_seconds: 1 },
    tell: async item => { if (refusals-- > 0) { stand.changes.push(change(3, 3)); return false; } return true; } });
  setTimeout(() => control.abort(), 3000);
  await done;
  assert.deepEqual(told.map(rangeOf), [['', '3:3', '3']]);
});

test('a restart resumes after the kept place and tells nothing twice', async () => {
  const stand = client([change(1, 1), change(2, 2)]);
  const first = await run(stand);
  await first.done;
  assert.deepEqual(first.kept(), { after: { txid: '2', position: '2' } });
  stand.changes.push(change(3, 3), change(3, 4));
  const again = await run(stand, { state: first.kept() });
  await again.done;
  assert.deepEqual(again.told.map(rangeOf), [['2:2', '3:4', '2']]);
});

test('a NOTIFY on its channel reads at once instead of waiting, and one that came while a range was told reads again at once', async () => {
  const stand = client([]);
  const { done, told } = await run(stand, { stopAfter: 2, tell: async item => { if (item.detail.through === '5:5') { stand.changes.push(change(6, 1)); stand.notify('row_changes'); } return true; } });
  await new Promise(resolve => setTimeout(resolve, 20));
  stand.changes.push(change(5, 5));
  stand.notify('other_channel');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(told.length, 0, 'another channel does not wake it');
  stand.notify('row_changes');
  await done;
  assert.deepEqual(told.map(rangeOf), [['', '5:5', '1'], ['5:5', '6:1', '1']]);
});

test('a replay from a time is one range from the change before the first one at or after it, and leaves the live place alone', async () => {
  const stand = client([change(9, 1, '2026-11-18T14:00:00Z'), change(9, 2, '2026-11-18T15:00:00Z'), change(9, 3, '2026-11-18T15:30:00Z'), change(10, 1, '2026-11-18T16:00:00Z')]);
  const live = { after: { txid: '12', position: '8' } };
  const { done, told, kept } = await run(stand, { state: live, settings: { replay_from: '2026-11-18T15:00:00Z' } });
  assert.deepEqual(await done, { from: '9:1', through: '10:1', changes: 3, stopped: 'caught-up' });
  assert.deepEqual(told.map(rangeOf), [['9:1', '10:1', '3']]);
  assert.equal(told[0].event_key, 'p_made_up:10:1:after:9:1', 'a replay is never taken for the live range that ends at the same change');
  assert.deepEqual(told[0].state, { ...live, retention: { replay_from: '2026-11-18T15:00:00Z', replay_after: null } });
  assert.deepEqual(kept(), { ...live, retention: { replay_from: '2026-11-18T15:00:00Z', replay_after: null }, replayed_from: '2026-11-18T15:00:00Z' });
  const again = await run(stand, { state: live, settings: { replay_from: '2026-11-18T15:00:00Z' } });
  await again.done;
  assert.equal(again.told[0].event_key, told[0].event_key, 'told again, the same replay is the same fact');
});

test('a replay after a place is one range from there; a dry run counts it per table and tells nothing', async () => {
  const stand = client([change(9, 1), change(9, 2, undefined, 'tasks'), change(9, 3)]);
  const after = await run(stand, { settings: { replay_after: '9:1' } });
  assert.deepEqual(await after.done, { from: '9:1', through: '9:3', changes: 2, stopped: 'caught-up' });
  const dry = await run(stand, { settings: { replay_after: '9:1', dry_run: true } });
  assert.deepEqual(await dry.done, { dry_run: true, from: '9:1', changes: { notes: 1, tasks: 1 } });
  assert.deepEqual(dry.told, []);
});

test('a durable per-change comparison is refused: a range has no change by change to compare', async () => {
  await assert.rejects(run(client([]), { durableParityCapture: 'fresh-capture' }).then(started => started.done), /tells ranges, which have no per-change comparison/);
});

test('a per-change comparison that is not durable is refused at start too, before anything is read or told', async () => {
  // Elestio Dec 2 2026: a cutover parity input left on a range waiter made every append throw and the place never move.
  let connected = false;
  const stand = client([]);
  const control = new AbortController();
  const told = [];
  await assert.rejects(watchForTransitions({ look_again_seconds: 3600, from_the_start: true }, {
    connection: 'postgresql://made-up', connect: async () => { connected = true; return stand; }, signal: control.signal,
    parityCapture: 'cutover-capture', where: 'notes-connection', credentialName: 'notes-connection', say: () => {},
    onTransition: async transition => { told.push(transition); return true; },
  }), /switch it on without parity/);
  assert.equal(connected, false);
  assert.deepEqual(told, []);
});

/** A real change table of `n` changes (PGlite), in transactions of `per` changes each, the watcher reading it once. */
async function realTable(n, per = 1000) {
  const db = new PGlite();
  await db.exec(`CREATE TABLE row_changes (txid xid8, position bigint, at timestamptz DEFAULT now(), table_name text, op text, before jsonb, after jsonb, PRIMARY KEY (txid, position))`);
  await db.query(`INSERT INTO row_changes (txid, position, table_name, op, after)
    SELECT (100 + (g - 1) / $2)::text::xid8, g, 'notes', 'INSERT', jsonb_build_object('id', g) FROM generate_series(1, $1::int) g`, [n, per]);
  const stand = { on: () => {}, query: (sql, params) => db.query(sql, params), end: async () => {} };
  return { db, stand };
}

test('a replay can retell precisely one historical change without moving a live waiter', async () => {
  const { db, stand } = await realTable(6, 2);
  const state = { after: { txid: '102', position: '6' } };
  const settings = { replay_after: '100:2', replay_through: '101:3' };
  try {
    const dry = await run(stand, { state, settings: { ...settings, dry_run: true } });
    assert.deepEqual(await dry.done, { dry_run: true, from: '100:2', changes: { notes: 1 } });
    assert.deepEqual(dry.told, []);
    const first = await run(stand, { state, settings });
    assert.deepEqual(await first.done, { from: '100:2', through: '101:3', changes: 1, stopped: 'caught-up' });
    assert.deepEqual(first.told.map(rangeOf), [['100:2', '101:3', '1']]);
    assert.deepEqual(first.kept().after, state.after);
    const again = await run(stand, { state, settings: { replay_after: '0100:002', replay_through: '0101:003' } });
    await again.done;
    assert.equal(again.told[0].event_key, first.told[0].event_key);
  } finally {
    await db.close();
  }
});

test('a bounded replay with a missing end refuses before it tells a partial range', async () => {
  const { db, stand } = await realTable(4, 2);
  try {
    const attempt = await run(stand, { settings: { replay_after: '100:2', replay_through: '102:5' } });
    await assert.rejects(attempt.done, /replay_through 102:5 is not visible/);
    assert.deepEqual(attempt.told, []);
  } finally {
    await db.close();
  }
});

for (const n of [2000, 200000]) {
  test(`${n.toLocaleString('en-US')} changes in the change table are told as ranges of at most RANGE_LIMIT, back to back, with the right after, through and count`, async () => {
    const { db, stand } = await realTable(n);
    try {
      const told = [];
      const control = new AbortController();
      const done = watchForTransitions({ look_again_seconds: 1, from_the_start: true }, {
        connection: 'postgresql://made-up', connect: async () => stand, signal: control.signal, credentialName: 'notes-connection', say: () => {},
        onTransition: async transition => { told.push(transition); setTimeout(() => control.abort(), 1500); return true; },
      });
      await done;
      const last = `${100 + Math.floor((n - 1) / 1000)}:${n}`;
      const placeOfPosition = position => `${100 + Math.floor((position - 1) / 1000)}:${position}`;
      assert.equal(told.length, Math.ceil(n / RANGE_LIMIT), 'one fact per RANGE_LIMIT changes, and the read after the last finds nothing new');
      told.forEach((transition, index) => {
        const through = Math.min(n, (index + 1) * RANGE_LIMIT);
        assert.deepEqual(rangeOf(transition), [index === 0 ? '' : placeOfPosition(index * RANGE_LIMIT), placeOfPosition(through),
          String(through - index * RANGE_LIMIT)], `range ${index} starts where the one before it ended`);
        assert.ok(Object.values(transition.detail).every(value => Buffer.byteLength(value) <= 1024));
      });
      assert.equal(told.at(-1).event_key, `postgres:${last}`);
      const capped = (await db.query(rangeSql('row_changes', false, RANGE_LIMIT), [null, null])).rows;
      assert.equal(capped[0].count, String(Math.min(n, RANGE_LIMIT)), 'a live read from no place reads at most RANGE_LIMIT changes');
      const from = (await db.query(rangeSql('row_changes'), ['150', '50000'])).rows;
      if (n === 200000) assert.deepEqual(from, [{ count: String(n - 50000), txid: '299', position: String(n), database: 'postgres' }], 'a kept place counts only what comes after it');
    } finally {
      await db.close();
    }
  });
}

test('the SQL orders transaction IDs and positions numerically across digit boundaries', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE notes (txid xid8, position bigint, at timestamptz, table_name text, op text, before jsonb, after jsonb);
      INSERT INTO notes (txid, position, at, table_name) VALUES
        ('9', 9, '2026-11-18T13:00:00Z', 'a'), ('10', 9, '2026-11-18T14:00:00Z', 'a'), ('10', 10, '2026-11-18T15:00:00Z', 'b');
    `);
    assert.deepEqual((await db.query(nowSql('notes'))).rows, [{ txid: '10', position: '10' }]);
    assert.deepEqual((await db.query(firstSinceSql('notes'), ['2026-11-18T12:00:00Z'])).rows, [{ txid: '9', position: '9' }]);
    assert.deepEqual((await db.query(beforeSql('notes'), ['10', '10'])).rows, [{ txid: '10', position: '9' }]);
    assert.deepEqual((await db.query(rangeSql('notes'), ['9', '9'])).rows.map(({ count, txid, position }) => [count, txid, position]), [['2', '10', '10']]);
    assert.deepEqual((await db.query(countSinceSql('notes'), [null, null])).rows, [{ table_name: 'a', changes: 2 }, { table_name: 'b', changes: 1 }]);
  } finally {
    await db.close();
  }
});

test("a sandboxed run reaches the database only through the run's proxy: each connection is one CONNECT to the database's host and port", async () => {
  const { createServer } = await import("node:net");
  const asked = [];
  const proxy = createServer((socket) => socket.once("data", (chunk) => { asked.push(chunk.toString("latin1").split("\r\n")[0]); socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); }));
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    assert.deepEqual(await clientOptions("postgres://db.example.test:5432/rows", undefined), { connectionString: "postgres://db.example.test:5432/rows" });
    const options = await clientOptions("postgres://db.example.test:5432/rows", `http://127.0.0.1:${proxy.address().port}`);
    const tunnel = options.stream().connect(5432, "db.example.test");
    const refused = await new Promise((resolve) => tunnel.once("error", resolve));
    assert.match(refused.message, /the run's proxy did not open db\.example\.test:5432 \(answered 403\)/);
    assert.deepEqual(asked, ["CONNECT db.example.test:5432 HTTP/1.1"]);
  } finally {
    proxy.close();
  }
});

// Changes held back: committed changes wait behind a transaction still running on the server (Nov 20 2026, 7:29:55 to 7:41
// AM CST, one idle session on another database held every row change on the Mac back for 11 minutes, and nothing said so).
const holding = (xmin, waiting, holder = { pid: 415254, database: 'p_other', state: 'idle in transaction', since: '2026-11-20T13:29:55Z' }) =>
  ({ xmin: String(xmin), waiting, database: 'p_made_up', holder });
/** Run the leaf over `held` looks, one a second of made-up time (look_again 1 s, held_back 3 s), and answer its troubles. */
async function looks(held, { looks: count = held.length, settings = {} } = {}) {
  const stand = client([]);
  stand.held = held;
  let at = Date.parse('2026-11-20T13:30:00Z');
  const troubles = [];
  const control = new AbortController();
  const done = watchForTransitions({ look_again_seconds: 1, held_back_seconds: 3, from_the_start: true, ...settings }, {
    connection: 'postgresql://made-up', connect: async () => stand, signal: control.signal,
    now: () => at, onTrouble: async trouble => { troubles.push(trouble); return true; }, onTransition: async () => true,
  });
  for (let look = 0; look < count; look += 1) {
    while ((stand.asked.held ?? 0) <= look) await new Promise(resolve => setTimeout(resolve, 5));
    at += 1000;
    stand.notify('row_changes');
  }
  control.abort();
  await done;
  return troubles;
}

test('changes held back past held_back_seconds are told once, naming the session that holds them', async () => {
  const troubles = await looks([holding(7, 2), holding(7, 2), holding(7, 3), holding(7, 3), holding(7, 3), holding(7, 4), holding(7, 4)]);
  assert.equal(troubles.length, 1, 'told once while the same transaction holds them');
  assert.equal(troubles[0].event_key, 'p_made_up:held-back:7');
  assert.equal(troubles[0].cause, 'row-changes-held-back');
  assert.match(troubles[0].said, /^3 committed changes have waited in p_made_up for 1 min/);
  assert.match(troubles[0].said, /session 415254 on p_other \(idle in transaction since 2026-11-20T13:29:55.000Z\)/);
});

test('a quiet database, a hold shorter than held_back_seconds, and a horizon that moves on tell nothing', async () => {
  assert.deepEqual(await looks([holding(7, 0), holding(7, 0), holding(7, 0), holding(7, 0), holding(7, 0)]), [], 'nothing waits: an unmoving horizon is a quiet database');
  assert.deepEqual(await looks([holding(7, 1), holding(7, 1), holding(8, 0), holding(8, 0), holding(8, 0)]), [], 'ended within its time');
  assert.deepEqual(await looks([holding(7, 1), holding(8, 1), holding(9, 1), holding(10, 1), holding(11, 1)]), [], 'each look waits behind a newer transaction: changes keep flowing');
});

test('a second hold after the first ended is told again, and a look that fails changes nothing', async () => {
  const troubles = await looks([holding(7, 1), new Error('permission denied for pg_stat_activity'), holding(7, 1), holding(7, 1), holding(7, 1),
    holding(9, 0), holding(12, 1), holding(12, 1), holding(12, 1), holding(12, 1)]);
  assert.deepEqual(troubles.map(trouble => trouble.event_key), ['p_made_up:held-back:7', 'p_made_up:held-back:12']);
});

test('a holder this login may not see is said so, and the read names its own horizon and server-wide sessions', () => {
  assert.match(heldBackWords(holding(7, 1, null), 125000), /^1 committed change has waited in p_made_up for 2 min behind a transaction still running: a session this login may not see\./);
  assert.match(heldBackWords(holding(7, 2, { pid: 9 }), 60000), /session 9 on a database this login may not name\./);
  assert.match(heldBackSql('row_changes'), /FROM row_changes c WHERE c\.txid >= \(SELECT horizon FROM h\)/);
  assert.match(heldBackSql('row_changes'), /ORDER BY c\.txid, c\.position LIMIT 64/);
  assert.match(heldBackSql('row_changes'), /l\.transactionid::text::bigint = \(\(SELECT horizon FROM h\)::text::bigint % 4294967296\)/, 'the holder is the session whose transaction is the horizon');
});

test("a waiter's trouble is told as the fact a stopped wake is named by: tool, wake, cause and said, within a fact's fields", () => {
  const payload = troublePayload({ waiter_ref: 'waiter:row-changes' }, { cause: 'row-changes-held-back', said: 'x'.repeat(5000) },
    { observedAt: '2026-11-20T13:32:00.000Z', sequence: 4 });
  const fact = factOf({ addressLabel: 'where::something-changed::trouble', payload }, 'where::something-changed::trouble@p_made_up:held-back:7');
  assert.equal(fact.kind, 'something-showed-up');
  assert.deepEqual(Object.keys(fact.payload), ['waiter_ref', 'condition', 'observed_at', 'sequence', 'tool', 'wake', 'cause', 'said']);
  assert.equal(fact.payload.condition, 'became-unreachable');
  assert.equal(fact.payload.tool, THIS_TOOL);
  assert.equal(fact.payload.wake, 'waiter:row-changes');
  assert.equal(Buffer.byteLength(fact.payload.said), 1000, 'cut to a fact field');
  assert.equal(troublePayload({ waiter_ref: 'w' }, { said: 'é'.repeat(600) }, { observedAt: 'x', sequence: 0 }).observed_identity.said.length, 500, 'cut at a character');
});

// A reader with no kept place starts from now (Nov 20 2026, 2:15 PM CST: a first switch on the always-on computer told all 189
// old changes of the person's own database, and 122 owed causes were let go, the one it was switched on for among them).
test('a reader with no kept place starts from now, keeps that place at once, and tells only what comes after', async () => {
  const stand = client([change(1, 1), change(2, 2), change(3, 3)]);
  const kept = [];
  const told = [];
  const control = new AbortController();
  const done = watchForTransitions({ look_again_seconds: 3600 }, {
    connection: 'postgresql://made-up', connect: async () => stand, signal: control.signal, say: () => {},
    keepState: async value => { kept.push(value); },
    onTransition: async transition => { told.push(rangeOf(transition)); control.abort(); return true; },
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(told, [], 'nothing already in the table is told');
  assert.deepEqual(kept[0], { after: { txid: '3', position: '3' } }, 'the starting place is kept before anything is told');
  stand.changes.push(change(4, 1));
  stand.notify('row_changes');
  await done;
  assert.deepEqual(told, [['3:3', '4:1', '1']], 'a change after the start is told');
});

test('an empty table starts at its beginning, a kept place is resumed, and from_the_start tells the whole table', async () => {
  const empty = client([]);
  const first = await run(empty, { settings: { from_the_start: false } });
  await new Promise(resolve => setTimeout(resolve, 20));
  empty.changes.push(change(1, 1));
  empty.notify('row_changes');
  await first.done;
  assert.deepEqual(first.told.map(rangeOf), [['', '1:1', '1']], 'the first change of an empty table is told');
  const kept = client([change(1, 1), change(2, 2), change(3, 3)]);
  const resumed = await run(kept, { state: { after: { txid: '1', position: '1' } }, settings: { from_the_start: false } });
  await resumed.done;
  assert.deepEqual(resumed.told.map(rangeOf), [['1:1', '3:3', '2']], 'a kept place resumes, never jumps to now');
  assert.ok(!kept.asked.includes('NOW'), 'a reader with a kept place never asks where now is');
  const all = await run(client([change(1, 1), change(2, 2)]), { settings: { from_the_start: true } });
  await all.done;
  assert.deepEqual(all.told.map(rangeOf), [['', '2:2', '2']], 'from_the_start tells every change');
});

test('a connection refused at start is a crash, not a clean end, so the caller exits non-zero', async () => {
  const control = new AbortController();
  await assert.rejects(
    watchForTransitions({}, { connection: 'postgresql://made-up', connect: async () => { throw new Error('proxy answered 502'); }, signal: control.signal, onTransition: async () => true }),
    error => error.crash === true && error.reason === 'connection-failed' && /proxy answered 502/.test(error.message),
  );
});

test('a read that fails while it watches is a crash too; a waiter ended by its signal is not', async () => {
  const stand = client([change(1, 1)]);
  stand.query = async (sql) => {
    if (sql.startsWith('LISTEN')) return { rows: [] };
    if (sql.includes('AS waiting')) return { rows: [{ xmin: '1', waiting: 0, database: 'p_made_up', holder: null }] };
    throw new Error('connection terminated unexpectedly');
  };
  const { done } = await run(stand, { settings: { from_the_start: true } });
  await assert.rejects(done, error => error.crash === true && /connection terminated unexpectedly/.test(error.message));
  const ended = await run(client([]));
  ended.control.abort();
  await ended.done;
});
