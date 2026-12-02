// tool:run-sql-in-my-database-kept: the process the engine keeps (do-work/serve-sql-calls.mjs), started as the engine starts a
// session that takes calls: the connection string on descriptor 3, MCP lines on standard input and output. A real PostgreSQL
// server in a temp folder.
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
import { requestOf } from '../do-work/serve-sql-calls.mjs';

const PORT = 56000 + (process.pid % 900);
const PASSWORD = 'made-up-admin-pw-for-the-kept-session';
const CONNECTION = `postgres://postgres:${PASSWORD}@127.0.0.1:${PORT}/postgres`;
const SERVER = fileURLToPath(new URL('../do-work/serve-sql-calls.mjs', import.meta.url));
let server;

before(async () => {
  server = new EmbeddedPostgres({ databaseDir: tempFolder(join(tmpdir(), 'kept-sql-')), user: 'postgres', password: PASSWORD, port: PORT, persistent: false, onLog: () => {}, onError: () => {} });
  await server.initialise();
  await server.start();
});
after(async () => { await server.stop(); });

/** The kept process as the engine starts it: `initialize`, then calls; each call answers its own reply. */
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
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const ask = (method, params) => new Promise(answer => {
    const id = next++;
    waiting.set(id, answer);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const call = argumentsGiven => ask('tools/call', { name: 'run-sql', arguments: argumentsGiven });
  const ended = new Promise(done => child.on('exit', code => done(code)));
  return { child, ask, call, ended, stderr: () => stderr, stop: () => { child.stdin.end(); return ended; } };
};

test('calls are answered on one kept connection: one server process answers each, and no prepared statement is left on it', async () => {
  const session = startSession();
  const hello = await session.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(hello.result.serverInfo.name, 'run-sql-in-my-database-kept');
  const pids = new Set();
  for (let n = 0; n < 5; n += 1) {
    const reply = await session.call({ sql: 'SELECT pg_backend_pid() AS pid, $1::int AS n', params: [n] });
    assert.equal(reply.result.isError, false);
    assert.equal(reply.result.structuredContent.rows[0].n, n);
    pids.add(reply.result.structuredContent.rows[0].pid);
  }
  assert.equal(pids.size, 1, 'one server process answered every call');
  const left = await session.call({ sql: 'SELECT count(*)::int AS n FROM pg_prepared_statements' });
  assert.equal(left.result.structuredContent.rows[0].n, 0, 'no statement stays prepared on the kept connection');
  assert.equal(await session.stop(), 0, 'closing its input ends the process cleanly');
});

test('statements run in one transaction as tool:run-sql-in-my-database runs them, and a refusal is the database\'s own words without the connection', async () => {
  const session = startSession();
  await session.call({ sql: 'CREATE TABLE IF NOT EXISTS kept_rows (id int primary key)' });
  const kept = await session.call({ statements: [{ sql: 'INSERT INTO kept_rows VALUES (1)' }, { sql: 'INSERT INTO kept_rows VALUES (2)' }], then: 'commit' });
  assert.equal(kept.result.structuredContent.refused, 0);
  const refused = await session.call({ statements: [{ sql: 'INSERT INTO kept_rows VALUES (3)' }, { sql: 'INSERT INTO kept_rows VALUES (1)' }], then: 'commit' });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /duplicate key/);
  assert.doesNotMatch(refused.result.content[0].text, new RegExp(PASSWORD));
  const rows = await session.call({ sql: 'SELECT id FROM kept_rows ORDER BY id' });
  assert.deepEqual(rows.result.structuredContent.rows.map(row => row.id), [1, 2], 'the refused transaction kept nothing');
  const after = await session.call({ sql: 'SELECT 1 AS still' });
  assert.equal(after.result.structuredContent.rows[0].still, 1, 'the connection serves the next call after a refusal');
  await session.stop();
});

test('two calls at once never share a transaction: each holds its own connection until it answers', async () => {
  const session = startSession();
  await session.call({ sql: 'CREATE TABLE IF NOT EXISTS apart (id int primary key)' });
  const slow = session.call({ statements: [{ sql: 'INSERT INTO apart VALUES (10)' }, { sql: 'SELECT pg_sleep(0.4)' }], then: 'rollback' });
  const quick = await session.call({ sql: 'SELECT count(*)::int AS n FROM apart' });
  assert.equal(quick.result.structuredContent.rows[0].n, 0, 'the quick call does not see the slow call\'s open transaction');
  assert.equal((await slow).result.structuredContent.refused, 0);
  const pids = new Set();
  const both = await Promise.all([0, 1].map(() => session.call({ sql: 'SELECT pg_backend_pid() AS pid, pg_sleep(0.2)' })));
  for (const reply of both) pids.add(reply.result.structuredContent.rows[0].pid);
  assert.equal(pids.size, 2, 'calls at the same time are answered on two connections');
  await session.stop();
});

test('each call has its own time: a long statement is ended by the server, and the next call is not held to that time', async () => {
  const session = startSession();
  const cut = await session.call({ sql: 'SELECT pg_sleep(3)', statement_timeout_ms: 2300 });
  assert.equal(cut.result.isError, true);
  assert.match(cut.result.content[0].text, /statement timeout/);
  const set = await session.call({ sql: "SELECT current_setting('statement_timeout') AS statement" });
  assert.equal(set.result.structuredContent.rows[0].statement, '118s', 'the next call gets the default time again, not the shorter one before it');
  await session.stop();
});

test('a connection the server ended is dropped and the next call opens a new one', async () => {
  const session = startSession();
  const first = await session.call({ sql: 'SELECT pg_backend_pid() AS pid' });
  const pid = first.result.structuredContent.rows[0].pid;
  const admin = new pg.Client({ connectionString: CONNECTION });
  await admin.connect();
  await admin.query('SELECT pg_terminate_backend($1)', [pid]);
  await admin.end();
  await new Promise(done => setTimeout(done, 200));
  const next = await session.call({ sql: 'SELECT pg_backend_pid() AS pid' });
  assert.equal(next.result.isError, false, next.result.content?.[0]?.text);
  assert.notEqual(next.result.structuredContent.rows[0].pid, pid);
  assert.equal(session.child.exitCode, null, 'the process lives on');
  await session.stop();
});

test('a call names no connection and no value of one run: database, credential_name, use, fence and recipes are refused', async () => {
  for (const field of ['database', 'credential_name', 'use', 'fence', 'recipe', 'role_credential_name', 'value_credential_name']) {
    assert.throws(() => requestOf({ sql: 'SELECT 1', [field]: 'x' }), new RegExp(`gives no ${field}`));
  }
  assert.deepEqual(requestOf({ sql: 'SELECT 1', database: null }), { sql: 'SELECT 1', database: null });
  const session = startSession();
  const refused = await session.call({ sql: 'SELECT 1', database: 'another_database' });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /session's connection is the one its start input named/);
  const listed = await session.ask('tools/list', {});
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ['run-sql']);
  const unknown = await session.ask('tools/call', { name: 'something-else', arguments: {} });
  assert.equal(unknown.error.code, -32601);
  await session.stop();
});

test('a session handed no connection answers each call with the words of a run handed none', async () => {
  const session = startSession('');
  const reply = await session.call({ sql: 'SELECT 1' });
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /No database connection was handed/);
  await session.stop();
});

test('a warm call costs the statement, not a connect: measured on this computer', async () => {
  const session = startSession();
  await session.call({ sql: 'SELECT 1' });
  const times = [];
  for (let n = 0; n < 50; n += 1) {
    const started = process.hrtime.bigint();
    const reply = await session.call({ sql: 'SELECT $1::int AS n', params: [n] });
    times.push(Number(process.hrtime.bigint() - started) / 1e6);
    assert.equal(reply.result.structuredContent.rows[0].n, n);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length / 2)];
  console.log(`kept call over stdin and stdout, local server: p50 ${p50.toFixed(2)} ms, max ${times.at(-1).toFixed(2)} ms`);
  assert.ok(p50 < 50, `a warm call took ${p50} ms at the median`);
  await session.stop();
});
