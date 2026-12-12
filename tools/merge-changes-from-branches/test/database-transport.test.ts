import test from 'node:test';
import assert from 'node:assert/strict';
import { startThrowaway } from './database.ts';

test('the native fixture uses its private socket and keeps the real SQL runner bounds', async () => {
  const proxy = process.env.HTTPS_PROXY;
  const fixture = await startThrowaway(['fixture_transport']);
  try {
    const read = await fixture.io.sql({ database: 'fixture_transport', sql: `SELECT
      inet_server_addr() IS NULL AS filesystem_socket,
      current_setting('listen_addresses') AS listens,
      current_database() AS database,
      current_setting('application_name') AS caller,
      current_setting('statement_timeout') AS statement_bound,
      current_setting('idle_in_transaction_session_timeout') AS transaction_bound`, params: [] });
    assert.equal(read.rows[0].filesystem_socket, true);
    assert.equal(read.rows[0].listens, '');
    assert.equal(read.rows[0].database, 'fixture_transport');
    assert.notEqual(read.rows[0].statement_bound, '0');
    assert.notEqual(read.rows[0].transaction_bound, '0');
    assert.equal(process.env.HTTPS_PROXY, proxy, 'the run proxy setting remains intact');
    await assert.rejects(fixture.io.sql({ database: 'not_owned_by_this_fixture', sql: 'SELECT 1', params: [] }), /owns no such connection/);
    await assert.rejects(fixture.plain('not_owned_by_this_fixture', 'SELECT 1'), /owns no database/);
  } finally {
    await fixture.stop();
  }
  assert.equal(process.env.HTTPS_PROXY, proxy);
});
