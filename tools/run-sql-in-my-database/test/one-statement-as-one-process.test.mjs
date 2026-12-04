// tools/run-sql-in-my-database/test/one-statement-as-one-process.test.mjs
//
// do-work/run-sql.mjs as a one-run process, the way a caller that holds a connection runs it (tool:start-a-computer's
// sql_runner is one): the request on standard input, the connection on descriptor 3, one JSON answer on standard output,
// and the process ends. Why: on Dec 2 2026 this tool's own process became a kept session (serve-sql-calls.mjs), and
// run-sql.mjs lost its one-run entry for a while; Elestio's connection-limit apply then ended at 5:30:51 PM CST with EPIPE,
// because the caller wrote to a program that no longer read its input. A refusal says the database's words, never the
// connection. A real PostgreSQL server in a temp folder.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

const PORT = 55100 + (process.pid % 800);
const PASSWORD = 'made-up-admin-pw-for-the-one-run-entry';
const CONNECTION = `postgres://postgres:${PASSWORD}@127.0.0.1:${PORT}/postgres`;
const ENTRY = fileURLToPath(new URL('../do-work/run-sql.mjs', import.meta.url));
let server;

before(async () => {
  server = new EmbeddedPostgres({ databaseDir: tempFolder(join(tmpdir(), 'one-run-entry-')), user: 'postgres', password: PASSWORD, port: PORT, persistent: false, onLog: () => {}, onError: () => {} });
  await server.initialise();
  await server.start();
});
after(async () => { await server.stop(); });

// One run: the request on stdin, the connection on descriptor 3, as a caller holding the connection gives them.
const once = (sql, params) => new Promise((done, fail) => {
  const child = spawn(process.execPath, [ENTRY], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  child.on('error', fail).on('close', (code) => done({ code, out, err }));
  child.stdio[3].end(CONNECTION);
  child.stdin.end(JSON.stringify({ credential_name: 'row-connection', sql, params }));
});

test('one statement runs as one process: one answer, then the process ends; a refusal is the database\'s words without the connection', async () => {
  const one = await once('SELECT 1 AS one', []);
  assert.equal(one.code, 0, one.err);
  assert.deepEqual(JSON.parse(one.out).rows, [{ one: 1 }]);
  assert.equal(JSON.parse(one.out).row_count, 1);
  const two = await once('SELECT $1::int + 1 AS two', [1]);
  assert.deepEqual(JSON.parse(two.out).rows, [{ two: 2 }]);
  const refused = await once('SELECT no_such_column', []);
  assert.notEqual(refused.code, 0);
  assert.match(refused.err, /no_such_column/);
  assert.doesNotMatch(refused.err + refused.out, new RegExp(PASSWORD));
});
