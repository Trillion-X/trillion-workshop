// tools/start-a-computer/test/hold-a-computer-row.test.mjs
//
// One apply of a row at a time: a second hold of the same row is refused at once with who holds it and since when, a hold of
// another row is not, a released or ended hold frees the row, a lost session is refused before anything more is written, and an
// apply takes its hold before it reads the row and gives it back after its last write. The database is made up: each session is a
// client of one shared lock list that answers the statements hold-a-computer-row.mjs sends, as PostgreSQL's advisory locks do.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BEAT_MS, heldWords, holdComputerRow, holderIn, KEEP_OPEN, LOCK_CLASS, OWN_LOGIN } from '../do-work/hold-a-computer-row.mjs';
import { applyARow } from '../do-work/apply-a-computer-row.mjs';

/** A made-up database: `connect()` opens a session of its own; advisory locks are kept per (class, name) with their session. */
function database() {
  const locks = new Map(), sessions = new Map();
  let next = 100, clock = Date.parse('2026-12-03T08:16:00Z'), offline = false;
  const connect = async () => {
    if (offline) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const pid = next++;
    const session = { pid, query: '', backend_start: '2026-11-25T11:00:00.000Z', open: true, idleLimit: 10 * 60_000, statements: [], sentAt: clock, cut: false };
    sessions.set(pid, session);
    const client = new EventEmitter();
    client.escapeLiteral = text => `'${text.replaceAll("'", "''")}'`;
    client.query = async (sql, params = []) => {
      if (session.cut) {
        // The carrier forgot the flow: the first packet sent on it meets a reset, which the client hears and the statement fails on.
        const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        client.emit('error', reset);
        throw reset;
      }
      if (!session.open) throw new Error('the session has ended');
      session.sentAt = clock;
      const key = `${params[0]}|${params[1]}`;
      let answer;
      session.statements.push(sql);
      const limit = sql.match(/^set idle_session_timeout = (\d+)$/);
      if (limit || sql === OWN_LOGIN) answer = [];
      if (limit) session.idleLimit = Number(limit[1]);
      else if (sql.startsWith('select pg_try_advisory_lock')) {
        const holder = locks.get(key);
        if (holder === undefined || holder === pid) { locks.set(key, pid); answer = [{ got: true, pid }]; } else answer = [{ got: false, pid }];
      } else if (sql.startsWith('select pg_terminate_backend')) {
        // Ends session $3 only while it holds this lock, as the statement's join to the lock list does.
        const ended = locks.get(key) === params[2];
        if (ended) endSession(params[2]);
        answer = ended ? [{ ended: true }] : [];
      } else if (sql.startsWith('select pg_advisory_unlock')) {
        answer = [{ released: locks.get(key) === pid }];
        if (locks.get(key) === pid) locks.delete(key);
      } else if (sql.startsWith('select a.pid')) {
        const holder = locks.get(key);
        const mine = sql.includes('pg_backend_pid()');
        answer = holder === undefined || (mine && holder !== pid) ? [] : [{ ...sessions.get(holder), client_addr: '192.0.2.50' }];
      } else answer = [{ holding: sql }];
      session.query = sql;
      return { rows: answer };
    };
    client.end = async () => {
      session.open = false;
      for (const [key, holder] of locks) if (holder === pid) locks.delete(key);
    };
    client.session = session;
    sessions.get(pid).client = client;
    return client;
  };
  // The server ends session `pid` (its locks go with it); a flow the carrier forgot carries no word of it to the client.
  const endSession = pid => {
    const session = sessions.get(pid);
    session.open = false;
    for (const [key, holder] of locks) if (holder === pid) locks.delete(key);
  };
  // Every open session sits idle for `ms`: the server ends each whose idle-session limit (0: none) is shorter, as PostgreSQL
  // does ("terminating connection due to idle-session timeout"), and its client hears the connection end.
  const idle = ms => {
    for (const session of sessions.values()) {
      if (!session.open || session.idleLimit === 0 || session.idleLimit >= ms) continue;
      session.open = false;
      for (const [key, holder] of locks) if (holder === session.pid) locks.delete(key);
      session.client.emit('error', new Error('Connection terminated unexpectedly'));
    }
  };
  // `ms` pass on a carrier network between this client and the server that forgets a flow nothing was sent on for longer than
  // `window` (Dec 3 2026: the Mac's mobile carrier forgot an idle database flow after 5 to 6 minutes, and told neither end).
  const pass = (ms, window) => {
    clock += ms;
    for (const session of sessions.values()) if (session.open && clock - session.sentAt > window) session.cut = true;
  };
  return { connect, locks, idle, pass, endSession, now: () => clock, sessions, set offline(down) { offline = down; } };
}

const holder = by => ({ by, pid: 4242, host: 'a-mac', log_folder: '/tmp/row-example-box-x' });
const at = () => Date.parse('2026-11-25T11:30:00Z');

test('a second hold of the same row is refused at once, naming who holds it and since when', async () => {
  const db = database();
  const first = await holdComputerRow('example-box', { connect: db.connect, holder: holder('lane one'), now: at });
  await assert.rejects(holdComputerRow('example-box', { connect: db.connect, holder: holder('lane two') }), error => {
    assert.equal(error.exit, 3);
    assert.equal(error.row_held, true);
    assert.match(error.message, /^the example-box row is being applied by lane one \(process 4242 on a-mac, logs in \/tmp\/row-example-box-x\) since 2026-11-25T11:30:00\.000Z; one apply of a row at a time/);
    return true;
  });
  assert.equal(db.locks.size, 1, 'the refused hold took nothing');
  await first.release();
  const again = await holdComputerRow('example-box', { connect: db.connect, holder: holder('lane two') });
  assert.equal(again.holder.by, 'lane two');
  await again.release();
  assert.equal(db.locks.size, 0);
});

test('holds of two different rows both stand, and the lock key is the row name under one class', async () => {
  const db = database();
  const one = await holdComputerRow('box-one', { connect: db.connect, holder: holder('lane one') });
  const two = await holdComputerRow('box-two', { connect: db.connect, holder: holder('lane two') });
  assert.deepEqual([...db.locks.keys()].sort(), [`${LOCK_CLASS}|box-one`, `${LOCK_CLASS}|box-two`]);
  await one.check();
  await two.check();
  await Promise.all([one.release(), two.release()]);
});

test('a hold whose session ended frees the row, a hold no longer this session\'s is refused, and a failed session is taken back', async () => {
  const db = database();
  const clients = [];
  const connect = async () => { const client = await db.connect(); clients.push(client); return client; };
  const taken = await holdComputerRow('example-box', { connect, holder: holder('lane one') });
  db.locks.delete(`${LOCK_CLASS}|example-box`);
  await assert.rejects(taken.check(), /no longer holds the example-box row; nothing more was written/);
  await taken.release();
  const died = await holdComputerRow('example-box', { connect, holder: holder('lane two') });
  await clients.at(-1).end();
  const next = await holdComputerRow('example-box', { connect, holder: holder('lane three') });
  assert.equal(next.holder.by, 'lane three', 'an apply that died holds nothing');
  const failed = clients.at(-1);
  failed.emit('error', new Error('connection reset'));
  await next.check();
  assert.equal(next.retaken.length, 1);
  assert.equal(next.retaken[0].cause, 'connection reset');
  assert.equal(failed.session.open, false, 'the failed session, which still held the row, was ended');
  assert.equal(db.locks.get(`${LOCK_CLASS}|example-box`), clients.at(-1).session.pid, 'the row is held on the new session');
  await Promise.all([died.release(), next.release()]);
  assert.equal(db.locks.size, 0);
});

test('the holder\'s words survive a quote, and a session with no words is named by its process and address', () => {
  const words = { by: "o'brien lane", pid: 1, host: 'h', since: '2026-11-25T11:30:00.000Z' };
  const query = `select '${`apply-a-computer-row holds ${JSON.stringify(words)}`.replaceAll("'", "''")}' as holding`;
  assert.deepEqual(holderIn(query), words);
  assert.equal(holderIn('select 1'), null);
  assert.match(heldWords('box', { pid: 77, client_addr: '192.0.2.9', backend_start: '2026-11-25T10:00:00Z', query: 'select 1' }),
    /being applied by database session 77 from 192\.0\.2\.9 since 2026-11-25T10:00:00\.000Z/);
});

// applyARow with every outside part made up, a store per row, and the apply paused until `finish` is called.
function applyWorld(db) {
  const reads = [];
  const store = {
    read: async name => { reads.push(name); return { computer: { _what: 'x', name, address: '192.0.2.7', os: 'linux', arch: 'x86_64', runs: { units: [] } }, siteSetting: null }; },
    write: async () => ({ read_back_equal: true }),
  };
  const gates = [];
  const deps = {
    store,
    targets: { machines: { '192.0.2.7': { ssh: { known_hosts: '/h', identity_file: '/k' } } }, probe: {} },
    heldValues: async () => ({}),
    runFolder: name => `/tmp/row-${name}-test`,
    archive: async () => {},
    checkApplyProtocol: async () => {},
    startProbe: async ({ urls }) => ({ stop: async () => ({ started: '2026-11-25T11:00:00Z', stopped: '2026-11-25T11:00:01Z', sent: 1, ok: 1, failed: 0, retried: 0, slow: 0, urls }) }),
    runApply: () => new Promise(done => gates.push(() => done({ exit: 0, receipt: { row_apply_protocol: 1, written: [], restarted: [] } }))),
    addressesOf: async () => ['192.0.2.7'],
    isAncestor: async () => true, commitIsIn: async () => true, programBytes: async () => null,
    sleep: async () => {}, now: () => Date.parse('2026-11-25T11:00:00Z'),
    holdRow: name => holdComputerRow(name, { connect: db.connect, holder: holder(`apply of ${name}`) }),
  };
  return { deps, reads, gates };
}
const COMMIT = 'a'.repeat(40);
const until = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(done => setImmediate(done)); };

test('a second apply of a row being applied is refused before it reads the row; an apply of another row runs beside it', async t => {
  const { mkdirSync, rmSync } = await import('node:fs');
  for (const name of ['box-one', 'box-two']) mkdirSync(`/tmp/row-${name}-test`, { recursive: true });
  t.after(() => { for (const name of ['box-one', 'box-two']) rmSync(`/tmp/row-${name}-test`, { recursive: true, force: true }); });
  const db = database();
  const { deps, reads, gates } = applyWorld(db);
  const first = applyARow({ computer: 'box-one', workshop_commit: COMMIT }, {}, deps);
  await until(() => gates.length === 1);
  await assert.rejects(applyARow({ computer: 'box-one', workshop_commit: COMMIT }, {}, deps), /the box-one row is being applied by apply of box-one .* since .*; one apply of a row at a time/);
  assert.deepEqual(reads, ['box-one'], 'the refused apply never read the row');
  const dry = await applyARow({ computer: 'box-one', workshop_commit: COMMIT }, { dryRun: true }, deps);
  assert.equal(dry.summary.dry_run, true, 'a dry run takes no hold');
  const other = applyARow({ computer: 'box-two', workshop_commit: COMMIT }, {}, deps);
  await until(() => gates.length === 2);
  gates.forEach(open => open());
  const [one, two] = await Promise.all([first, other]);
  assert.deepEqual([one.code, two.code], [0, 0]);
  assert.match(one.summary.row_held_since, /^\d{4}-\d\d-\d\dT/);
  assert.equal(db.locks.size, 0, 'each apply gave its hold back');
  const after = applyARow({ computer: 'box-one', workshop_commit: COMMIT }, {}, deps);
  await until(() => gates.length === 3);
  gates[2]();
  assert.equal((await after).code, 0, 'the row is free once the first apply ended');
});

test('an apply that fails still gives its hold back', async () => {
  const db = database();
  const { deps } = applyWorld(db);
  deps.store.read = async () => { throw new Error('no such row'); };
  await assert.rejects(applyARow({ computer: 'box-gone', workshop_commit: COMMIT }, {}, deps), /no such row/);
  assert.equal(db.locks.size, 0);
});

test('a hold outlasts the server\'s idle-session limit: its session turns the limit off for itself alone, before taking the lock', async () => {
  const db = database();
  const held = await holdComputerRow('example-box', { connect: db.connect, holder: holder('lane one') });
  const other = await db.connect();
  const heard = [];
  other.on('error', error => heard.push(error.message));
  // Dec 2 2026: the server ended any session idle for 10 minutes, and an apply's hold sat idle for 25.
  db.idle(25 * 60_000);
  await held.check();
  assert.equal(db.locks.size, 1, 'the row is still held');
  await assert.rejects(other.query('select 1'), /the session has ended/, 'any other session keeps the server\'s limit');
  assert.deepEqual(heard, ['Connection terminated unexpectedly']);
  await held.release();
});

test('the limit is turned off before the lock is taken, so a hold that is refused also asked nothing else first', async () => {
  const db = database();
  const held = await holdComputerRow('example-box', { connect: db.connect, holder: holder('lane one') });
  const statements = [];
  const watching = async () => { const client = await db.connect(); statements.push(client.session.statements); return client; };
  await assert.rejects(holdComputerRow('example-box', { connect: watching, holder: holder('lane two') }), { exit: 3 });
  assert.equal(statements[0][0], KEEP_OPEN);
  assert.equal(statements[0][1], OWN_LOGIN);
  assert.match(statements[0][2], /^select pg_try_advisory_lock/);
  await held.release();
});

// Timers the test fires by hand: each setInterval is kept with its period, and clearInterval switches it off.
function handTimers() {
  const beats = [];
  return {
    beats,
    setInterval: (fire, ms) => { const beat = { fire, ms, on: true }; beats.push(beat); return beat; },
    clearInterval: beat => { beat.on = false; },
  };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(done => setImmediate(done)); };
const QUIET = 5 * 60_000;
const lockOf = (db, name) => db.locks.get(`${LOCK_CLASS}|${name}`);

test('a beating hold keeps its one session through a carrier that forgets a quiet flow; a quiet one is taken back at check()', async () => {
  // Dec 3 2026, 1:5x and 2:16 AM CST: two applies lost the hold about 7 minutes in, while the computer's plan ran, on a carrier
  // that forgets a flow quiet for 5 to 6 minutes, and refused at check() with "read ECONNRESET".
  const db = database();
  const timers = handTimers(), still = handTimers();
  const held = await holdComputerRow('example-box', { connect: db.connect, holder: holder('lane one'), timers, now: db.now });
  const quiet = await holdComputerRow('other-box', { connect: db.connect, holder: holder('lane two'), timers: still, now: db.now });
  const [heldPid, quietPid] = [lockOf(db, 'example-box'), lockOf(db, 'other-box')];
  assert.equal(timers.beats.length, 1);
  assert.equal(timers.beats[0].ms, BEAT_MS);
  assert.ok(BEAT_MS < QUIET, 'a beat comes well inside the shortest window seen');
  for (let minute = 0; minute < 25; minute++) {
    db.pass(BEAT_MS, QUIET);
    timers.beats[0].fire();
    await settle();
  }
  await held.check();
  assert.equal(lockOf(db, 'example-box'), heldPid, 'the beating hold kept its first session');
  assert.deepEqual(held.retaken, []);
  await quiet.check();
  assert.equal(quiet.retaken.length, 1);
  assert.equal(quiet.retaken[0].cause, 'read ECONNRESET');
  assert.notEqual(lockOf(db, 'other-box'), quietPid, 'the quiet hold holds its row again, on a new session');
  assert.equal(db.sessions.get(quietPid).open, false, 'its forgotten session, which the server still kept with the lock, was ended');
  await held.release();
  await quiet.release();
  assert.equal(timers.beats[0].on, false, 'release stops the beat');
  assert.equal(db.locks.size, 0);
});

test('a hold lost while the database is out of reach refuses at check(), naming when, and is taken back once it is reachable', async () => {
  // Dec 3 2026, 4:38 AM CST: the carrier dropped for about a minute; the server kept both test holds' sessions and locks.
  const db = database();
  const timers = handTimers();
  const held = await holdComputerRow('example-box', { connect: db.connect, holder: holder('lane one'), timers, now: db.now });
  const first = lockOf(db, 'example-box');
  db.pass(7 * 60_000, QUIET);
  const lostAt = new Date(db.now()).toISOString();
  db.offline = true;
  timers.beats[0].fire();
  await settle();
  timers.beats[0].fire();
  await settle();
  await assert.rejects(held.check(), error => {
    assert.equal(error.exit, 3);
    assert.equal(error.message, `the hold on the example-box row was lost at ${lostAt} (read ECONNRESET) and could not be taken again; nothing more was written.`);
    return true;
  });
  assert.equal(lockOf(db, 'example-box'), first, 'nothing took the row while the hold was out of reach');
  db.offline = false;
  db.pass(BEAT_MS, QUIET);
  timers.beats[0].fire();
  await settle();
  assert.deepEqual(held.retaken.map(({ lost_at, cause }) => [lost_at, cause]), [[lostAt, 'read ECONNRESET']]);
  await held.check();
  await held.release();
  assert.equal(db.locks.size, 0);
});

test('a hold lost while another apply took the row is refused, naming both, and never ends the other apply\'s session', async () => {
  const db = database();
  const timers = handTimers();
  const held = await holdComputerRow('example-box', { connect: db.connect, holder: holder('lane one'), timers, now: db.now });
  const lostAt = new Date(db.now() + 7 * 60_000).toISOString();
  db.pass(7 * 60_000, QUIET);
  db.endSession(lockOf(db, 'example-box'));
  const other = await holdComputerRow('example-box', { connect: db.connect, holder: holder('lane two'), timers: handTimers(), now: db.now });
  const otherPid = lockOf(db, 'example-box');
  timers.beats[0].fire();
  await settle();
  timers.beats[0].fire();
  await settle();
  await assert.rejects(held.check(), error => {
    assert.equal(error.exit, 3);
    assert.match(error.message, new RegExp(`^the hold on the example-box row was lost at ${lostAt.replaceAll('.', '\\.')} \\(read ECONNRESET\\), and the example-box row is being applied by lane two `));
    return true;
  });
  assert.equal(lockOf(db, 'example-box'), otherPid, 'the other apply still holds the row');
  assert.equal(db.sessions.get(otherPid).open, true);
  await held.release();
  await other.release();
});

test('one beat at a time: a beat still waiting for its answer is not sent again', async () => {
  const db = database();
  const timers = handTimers();
  const marks = [], waiting = [];
  const held = await holdComputerRow('example-box', {
    connect: async () => {
      const client = await db.connect();
      const query = client.query.bind(client);
      client.query = (sql, params) => {
        if (!sql.startsWith("select 'apply-a-computer-row holds")) return query(sql, params);
        marks.push(sql);
        return marks.length === 1 ? query(sql, params) : new Promise(done => waiting.push(() => done(query(sql, params))));
      };
      return client;
    },
    holder: holder('lane one'), timers, now: db.now,
  });
  timers.beats[0].fire();
  timers.beats[0].fire();
  timers.beats[0].fire();
  await settle();
  assert.equal(marks.length, 2, 'the second and third beats were not sent while the first waited');
  waiting.shift()();
  await settle();
  timers.beats[0].fire();
  await settle();
  assert.equal(marks.length, 3, 'once answered, the next beat is sent');
  waiting.shift()();
  await held.release();
});

// An apply whose hold is lost while its probe starts (the gap the computer's plan makes), with a row store whose row `during`
// may change in that gap, as another apply of the row would.
async function applyLosingItsHold(t, during) {
  const { mkdirSync, rmSync } = await import('node:fs');
  mkdirSync('/tmp/row-box-gap-test', { recursive: true });
  t.after(() => rmSync('/tmp/row-box-gap-test', { recursive: true, force: true }));
  const db = database();
  const { deps } = applyWorld(db);
  let stored = { _what: 'x', name: 'box-gap', address: '192.0.2.7', os: 'linux', arch: 'x86_64', runs: { units: [] } };
  let rowVersion = '41';
  const writes = [], applies = [];
  deps.store = {
    read: async () => ({ computer: structuredClone(stored), siteSetting: null, rowVersion }),
    write: async (name, computer) => { writes.push(computer); stored = structuredClone(computer); return { read_back_equal: true }; },
  };
  deps.holdRow = name => holdComputerRow(name, { connect: db.connect, holder: holder(`apply of ${name}`), timers: handTimers(), now: db.now });
  const startProbe = deps.startProbe;
  deps.startProbe = async options => {
    db.pass(7 * 60_000, QUIET);
    ({ computer: stored, rowVersion } = during(stored, rowVersion));
    return startProbe(options);
  };
  deps.runApply = async () => { applies.push(1); return { exit: 0, receipt: { row_apply_protocol: 1, written: [], restarted: [] } }; };
  const run = applyARow({ computer: 'box-gap', workshop_commit: COMMIT, edits: [{ at: 'os', to: 'linux' }] }, {}, deps);
  return { run, writes, applies, db };
}

test('a hold taken back after a loss refuses when the row changed in the gap, and writes and applies nothing', async t => {
  const { run, writes, applies, db } = await applyLosingItsHold(t, row => ({
    computer: { ...row, address: '192.0.2.8' },
    rowVersion: '42',
  }));
  await assert.rejects(run, error => {
    assert.match(error.message, /^the box-gap row changed while the hold was lost \(lost at 2026-12-03T08:23:00\.000Z \(read ECONNRESET\), taken back at 2026-12-03T08:23:00\.000Z\); nothing was written or applied\. Read it again and redo the edit\.$/);
    return true;
  });
  assert.deepEqual([writes.length, applies.length], [0, 0]);
  assert.equal(db.locks.size, 0, 'the hold was given back');
});

test('a hold taken back after a loss goes on when the row is as it was read, and says it was taken back', async t => {
  const { run, writes, applies } = await applyLosingItsHold(t, (computer, rowVersion) => ({ computer, rowVersion }));
  const { code, summary } = await run;
  assert.equal(code, 0);
  assert.deepEqual([writes.length, applies.length], [1, 1]);
  assert.deepEqual(summary.row_hold_retaken.map(({ cause }) => cause), ['read ECONNRESET']);
});

test('a hold taken back after a loss refuses a new version with the original row values', async t => {
  const { run, writes, applies, db } = await applyLosingItsHold(t, computer => ({ computer, rowVersion: '43' }));
  await assert.rejects(run, /the box-gap row changed while the hold was lost/);
  assert.deepEqual([writes.length, applies.length], [0, 0]);
  assert.equal(db.locks.size, 0, 'the hold was given back');
});

const lostAfterEffects = error => {
  assert.equal(error.exit, 3);
  assert.equal(error.row_hold_lost_after_effects, true);
  assert.equal(typeof error.message, 'string');
  return true;
};

test('beginEffects keeps the present hold but a later detected loss can never reconnect or retake it', async t => {
  const db = database(), timers = handTimers();
  let connects = 0;
  const held = await holdComputerRow('example-box', {
    connect: async () => { connects++; return db.connect(); }, holder: holder('staged release'), timers, now: db.now,
  });
  t.after(() => held.release());
  const first = lockOf(db, 'example-box');
  assert.equal(typeof held.beginEffects, 'function');
  assert.equal(held.effectsLost, null);
  await held.beginEffects();
  await held.check();
  assert.equal(lockOf(db, 'example-box'), first, 'beginning effects does not replace the holding session');
  assert.deepEqual(held.retaken, []);

  db.pass(1000, QUIET);
  const lostAt = new Date(db.now()).toISOString();
  db.sessions.get(first).client.emit('error', Object.assign(new Error('connection reset during effects'), { credential: 'fixture-value-not-for-evidence' }));
  for (let i = 0; i < 3; i++) { timers.beats[0].fire(); await settle(); }
  await assert.rejects(held.check(), lostAfterEffects);
  await assert.rejects(held.check(), lostAfterEffects);
  await assert.rejects(held.beginEffects(), lostAfterEffects);
  assert.equal(connects, 1, 'neither a beat, a check nor another begin may open a replacement session');
  assert.deepEqual(held.retaken, [], 'loss during effects is never reported as a recovered hold');
  assert.deepEqual(Object.keys(held.effectsLost).sort(), ['cause', 'lost_at']);
  assert.equal(held.effectsLost.lost_at, lostAt);
  assert.equal(typeof held.effectsLost.cause, 'string');
  assert.doesNotMatch(JSON.stringify(held.effectsLost), /fixture-value-not-for-evidence|credential|stack/);
});

test('beginEffects waits for an in-flight healthy heartbeat before admitting effects', async t => {
  const db = database(), timers = handTimers();
  let releaseBeat, waiting = false, marks = 0;
  const gate = new Promise(done => { releaseBeat = done; });
  const held = await holdComputerRow('example-box', {
    connect: async () => {
      const client = await db.connect(), query = client.query.bind(client);
      client.query = (sql, params) => {
        if (sql.startsWith("select 'apply-a-computer-row holds") && ++marks === 2) {
          waiting = true;
          return gate.then(() => query(sql, params));
        }
        return query(sql, params);
      };
      return client;
    }, holder: holder('staged release'), timers, now: db.now,
  });
  t.after(async () => { releaseBeat(); await held.release(); });
  assert.equal(typeof held.beginEffects, 'function');
  timers.beats[0].fire();
  await settle();
  assert.equal(waiting, true);
  let finished = false, failure;
  const beginning = held.beginEffects().then(() => { finished = true; }, error => { finished = true; failure = error; });
  await settle();
  assert.equal(finished, false, 'effects cannot begin while the preceding heartbeat is unanswered');
  releaseBeat();
  await beginning;
  if (failure) throw failure;
  assert.equal(held.effectsLost, null);
  await held.check();
});

test('an in-flight retake finishes before beginEffects, remains visible for row-version revalidation, and is the last retake', async t => {
  const db = database(), timers = handTimers();
  let connects = 0, releaseRetake, retakeWaiting = false;
  const gate = new Promise(done => { releaseRetake = done; });
  const held = await holdComputerRow('example-box', {
    connect: async () => {
      connects++;
      if (connects === 2) { retakeWaiting = true; await gate; }
      return db.connect();
    }, holder: holder('staged release'), timers, now: db.now,
  });
  t.after(async () => { releaseRetake(); await held.release(); });
  assert.equal(typeof held.beginEffects, 'function');
  const first = lockOf(db, 'example-box');
  db.pass(7 * 60_000, QUIET);
  const lostAt = new Date(db.now()).toISOString();
  timers.beats[0].fire();
  await settle();
  timers.beats[0].fire();
  await settle();
  assert.equal(retakeWaiting, true);
  let finished = false, failure;
  const beginning = held.beginEffects().then(() => { finished = true; }, error => { finished = true; failure = error; });
  await settle();
  assert.equal(finished, false, 'the caller must not validate a pre-retake session as its effect-phase hold');
  releaseRetake();
  await beginning;
  if (failure) throw failure;
  const replacement = lockOf(db, 'example-box');
  assert.notEqual(replacement, first);
  assert.equal(db.sessions.get(first).open, false);
  assert.equal(held.effectsLost, null);
  assert.deepEqual(held.retaken.map(({ lost_at, cause }) => ({ lost_at, cause })), [{ lost_at: lostAt, cause: 'read ECONNRESET' }],
    'the parent can still see the completed gap and must revalidate its row version and slot evidence');

  db.pass(1000, QUIET);
  db.sessions.get(replacement).client.emit('error', new Error('replacement session lost during effects'));
  timers.beats[0].fire();
  await settle();
  await assert.rejects(held.check(), lostAfterEffects);
  assert.equal(connects, 2, 'only the pre-effect retake was allowed');
  assert.equal(held.retaken.length, 1);
});

test('a heartbeat that fails while beginEffects waits cannot start a fresh retake after the effect boundary', async t => {
  const db = database(), timers = handTimers();
  let connects = 0, marks = 0, rejectBeat, waiting = false;
  const gate = new Promise((done, fail) => { rejectBeat = fail; });
  const held = await holdComputerRow('example-box', {
    connect: async () => {
      connects++;
      const client = await db.connect(), query = client.query.bind(client);
      client.query = (sql, params) => {
        if (sql.startsWith("select 'apply-a-computer-row holds") && ++marks === 2) { waiting = true; return gate; }
        return query(sql, params);
      };
      return client;
    }, holder: holder('staged release'), timers, now: db.now,
  });
  t.after(async () => { rejectBeat(new Error('test cleanup')); await held.release(); });
  assert.equal(typeof held.beginEffects, 'function');
  timers.beats[0].fire();
  await settle();
  assert.equal(waiting, true);
  const beginning = held.beginEffects();
  const rejected = assert.rejects(beginning, lostAfterEffects);
  rejectBeat(new Error('heartbeat failed at the effect boundary'));
  await rejected;
  timers.beats[0].fire();
  await settle();
  await assert.rejects(held.check(), lostAfterEffects);
  assert.equal(connects, 1);
  assert.deepEqual(held.retaken, []);
  assert.ok(held.effectsLost);
});

test('a silent post-beginEffects session loss is discovered by check without ending another holder or retaking', async t => {
  const db = database(), timers = handTimers();
  let connects = 0;
  const held = await holdComputerRow('example-box', {
    connect: async () => { connects++; return db.connect(); }, holder: holder('staged release'), timers, now: db.now,
  });
  t.after(() => held.release());
  assert.equal(typeof held.beginEffects, 'function');
  await held.beginEffects();
  const first = lockOf(db, 'example-box');
  db.endSession(first);
  const other = await holdComputerRow('example-box', { connect: db.connect, holder: holder('next owner'), timers: handTimers(), now: db.now });
  t.after(() => other.release());
  const otherPid = lockOf(db, 'example-box');
  await assert.rejects(held.check(), lostAfterEffects);
  assert.equal(connects, 1, 'the first owner never creates a replacement connection');
  assert.equal(lockOf(db, 'example-box'), otherPid);
  assert.equal(db.sessions.get(otherPid).open, true);
  assert.ok(held.effectsLost);
  await held.release();
  assert.equal(timers.beats[0].on, false);
  assert.equal(lockOf(db, 'example-box'), otherPid, 'release ends only the first owner’s session');
  await other.check();
});

test('release after a detected effect-phase loss stops its beat and ends its own session without any recovery attempt', async t => {
  const db = database(), timers = handTimers();
  let connects = 0;
  const held = await holdComputerRow('example-box', {
    connect: async () => { connects++; return db.connect(); }, holder: holder('staged release'), timers, now: db.now,
  });
  t.after(() => held.release());
  assert.equal(typeof held.beginEffects, 'function');
  await held.beginEffects();
  const pid = lockOf(db, 'example-box');
  db.sessions.get(pid).client.emit('error', new Error('lost before release'));
  await held.release();
  assert.equal(connects, 1);
  assert.equal(timers.beats[0].on, false);
  assert.equal(db.sessions.get(pid).open, false);
  assert.equal(db.locks.size, 0);
  assert.ok(held.effectsLost, 'cleanup does not erase the uncertainty that the parent must report');
});

test('normal release does not turn shutdown events into a retroactive effect-phase loss', async () => {
  const db = database(), timers = handTimers();
  const held = await holdComputerRow('example-box', { connect: db.connect, holder: holder('staged release'), timers, now: db.now });
  await held.beginEffects();
  const client = db.sessions.get(lockOf(db, 'example-box')).client, end = client.end.bind(client);
  client.end = async () => { client.emit('error', new Error('transport closed during normal cleanup')); await end(); };
  await held.release();
  assert.equal(held.effectsLost, null);
  assert.deepEqual(held.retaken, []);
  assert.equal(timers.beats[0].on, false);
  assert.equal(db.locks.size, 0);
});
