// tools/keep-a-postgres-database-on-a-computer/test/a-pool-unit.test.mjs
//
// A connection pool in front of a database server, rendered by start-a-computer from a row that names prepare-a-pool-unit.mjs:
// the PgBouncer package's unit run by a drop-in, its settings (session mode only), its access file from `reach`, and the
// verifier lookup the server's superuser runs. The same rendered files were run against PostgreSQL 18 and PgBouncer 1.26.1 in
// a container on Dec 1 2026: a login through the pool, one server backend reused by two client logins, DISCARD ALL clearing a
// session setting, a superuser refused, TLS required by a hostssl line, and a renewed certificate served after a reload while
// an open session stayed up (scripts/copy-files-for-a-reader-then-reload.sh).
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderWhatItRuns, withPrepared } from '../../start-a-computer/do-work/render-what-a-computer-runs.mjs';

const MODULE = 'tools/keep-a-postgres-database-on-a-computer/prepare-a-pool-unit.mjs';
const pool = {
  unit: 'pgbouncer.service', user: 'pgbouncer', state: '/var/lib/pgbouncer', description: 'Connection pool', prepare: MODULE,
  pool: { folder: '/etc/example-pool', listen: ['192.0.2.9', '127.0.0.1'], port: 6432, server: { host: '127.0.0.1', port: 5432 }, auth: { login: 'pgbouncer', database: 'postgres', socket: '/run/postgresql' }, tls: { folder: '/etc/example-pool/tls' } },
  reach: [
    { for: 'this computer', hba: [{ type: 'host', database: 'all', user: 'all', address: '127.0.0.1/32', method: 'scram-sha-256' }] },
    { for: 'anywhere, over TLS', firewall_allow: ['6432/tcp'], hba: [{ type: 'hostssl', database: 'all', user: 'all', address: '0.0.0.0/0', method: 'scram-sha-256' }] },
  ],
};
const rendered = async unit => {
  const runs = await withPrepared({ units: [unit] });
  const files = renderWhatItRuns(runs);
  return { unit: runs.units[0], text: path => files.find(file => file.path === path)?.text };
};

test('a pool renders a session-mode PgBouncer whose logins are checked by its access file and the server\'s own verifiers', async () => {
  const { unit, text } = await rendered(pool);
  const settings = text('/etc/example-pool/pgbouncer.ini');
  for (const line of ['pool_mode = session', 'server_reset_query = DISCARD ALL', 'auth_type = hba', 'listen_addr = 192.0.2.9,127.0.0.1', 'listen_port = 6432',
    'postgres = host=/run/postgresql port=5432', '* = host=127.0.0.1 port=5432', 'auth_user = pgbouncer', 'auth_query = SELECT login, verifier FROM pgbouncer.verifier_of($1)',
    'client_tls_cert_file = /etc/example-pool/tls/tls.crt', 'client_tls_protocols = tlsv1.3', 'log_connections = 0']) {
    assert.ok(settings.split('\n').includes(line), line);
  }
  assert.equal(text('/etc/example-pool/pg_hba.conf'), 'host all all 127.0.0.1/32 scram-sha-256\nhostssl all all 0.0.0.0/0 scram-sha-256\n');
  assert.equal(text('/etc/example-pool/userlist.txt'), '"pgbouncer" ""\n', 'the pool\'s own login has no password: peer admits it on the socket');
  const lookup = text('/etc/example-pool/verifier-lookup.sql');
  assert.match(lookup, /SECURITY DEFINER/);
  assert.match(lookup, /rolcanlogin AND NOT rolsuper AND NOT rolreplication AND rolname <> 'pgbouncer'/);
  assert.match(lookup, /REVOKE ALL ON FUNCTION pgbouncer\.verifier_of\(text\) FROM PUBLIC;/);
  const dropIn = text('/etc/systemd/system/pgbouncer.service.d/pool-drop-in.conf');
  assert.match(dropIn, /^User=pgbouncer$/m);
  assert.match(dropIn, /^ExecStart=\n^ExecStart=\/usr\/sbin\/pgbouncer \/etc\/example-pool\/pgbouncer\.ini$/m);
  assert.doesNotMatch(dropIn, /LoadCredential/, 'the certificate is a copy the job keeps current and the pool reloads, never a start-only credential');
  assert.equal(text('/etc/systemd/system/pgbouncer.service'), undefined, 'the package\'s own unit file is kept; only its drop-in is written');
  const thenOf = path => unit.files.find(file => file.path === path).then;
  assert.deepEqual(thenOf('/etc/example-pool/pgbouncer.ini'), [['systemctl', 'try-reload-or-restart', 'pgbouncer.service']], 'a changed setting is read at a reload');
  assert.deepEqual(thenOf('/etc/example-pool/verifier-lookup.sql').at(0).slice(0, 4), ['runuser', '-u', 'postgres', '--']);
});

test('a pool in transaction mode, or one whose account is not its lookup login, is refused', async () => {
  await assert.rejects(rendered({ ...pool, pool: { ...pool.pool, mode: 'transaction' } }), /only session pools are kept/);
  await assert.rejects(rendered({ ...pool, user: 'postgres' }), /user must be pool\.auth\.login/);
  await assert.rejects(rendered({ ...pool, reach: [] }), /reach is a list of entries/);
  await assert.rejects(rendered({ ...pool, pool: { ...pool.pool, tls: { folder: 'relative' } } }), /pool\.tls is \{ folder \}/);
  await assert.rejects(rendered({ ...pool, reach: [{ hba: [{ type: 'host', database: 'all', user: 'all', address: '0.0.0.0/0 trust\nhost', method: 'trust' }] }] }), /each one word/);
});
