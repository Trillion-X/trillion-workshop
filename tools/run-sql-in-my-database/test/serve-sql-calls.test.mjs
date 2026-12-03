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
import { capOf, keptConnections, TIME_LIMITS } from '../do-work/serve-sql-calls.mjs';
import { openClient } from '../do-work/run-sql.mjs';

const PORT = 56000 + (process.pid % 900);
const PASSWORD = 'made-up-admin-pw-for-the-kept-session';
const CONNECTION = `postgres://postgres:${PASSWORD}@127.0.0.1:${PORT}/postgres`;
const CAPPED = `postgres://capped_login:made-up-capped-pw@127.0.0.1:${PORT}/postgres`;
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
});
after(async () => { await server.stop(); });

/** The process as the engine starts it: `initialize`, then one call per run; each call answers its own reply. */
const startSession = (connection = CONNECTION) => {
  const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  child.stdio[3].end(connection);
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
  const run = (input, meta) => ask('tools/call', { name: 'run-sql', arguments: { credential_name: 'held-connection', ...input }, ...(meta ? { _meta: meta } : {}) });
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

test('fifty runs at once to one database use at most the login\'s own CONNECTION LIMIT of backends, and every one answers', async () => {
  const session = startSession(CAPPED);
  let most = 0;
  let watching = true;
  const watch = (async () => { while (watching) { most = Math.max(most, await backendsOf('capped_login')); await new Promise(done => setTimeout(done, 20)); } })();
  const replies = await Promise.all(Array.from({ length: 50 }, (_, n) => session.run({ sql: 'SELECT $1::int AS n, pg_sleep(0.05)', params: [n] })));
  watching = false;
  await watch;
  assert.deepEqual(replies.map(reply => reply.result.structuredContent?.rows?.[0]?.n), Array.from({ length: 50 }, (_, n) => n), 'every run answered, none refused');
  assert.ok(most <= 4, `the login's limit is 4 and ${most} backends were open`);
  assert.ok(most >= 1);
  await session.stop();
  await new Promise(done => setTimeout(done, 300));
  assert.equal(await backendsOf('capped_login'), 0, 'the process ending closes them all');
});

test('a kept connection idle past its close time is closed, so a quiet pool holds no backend', async () => {
  const kept = keptConnections(() => openClient(CAPPED), { idleCloseMs: 300 });
  const clients = await Promise.all([kept.take(), kept.take()]);
  assert.equal(kept.cap(), 4, 'the cap is the login\'s own CONNECTION LIMIT');
  for (const client of clients) kept.giveBack(client, false);
  assert.equal(await backendsOf('capped_login'), 2);
  await new Promise(done => setTimeout(done, 700));
  assert.equal(kept.open(), 0);
  assert.equal(await backendsOf('capped_login'), 0, 'idle connections are closed after the idle time');
  // A request after that opens one again.
  const again = await kept.take();
  assert.equal(kept.open(), 1);
  kept.giveBack(again, false);
  await kept.closeAll();
});

test('the cap is the login\'s limit, or the DATA\'s number when the login sets none; requests past it wait in order', async () => {
  assert.equal(capOf(4), 4);
  assert.equal(capOf(-1), TIME_LIMITS.connections_when_the_login_sets_no_limit);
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
