import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixtureFolder, startThrowaway } from './database.ts';

test('the fixture makes private short socket folders for long temporary roots', () => {
  const proxy = process.env.HTTPS_PROXY;
  const temporaryRoot = process.env.TMPDIR;
  const folders: string[] = [];
  try {
    for (const root of ['/tmp/' + 'tool-run-'.repeat(35), '/tmp/' + 'é'.repeat(55)]) {
      assert.ok(Buffer.byteLength(join(root, 'merge-ops-XXXXXX', '.s.PGSQL.65535')) > 103);
      const folder = makeFixtureFolder(root);
      folders.push(folder);
      assert.match(folder, /^\/tmp\/merge-ops-[A-Za-z0-9]+$/);
      assert.ok(Buffer.byteLength(join(folder, '.s.PGSQL.65535')) <= 103);
      assert.equal(statSync(folder).mode & 0o777, 0o700);
    }
    assert.notEqual(folders[0], folders[1], 'each fixture owns its own directory');
    const nested = makeFixtureFolder(folders[0]);
    assert.equal(nested.startsWith(folders[0] + '/'), true, 'a short requested root is preserved');
  } finally {
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  }
  assert.equal(process.env.TMPDIR, temporaryRoot);
  assert.equal(process.env.HTTPS_PROXY, proxy);
});

test('the fixture uses a short socket folder with an actual long inherited TMPDIR', () => {
  const temporaryRoot = process.env.TMPDIR;
  const proxy = process.env.HTTPS_PROXY;
  const long = join(tmpdir(), 'tool-run-'.repeat(35));
  const program = `import { makeFixtureFolder } from ${JSON.stringify(new URL('./database.ts', import.meta.url).href)};
    import { tmpdir } from 'node:os';
    import { rmSync, statSync } from 'node:fs';
    const folder = makeFixtureFolder();
    try { console.log(JSON.stringify({ temporaryRoot: tmpdir(), folder, mode: statSync(folder).mode & 0o777 })); }
    finally { rmSync(folder, { recursive: true, force: true }); }`;
  const result = JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', program], {
    encoding: 'utf8', env: { ...process.env, TMPDIR: long }, timeout: 15000,
  }));
  assert.equal(result.temporaryRoot, long);
  assert.match(result.folder, /^\/tmp\/merge-ops-[A-Za-z0-9]+$/);
  assert.ok(Buffer.byteLength(join(result.folder, '.s.PGSQL.65535')) <= 103);
  assert.equal(result.mode, 0o700);
  assert.equal(process.env.TMPDIR, temporaryRoot, 'only the isolated child receives the long TMPDIR');
  assert.equal(process.env.HTTPS_PROXY, proxy);
});

test('the native fixture uses its private socket and keeps the real SQL runner bounds', async () => {
  const proxy = process.env.HTTPS_PROXY;
  const fixture = await startThrowaway(['fixture_transport']);
  try {
    const read = await fixture.io.sql({ database: 'fixture_transport', sql: `SELECT
      inet_server_addr() IS NULL AS filesystem_socket,
      current_setting('listen_addresses') AS listens,
      current_setting('unix_socket_directories') AS socket_folder,
      current_database() AS database,
      current_setting('application_name') AS caller,
      current_setting('statement_timeout') AS statement_bound,
      current_setting('idle_in_transaction_session_timeout') AS transaction_bound`, params: [] });
    assert.equal(read.rows[0].filesystem_socket, true);
    assert.equal(read.rows[0].listens, '');
    assert.ok(Buffer.byteLength(join(read.rows[0].socket_folder, '.s.PGSQL.65535')) <= 103);
    assert.equal(statSync(read.rows[0].socket_folder).mode & 0o777, 0o700);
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
