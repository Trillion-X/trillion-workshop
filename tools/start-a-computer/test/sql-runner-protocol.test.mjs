// tools/start-a-computer/test/sql-runner-protocol.test.mjs
//
// The apply runs each statement with the program its DATA names (read-data/apply-a-computer-row.json `sql_runner`, run by
// do-work/apply-a-computer-row.mjs `sqlBy`) as a one-run process: the request on standard input, the connection on
// descriptor 3, one JSON answer on standard output. A made-up runner here proves this side of that protocol; the runner the
// DATA names (tools/run-sql-in-my-database do-work/run-sql.mjs) proves its own side in that tool's
// test/one-statement-as-one-process.test.mjs. Why: on Dec 2 2026 the named runner lost its one-run entry for a while, and
// Elestio's connection-limit apply ended at 5:30:51 PM CST with EPIPE.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sqlBy } from '../do-work/apply-a-computer-row.mjs';

const DEFAULTS = JSON.parse(readFileSync(new URL('../read-data/apply-a-computer-row.json', import.meta.url), 'utf8'));
const WORKSHOP = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');

// A made-up runner: it answers with what it was given, so the test sees the request and the connection arrive apart.
const ECHO = `const fs = require('fs');
const connection = fs.readFileSync(3, 'utf8');
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
if (request.sql === 'refuse') { process.stderr.write('column "x" does not exist'); process.exit(1); }
process.stdout.write(JSON.stringify({ rows: [{ request, connection_length: connection.length }], row_count: 1 }));`;

test('sqlBy gives the request on stdin and the connection on descriptor 3, and reads one answer', async () => {
  const sql = sqlBy([process.execPath, '-e', ECHO], 'made-up-connection', 'row-connection');
  const answer = await sql('SELECT $1', [7]);
  assert.deepEqual(answer.rows[0].request, { credential_name: 'row-connection', sql: 'SELECT $1', params: [7] });
  assert.equal(answer.rows[0].connection_length, 'made-up-connection'.length);
  await assert.rejects(sql('refuse', []), /column "x" does not exist/);
});

test('the DATA names a runner this Workshop holds', () => {
  const argv = DEFAULTS.sql_runner.map((part) => part.replaceAll('{workshop}', WORKSHOP));
  assert.ok(argv.slice(1).some((part) => part.endsWith('.mjs') && existsSync(part)), JSON.stringify(DEFAULTS.sql_runner));
});
