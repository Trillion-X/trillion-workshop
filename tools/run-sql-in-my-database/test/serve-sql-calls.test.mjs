// tool:run-sql-in-my-database's process (do-work/serve-sql-calls.mjs), started as the engine starts the row's session: the
// connection string on descriptor 3, and each run as one MCP `tools/call` with the run's whole input as its arguments and the
// run's own facts in `_meta` (trillion-rust served_runs.rs). A real PostgreSQL server in a temp folder.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { answerCall, cancelling, capOf, connectionBudget, connectionPools, keptConnections, TIME_LIMITS } from '../do-work/serve-sql-calls.mjs';
import { openClient } from '../do-work/run-sql.mjs';

const PORT = 56000 + (process.pid % 900);
const PASSWORD = 'made-up-admin-pw-for-the-kept-session';
const CONNECTION = `postgres://postgres:${PASSWORD}@127.0.0.1:${PORT}/postgres`;
const CAPPED = `postgres://capped_login:made-up-capped-pw@127.0.0.1:${PORT}/postgres`;
const ROOMY = `postgres://roomy_login:made-up-roomy-pw@127.0.0.1:${PORT}/postgres`;
const SHARED = `postgres://shared_login:made-up-shared-pw@127.0.0.1:${PORT}/postgres`;
const SERVER = fileURLToPath(new URL('../do-work/serve-sql-calls.mjs', import.meta.url));
let server;

const admin = async work => {
  const client = new pg.Client({ connectionString: CONNECTION });
  await client.connect();
  try { return await work(client); } finally { await client.end(); }
};
const backendsOf = role => admin(async client => (await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1 AND backend_type = 'client backend'", [role])).rows[0].n);

before(async () => {
  server = new EmbeddedPostgres({ databaseDir: tempFolder(join(tmpdir(), 'kept-sql-')), user: 'postgres', password: PASSWORD, port: PORT, persistent: false, onLog: () => {}, onError: () => {} });
  await server.initialise();
  await server.start();
  await admin(client => client.query("CREATE ROLE capped_login LOGIN PASSWORD 'made-up-capped-pw' CONNECTION LIMIT 4"));
  await admin(client => client.query("CREATE ROLE roomy_login LOGIN PASSWORD 'made-up-roomy-pw' CONNECTION LIMIT 40"));
  await admin(client => client.query("CREATE ROLE shared_login LOGIN PASSWORD 'made-up-shared-pw' CONNECTION LIMIT 6"));
});
after(async () => { await server.stop(); });

/** The process as the engine starts it: `initialize`, then one call per run, each handed its own connection in its `_meta`
 * (`held["3"]`, trillion-rust served_runs.rs); each call answers its own reply. */
const startSession = (connection = CONNECTION, { started } = {}) => {
  // `started`: the connection the session is started with on descriptor 3, as wf starts its own session of the row.
  const child = spawn(process.execPath, [SERVER], { stdio: started === undefined ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'pipe'] });
  if (started !== undefined) child.stdio[3].end(started);
  const waiting = new Map();
  let next = 0;
  createInterface({ input: child.stdout }).on('line', line => {
    const reply = JSON.parse(line);
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  });
  const ask = (method, params) => new Promise(answer => {
    const id = next++;
    waiting.set(id, answer);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const run = (input, meta = {}, held = connection) => ask('tools/call', { name: 'run-sql', arguments: { credential_name: 'held-connection', ...input },
    _meta: { ...meta, held: { 3: held, ...meta.held } } });
  const ended = new Promise(done => child.on('exit', code => done(code)));
  return { child, ask, run, ended, stop: () => { child.stdin.end(); return ended; } };
};

test('runs are answered on one kept connection: one server process answers each, and no prepared statement is left on it', async () => {
  const session = startSession();
  const hello = await session.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(hello.result.serverInfo.name, 'run-sql-in-my-database');
  const pids = new Set();
  for (let n = 0; n < 5; n += 1) {
    const reply = await session.run({ sql: 'SELECT pg_backend_pid() AS pid, $1::int AS n', params: [n] });
    assert.equal(reply.result.isError, false);
    assert.equal(reply.result.structuredContent.rows[0].n, n);
    pids.add(reply.result.structuredContent.rows[0].pid);
  }
  assert.equal(pids.size, 1, 'one server process answered every run');
  const left = await session.run({ sql: 'SELECT count(*)::int AS n FROM pg_prepared_statements' });
  assert.equal(left.result.structuredContent.rows[0].n, 0, 'no statement stays prepared on the kept connection');
  assert.equal(await session.stop(), 0, 'closing its input ends the process cleanly');
});

test('statements run in one transaction as one run, and a refusal is the database\'s own words without the connection', async () => {
  const session = startSession();
  await session.run({ sql: 'CREATE TABLE IF NOT EXISTS kept_rows (id int primary key)' });
  const kept = await session.run({ statements: [{ sql: 'INSERT INTO kept_rows VALUES (1)' }, { sql: 'INSERT INTO kept_rows VALUES (2)' }], then: 'commit' });
  assert.equal(kept.result.structuredContent.refused, 0);
  const refused = await session.run({ statements: [{ sql: 'INSERT INTO kept_rows VALUES (3)' }, { sql: 'INSERT INTO kept_rows VALUES (1)' }], then: 'commit' });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /duplicate key/);
  assert.doesNotMatch(refused.result.content[0].text, new RegExp(PASSWORD));
  const rows = await session.run({ sql: 'SELECT id FROM kept_rows ORDER BY id' });
  assert.deepEqual(rows.result.structuredContent.rows.map(row => row.id), [1, 2], 'the refused transaction kept nothing');
  const after = await session.run({ sql: 'SELECT 1 AS still' });
  assert.equal(after.result.structuredContent.rows[0].still, 1, 'the connection serves the next run after a refusal');
  await session.stop();
});

test('a run\'s cause comes in its _meta and is set for that run alone', async () => {
  const session = startSession();
  await session.run({ sql: "ALTER DATABASE postgres SET workflow.cause_setting = 'workflow.cause'" });
  const tag = `run-1.${'a'.repeat(64)}`;
  const withCause = await session.run({ statements: [{ sql: "SELECT current_setting('workflow.cause', true) AS cause" }], then: 'rollback' }, { cause: tag });
  assert.equal(withCause.result.isError, false, withCause.result.content?.[0]?.text);
  await session.run({ sql: 'ALTER DATABASE postgres RESET workflow.cause_setting' });
  const forged = await session.run({ sql: 'SELECT 1' }, { cause: 'not a write tag' });
  assert.equal(forged.result.isError, true);
  assert.match(forged.result.content[0].text, /opaque write tag/);
  await session.stop();
});

test('two runs at once never share a transaction: each holds its own connection until it answers', async () => {
  const session = startSession();
  await session.run({ sql: 'CREATE TABLE IF NOT EXISTS apart (id int primary key)' });
  const slow = session.run({ statements: [{ sql: 'INSERT INTO apart VALUES (10)' }, { sql: 'SELECT pg_sleep(0.4)' }], then: 'rollback' });
  const quick = await session.run({ sql: 'SELECT count(*)::int AS n FROM apart' });
  assert.equal(quick.result.structuredContent.rows[0].n, 0, 'the quick run does not see the slow run\'s open transaction');
  assert.equal((await slow).result.structuredContent.refused, 0);
  await session.stop();
});

test('fifty runs at once to one database use at most most_connections backends (below the login\'s own CONNECTION LIMIT), and every one answers', async () => {
  const session = startSession(CAPPED);
  let most = 0;
  let watching = true;
  const watch = (async () => { while (watching) { most = Math.max(most, await backendsOf('capped_login')); await new Promise(done => setTimeout(done, 20)); } })();
  const replies = await Promise.all(Array.from({ length: 50 }, (_, n) => session.run({ sql: 'SELECT $1::int AS n, pg_sleep(0.05)', params: [n] })));
  watching = false;
  await watch;
  assert.deepEqual(replies.map(reply => reply.result.structuredContent?.rows?.[0]?.n), Array.from({ length: 50 }, (_, n) => n), 'every run answered, none refused');
  assert.ok(most <= 2, `most_connections is 2 and ${most} backends were open`);
  assert.ok(most >= 1);
  await session.stop();
  await new Promise(done => setTimeout(done, 300));
  assert.equal(await backendsOf('capped_login'), 0, 'the process ending closes them all');
});

test('a kept connection idle past its close time is closed, so a quiet pool holds no backend', async () => {
  const kept = keptConnections(() => openClient(CAPPED), { idleCloseMs: 300 });
  const clients = await Promise.all([kept.take(), kept.take()]);
  assert.equal(kept.cap(), 2, 'most_connections (2) is below the login\'s limit (4)');
  const givenBack = Date.now();
  for (const client of clients) kept.giveBack(client, false);
  assert.equal(kept.open(), 2, 'given back, they stay open while idle');
  // The server's own count, read until it is 0: on a loaded computer the reading itself can take longer than the idle time.
  let backends = await backendsOf('capped_login');
  while (backends > 0 && Date.now() - givenBack < 15_000) {
    await new Promise(done => setTimeout(done, 100));
    backends = await backendsOf('capped_login');
  }
  assert.equal(backends, 0, 'idle connections are closed after the idle time');
  assert.equal(kept.open(), 0);
  assert.ok(Date.now() - givenBack >= 300, 'not before the idle time');
  // A request after that opens one again.
  const again = await kept.take();
  assert.equal(kept.open(), 1);
  kept.giveBack(again, false);
  await kept.closeAll();
});

test('the cap is most_connections, or the login\'s limit when that is smaller; requests past it wait in order', async () => {
  assert.equal(TIME_LIMITS.most_connections, 2);
  assert.equal(capOf(40), 2, 'a login allowed 40 still gets 2 here: other programs share its limit');
  assert.equal(capOf(24), 2);
  assert.equal(capOf(1), 1, 'a login allowed fewer gets its own limit');
  assert.equal(capOf(-1), 2, 'a login with no limit gets most_connections');
  assert.equal(TIME_LIMITS.kept_idle_close_ms, 60000);
  let made = 0;
  const fake = () => ({ on() {}, end: async () => {}, made: ++made });
  const kept = keptConnections(async () => fake(), { idleCloseMs: 10_000, limitOf: async () => 2 });
  const [a, b] = await Promise.all([kept.take(), kept.take()]);
  const order = [];
  const third = kept.take().then(client => { order.push('third'); return client; });
  const fourth = kept.take().then(client => { order.push('fourth'); return client; });
  await new Promise(done => setTimeout(done, 20));
  assert.equal(kept.waiting(), 2);
  assert.equal(made, 2, 'no request past the cap opens a connection');
  kept.giveBack(a, false);
  kept.giveBack(b, false);
  const [c, d] = await Promise.all([third, fourth]);
  assert.deepEqual(order, ['third', 'fourth']);
  assert.equal(made, 2);
  kept.giveBack(c, false);
  kept.giveBack(d, false);
  await kept.closeAll();
});

test('a login allowed 40 connections still holds at most 2 here, read live from its role', async () => {
  const session = startSession(ROOMY);
  let most = 0;
  let watching = true;
  const watch = (async () => { while (watching) { most = Math.max(most, await backendsOf('roomy_login')); await new Promise(done => setTimeout(done, 20)); } })();
  const replies = await Promise.all(Array.from({ length: 50 }, (_, n) => session.run({ sql: 'SELECT $1::int AS n, pg_sleep(0.05)', params: [n] })));
  watching = false;
  await watch;
  assert.deepEqual(replies.map(reply => reply.result.structuredContent?.rows?.[0]?.n), Array.from({ length: 50 }, (_, n) => n));
  assert.ok(most <= 2, `most_connections is 2 and ${most} backends were open`);
  await session.stop();
});

test('two sessions on one login stay within its limit together: the one refused for a full login waits and every run answers', async () => {
  const first = startSession(SHARED);
  const second = startSession(SHARED);
  let most = 0;
  let watching = true;
  const watch = (async () => { while (watching) { most = Math.max(most, await backendsOf('shared_login')); await new Promise(done => setTimeout(done, 10)); } })();
  const runs = session => Promise.all(Array.from({ length: 50 }, (_, n) => session.run({ sql: 'SELECT $1::int AS n, pg_sleep(0.1)', params: [n] })));
  const [a, b] = await Promise.all([runs(first), runs(second)]);
  watching = false;
  await watch;
  for (const replies of [a, b]) {
    assert.deepEqual(replies.map(reply => reply.result.isError ? reply.result.content[0].text : reply.result.structuredContent.rows[0].n),
      Array.from({ length: 50 }, (_, n) => n), 'no run is refused because the login was full');
  }
  assert.ok(most <= 6, `the login's limit is 6 and ${most} backends were open`);
  await Promise.all([first.stop(), second.stop()]);
});

test('a full login pauses all opening and the waiting requests are served after; one whose time ends first is refused with nothing run', async () => {
  let tries = 0;
  const fake = () => ({ on() {}, end: async () => {} });
  const open = async () => {
    tries += 1;
    if (tries <= 3) throw Object.assign(new Error('too many connections for role "x"'), { code: '53300' });
    return fake();
  };
  const kept = keptConnections(open, { idleCloseMs: 10_000, limitOf: async () => -1, fullWaitFirstMs: 40, fullWaitMostMs: 100 });
  const started = Date.now();
  const short = kept.take(20);
  const long = kept.take(5_000);
  await assert.rejects(short, /came free within the run's 20 ms.*nothing was run/);
  assert.equal(tries, 2, 'the two queued requests of a cold pool open at once, within most_connections');
  assert.equal(kept.paused(), true, 'nothing opens while the server says full');
  const client = await long;
  assert.equal(tries, 4, 'after each pause one try per request still waiting, never more');
  assert.ok(Date.now() - started >= 40 + 80, 'two refusals of one round paused once (40 ms); the next round\'s doubled it (80 ms)');
  assert.equal(kept.cap(), 2);
  kept.giveBack(client, false);
  await kept.closeAll();
});

test('a connection the server ended is dropped and the next run opens a new one', async () => {
  const session = startSession();
  const first = await session.run({ sql: 'SELECT pg_backend_pid() AS pid' });
  const pid = first.result.structuredContent.rows[0].pid;
  await admin(client => client.query('SELECT pg_terminate_backend($1)', [pid]));
  await new Promise(done => setTimeout(done, 200));
  const next = await session.run({ sql: 'SELECT pg_backend_pid() AS pid' });
  assert.equal(next.result.isError, false, next.result.content?.[0]?.text);
  assert.notEqual(next.result.structuredContent.rows[0].pid, pid);
  assert.equal(session.child.exitCode, null, 'the process lives on');
  await session.stop();
});

test('one session serves every database its calls hand it: one pool per connection, each at most 2 backends, every run answered', async () => {
  const session = startSession();
  const logins = [['capped_login', CAPPED], ['roomy_login', ROOMY], ['shared_login', SHARED]];
  const most = Object.fromEntries(logins.map(([login]) => [login, 0]));
  let watching = true;
  const watch = (async () => {
    while (watching) {
      for (const [login] of logins) most[login] = Math.max(most[login], await backendsOf(login));
      await new Promise(done => setTimeout(done, 20));
    }
  })();
  const runs = Array.from({ length: 51 }, (_, n) => session.run({ sql: 'SELECT $1::int AS n, current_user AS who, pg_sleep(0.05)', params: [n] }, {}, logins[n % 3][1]));
  const replies = await Promise.all(runs);
  watching = false;
  await watch;
  replies.forEach((reply, n) => {
    assert.equal(reply.result.isError, false, JSON.stringify(reply));
    assert.deepEqual([reply.result.structuredContent.rows[0].n, reply.result.structuredContent.rows[0].who], [n, logins[n % 3][0]], 'each run on the login its call handed');
  });
  for (const [login] of logins) assert.ok(most[login] >= 1 && most[login] <= 2, `${login} held ${most[login]} backends`);
  await session.stop();
});

test('a pool whose connections all closed is dropped with its connection', async () => {
  const firstConnection = 'first-pool-fixture';
  const secondConnection = 'second-pool-fixture';
  let opened = 0;
  const fake = () => ({ on() {}, end: async () => {} });
  const pools = connectionPools(async () => { opened += 1; return fake(); }, { idleCloseMs: 100, limitOf: async () => 4 });
  const first = await pools.of(firstConnection).take(1000);
  const second = await pools.of(secondConnection).take(1000);
  assert.equal(pools.size(), 2);
  assert.ok(pools.keys().every(key => /^[0-9a-f]{64}$/.test(key)), 'each pool is keyed by its connection\'s BLAKE3, never the value');
  pools.of(firstConnection).giveBack(first, false);
  pools.of(secondConnection).giveBack(second, false);
  await new Promise(done => setTimeout(done, 300));
  assert.equal(pools.size(), 0, 'both pools were dropped once their idle connections closed');
  assert.equal(opened, 2);
  await pools.closeAll();
});

test('an error never shows the connection a call handed: not its password when the statement or the connection itself is quoted', async () => {
  const session = startSession();
  const quoted = await session.run({ sql: 'SELECT $1::int', params: ['made-up-roomy-pw'] }, {}, ROOMY);
  assert.equal(quoted.result.isError, true);
  assert.match(quoted.result.content[0].text, /invalid input syntax for type integer/);
  assert.ok(!quoted.result.content[0].text.includes('made-up-roomy-pw'), quoted.result.content[0].text);
  const malformed = 'postgres://roomy_login:made-up-roomy-pw@127.0.0.1:not-a-port/postgres';
  const refused = await session.run({ sql: 'SELECT 1' }, {}, malformed);
  assert.equal(refused.result.isError, true);
  const words = refused.result.content[0].text;
  assert.ok(!words.includes('made-up-roomy-pw') && !words.includes(malformed), words);
  const none = await session.ask('tools/call', { name: 'run-sql', arguments: { credential_name: 'held-connection', sql: 'SELECT 1' } });
  assert.match(none.result.content[0].text, /no connection came with this call/);
  await session.stop();
});

test('a session started with its connection waits for a call, then calls that hand none reuse their selected connection', async () => {
  const session = startSession(CAPPED, { started: CAPPED });
  await session.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fd3-fixture', version: '1' } });
  assert.equal(await backendsOf('capped_login'), 0, 'no connection opened before a call selected its transport');
  // As wf sends it (trillion-x run_here.rs): no _meta at all.
  const request = { name: 'run-sql', arguments: { credential_name: 'held-connection', sql: 'SELECT pg_backend_pid() AS pid' } };
  const reply = await session.ask('tools/call', request);
  assert.equal(reply.result.isError, false, JSON.stringify(reply));
  assert.match(reply.result.content[0].text, /1 rows; the answer is in structuredContent/);
  assert.equal(await backendsOf('capped_login'), 1);
  const again = await session.ask('tools/call', request);
  assert.equal(again.result.structuredContent.rows[0].pid, reply.result.structuredContent.rows[0].pid, 'the next call reused its mode\'s connection');
  await session.stop();
});

test('a session started with an unreachable connection reports it on the first call and accepts a later handed connection', async () => {
  const unreachable = `postgres://capped_login:made-up-capped-pw@127.0.0.1:${PORT + 1}/postgres`;
  const session = startSession(unreachable, { started: unreachable });
  await session.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fd3-fixture', version: '1' } });
  const reply = await session.ask('tools/call', { name: 'run-sql', arguments: { credential_name: 'held-connection', sql: 'SELECT 1' } });
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /ECONNREFUSED|connect/);
  assert.ok(!reply.result.content[0].text.includes('made-up-capped-pw'), reply.result.content[0].text);
  const handed = await session.run({ sql: 'SELECT 1 AS one' }, {}, CAPPED);
  assert.equal(handed.result.structuredContent.rows[0].one, 1, 'a call that hands its own connection is served');
  await session.stop();
});

test('a run that names no connection is refused before any descriptor is read', async () => {
  const session = startSession();
  const reply = await session.ask('tools/call', { name: 'run-sql', arguments: { sql: 'SELECT 1' } });
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /no credential_name/);
  const unknown = await session.ask('tools/call', { name: 'something-else', arguments: {} });
  assert.equal(unknown.error.code, -32601);
  await session.stop();
});

test('a warm run costs the statement, not a connect: measured on this computer', async () => {
  const session = startSession();
  await session.run({ sql: 'SELECT 1' });
  const times = [];
  for (let n = 0; n < 50; n += 1) {
    const started = process.hrtime.bigint();
    const reply = await session.run({ sql: 'SELECT $1::int AS n', params: [n] });
    times.push(Number(process.hrtime.bigint() - started) / 1e6);
    assert.equal(reply.result.structuredContent.rows[0].n, n);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length / 2)];
  console.log(`kept run over stdin and stdout, local server: p50 ${p50.toFixed(2)} ms, max ${times.at(-1).toFixed(2)} ms`);
  assert.ok(p50 < 50, `a warm run took ${p50} ms at the median`);
  await session.stop();
});

test('a call the engine cancels is ended in the database at once: its statement stops and the next call still answers', async () => {
  const session = startSession(ROOMY);
  await session.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  // The engine numbers its calls itself; the session's own ask helper numbers from 1 after initialize (id 0).
  const asked = Date.now();
  const slow = session.run({ sql: 'SELECT pg_sleep(30)', statement_timeout_ms: 60000 });
  let sleeping = 0;
  while (sleeping === 0 && Date.now() - asked < 10_000) {
    await new Promise(done => setTimeout(done, 50));
    sleeping = await admin(async client => (await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'roomy_login' AND query LIKE 'SELECT pg_sleep(30)%' AND state = 'active'")).rows[0].n);
  }
  assert.equal(sleeping, 1, 'the statement runs');
  session.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason: 'the caller went away' } })}\n`);
  const reply = await slow;
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /canceling statement due to user request/);
  assert.ok(Date.now() - asked < 10_000, `the statement ended on the cancel, not after 30 s: ${Date.now() - asked} ms`);
  const left = await admin(async client => (await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(30)%' AND state = 'active'")).rows[0].n);
  assert.equal(left, 0, 'nothing of it runs on');
  const next = await session.run({ sql: 'SELECT 1 AS one' });
  assert.equal(next.result.structuredContent.rows[0].one, 1);
  await session.stop();
});

test('a statement past its time is ended by the server: pg_sleep(30) under a 2 s bound', async () => {
  const session = startSession(ROOMY);
  try {
    const asked = Date.now();
    // statement_timeout_ms less time-limits.json margin_ms (2000) is the bound the server holds: 2 s.
    const reply = await session.run({ sql: 'SELECT pg_sleep(30)', statement_timeout_ms: 2000 + TIME_LIMITS.margin_ms });
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /statement timeout/);
    assert.ok(Date.now() - asked < 8_000, `ended near its 2 s bound: ${Date.now() - asked} ms`);
  } finally {
    await session.stop();
  }
});

test('a call cancelled while it waits for a connection never runs', async () => {
  const calls = cancelling(async () => { throw new Error('no cancel connection is needed'); });
  const watched = calls.watch(7, 'postgres://unused');
  assert.equal(await calls.cancel(7), true);
  assert.equal(watched.signal.aborted, true);
  assert.throws(() => watched.lentTo({ processID: 1 }), /cancelled before a connection came/);
  watched.done();
  assert.equal(calls.running(), 0);
  assert.equal(await calls.cancel(8), false, 'a cancel of no running call changes nothing');
});

test('a call cancelled while it waits leaves the line at once: the next request takes the connection it would have', async () => {
  const fake = { on() {}, end: async () => {} };
  const kept = keptConnections(async () => fake, { idleCloseMs: 10_000, limitOf: async () => 1 });
  const first = await kept.take(5_000);
  const calls = cancelling(async () => { throw new Error('no cancel connection is needed'); });
  const watched = calls.watch(1, 'postgres://unused');
  const cancelled = kept.take(5_000, { signal: watched.signal });
  const next = kept.take(5_000);
  assert.equal(kept.waiting(), 2);
  await calls.cancel(1);
  await assert.rejects(cancelled, /cancelled before a connection came for it: nothing of it ran/);
  assert.equal(kept.waiting(), 1, 'the cancelled request is out of the line before any connection came');
  kept.giveBack(first, false);
  assert.equal(await next, fake, 'the connection went to the request behind it, still open');
  await assert.rejects(kept.take(5_000, { signal: watched.signal }), /cancelled before a connection came/, 'a call cancelled before it asks never joins the line');
  kept.giveBack(fake, false);
  await kept.closeAll();
});

test('a cold pool: 8 reads at once, each connect slowed to 3 s, all answer; the pool opens most_connections at once, not one after another', async () => {
  let connecting = 0;
  let mostConnecting = 0;
  let connects = 0;
  const slowOpen = async connection => {
    connects += 1;
    connecting += 1;
    mostConnecting = Math.max(mostConnecting, connecting);
    await new Promise(done => setTimeout(done, 3000));
    connecting -= 1;
    return openClient(connection);
  };
  const pools = connectionPools(slowOpen);
  const started = Date.now();
  const answers = await Promise.all(Array.from({ length: 8 }, (_, n) =>
    answerCall(pools, { credential_name: 'held-connection', sql: 'SELECT $1::int AS n', params: [n], statement_timeout_ms: 5000 }, { held: { 3: CONNECTION } })));
  const took = Date.now() - started;
  assert.deepEqual(answers.map(answer => answer.rows[0].n), Array.from({ length: 8 }, (_, n) => n), 'every read answered, none refused after 3000 ms');
  assert.equal(mostConnecting, TIME_LIMITS.most_connections, 'the queued reads opened most_connections connections at once');
  assert.equal(connects, TIME_LIMITS.most_connections, 'and no more: the rest waited for those');
  assert.ok(took < 3000 * 2, `the burst paid one connect, not one after another (${took} ms)`);
  await pools.closeAll();
});

test('an unreachable database is still refused within the run\'s limit, with nothing run', async () => {
  const refused = connectionPools(openClient);
  const started = Date.now();
  await assert.rejects(answerCall(refused, { credential_name: 'held-connection', sql: 'SELECT 1', statement_timeout_ms: 5000 },
    { held: { 3: 'postgres://nobody:made-up-pw@127.0.0.1:1/postgres' } }), /ECONNREFUSED/);
  assert.ok(Date.now() - started < 5000, 'a refused connect answers at once, not at the end of the run');
  const silent = connectionPools(() => new Promise(() => {}));
  const quiet = Date.now();
  let connectionWaitMs;
  await assert.rejects(answerCall(silent, { credential_name: 'held-connection', sql: 'SELECT 1', statement_timeout_ms: 5000 },
    { held: { 3: 'postgres://nobody:made-up-pw@192.0.2.1:5432/postgres' } }, undefined, {}, usedMs => (connectionWaitMs = 300 - usedMs)),
  error => {
    const refusedWithin = error.message.match(/no connection to this database came free within the run's (\d+) ms.*nothing was run/);
    assert.ok(refusedWithin, error.message);
    assert.ok(Number.isInteger(connectionWaitMs) && connectionWaitMs > 0 && connectionWaitMs <= 300,
      `the connection gets only the run's remaining time (${connectionWaitMs} ms)`);
    assert.equal(Number(refusedWithin[1]), connectionWaitMs, 'the refusal reports the remaining time it was given');
    return true;
  });
  assert.ok(Date.now() - quiet < 1000, 'a connect that never answers is refused when the run\'s time ends');
});

test('a statement\'s time starts when its connection is handed over, and never passes the run\'s end', async () => {
  const pools = connectionPools(async connection => { await new Promise(done => setTimeout(done, 400)); return openClient(connection); });
  const timeOf = async (statementMs, runLeft) => (await answerCall(pools, { credential_name: 'held-connection', sql: "SELECT setting::int AS ms FROM pg_settings WHERE name = 'statement_timeout'", statement_timeout_ms: statementMs },
    { held: { 3: CONNECTION } }, undefined, {}, runLeft)).rows[0].ms;
  assert.equal(await timeOf(5000, usedMs => 300_000 - usedMs), 5000 - TIME_LIMITS.margin_ms, 'a 400 ms wait for the connection takes nothing from the statement\'s 3000 ms');
  const short = await timeOf(5000, usedMs => 1000 - usedMs);
  assert.ok(short > 0 && short <= 1000, `a run with less left than the statement asks gets what is left (${short} ms)`);
  await pools.closeAll();
});

test('one process holds at most its whole budget across pools: an idle connection of another pool is closed to make room, a busy one is waited for', async () => {
  let open = 0;
  let peak = 0;
  const fake = () => { open += 1; peak = Math.max(peak, open); return { on() {}, end: async () => { open -= 1; } }; };
  const pools = connectionPools(async () => fake(), { idleCloseMs: 60000, limitOf: async () => 2, budget: connectionBudget(3) });
  const logins = ['a', 'b', 'c', 'd', 'e'].map(name => `postgres://${name}-login:made-up-${name}-pw@127.0.0.1:${PORT}/${name}`);
  for (const login of logins) {
    const client = await pools.of(login).take(1000);
    pools.of(login).giveBack(client, false);
  }
  assert.ok(peak <= 3, `five logins one after another held ${peak} connections at once, over the budget of 3`);
  const held = await Promise.all(logins.slice(0, 3).map(login => pools.of(login).take(1000)));
  let fourth = false;
  const waiting = pools.of(logins[3]).take(1000).then(client => { fourth = true; return client; });
  await new Promise(done => setTimeout(done, 50));
  assert.equal(fourth, false, 'the fourth login waits while the three connections of the budget are all in use');
  pools.of(logins[0]).giveBack(held[0], false);
  const client = await waiting;
  assert.equal(fourth, true);
  assert.ok(peak <= 3, `peak ${peak}`);
  pools.of(logins[3]).giveBack(client, false);
  pools.of(logins[1]).giveBack(held[1], false);
  pools.of(logins[2]).giveBack(held[2], false);
  await pools.closeAll();
});
