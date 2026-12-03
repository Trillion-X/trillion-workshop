// tools/run-sql-in-my-database/test/start-a-computer-sql-runner.test.mjs
//
// tool:start-a-computer's apply runs each statement with this tool's do-work/run-sql.mjs as a one-run process (its
// read-data/apply-a-computer-row.json `sql_runner`, run by do-work/apply-a-computer-row.mjs `sqlBy`): the statement on standard
// input, the connection on descriptor 3, one answer, and the process ends. Why: on Dec 2 2026 this tool's own process became a
// kept session (serve-sql-calls.mjs), and run-sql.mjs lost its one-run entry for a while; Elestio's connection-limit apply then
// ended at 5:30:51 PM CST with EPIPE, because the runner wrote to a program that no longer read its input.
// A real PostgreSQL server in a temp folder; the argv is the DATA's own, with {workshop} this checkout.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import { sqlBy } from '../../start-a-computer/do-work/apply-a-computer-row.mjs';

const PORT = 55100 + (process.pid % 800);
const PASSWORD = 'made-up-admin-pw-for-the-sql-runner';
const CONNECTION = `postgres://postgres:${PASSWORD}@127.0.0.1:${PORT}/postgres`;
const WORKSHOP = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');
const DEFAULTS = JSON.parse(readFileSync(new URL('../../start-a-computer/read-data/apply-a-computer-row.json', import.meta.url), 'utf8'));
let server;

before(async () => {
  server = new EmbeddedPostgres({ databaseDir: tempFolder(join(tmpdir(), 'sql-runner-')), user: 'postgres', password: PASSWORD, port: PORT, persistent: false, onLog: () => {}, onError: () => {} });
  await server.initialise();
  await server.start();
});
after(async () => { await server.stop(); });

test('the sql_runner the DATA names answers select 1 as one run, and a refusal is the database\'s words without the connection', async () => {
  const argv = DEFAULTS.sql_runner.map(part => part.replaceAll('{workshop}', WORKSHOP));
  const sql = sqlBy(argv, CONNECTION, 'row-connection');
  const answer = await sql('SELECT 1 AS one', []);
  assert.deepEqual(answer.rows, [{ one: 1 }]);
  assert.equal(answer.row_count, 1);
  const withParams = await sql('SELECT $1::int + 1 AS two', [1]);
  assert.deepEqual(withParams.rows, [{ two: 2 }]);
  await assert.rejects(sql('SELECT no_such_column', []), error => {
    assert.match(error.message, /no_such_column/);
    assert.doesNotMatch(error.message, new RegExp(PASSWORD));
    return true;
  });
});
