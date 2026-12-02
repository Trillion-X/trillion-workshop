// tools/keep-a-postgres-database-on-a-computer/test/set-up-postgres-role.test.mjs
//
// scripts/set-up-postgres-role.sh run as it is, on a real Postgres in a Docker container (the Mac's own, no server touched):
// `psql` is a shim that runs the container's psql, and the held connection string is a file under CREDENTIALS_DIRECTORY, as the
// unit gives it. Today's case: a database renamed to a name whose tables the acts-as role has no rights on. The run must refuse in
// plain words and leave the login's `role` setting as it was; with the rights given it sets the login to act as the role.
// Every name is invented. The test is skipped, said so in its name, on a computer without Docker or the postgres:17-alpine image.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'set-up-postgres-role.sh');
const image = 'postgres:17-alpine';
const docker = (args, input) => spawnSync('docker', args, { encoding: 'utf8', input });
const haveDocker = docker(['image', 'inspect', image]).status === 0;
const container = `set-up-postgres-role-test-${process.pid}`;

const sql = (text) => { const done = docker(['exec', '-i', container, 'psql', '-U', 'postgres', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres'], text); assert.equal(done.status, 0, done.stderr); return done.stdout.trim(); };
const sqlIn = (database, text) => { const done = docker(['exec', '-i', container, 'psql', '-U', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', database], text); assert.equal(done.status, 0, done.stderr); };

const shims = mkdtempSync(join(tmpdir(), 'set-up-postgres-role-shims-'));
const creds = mkdtempSync(join(tmpdir(), 'set-up-postgres-role-creds-'));
mkdirSync(shims, { recursive: true });
writeFileSync(join(shims, 'psql'), `#!/bin/sh\nexec docker exec -i -e PG_ROLE -e PG_PASSWORD -e PG_DATABASE -e PG_MAKES_ROLES -e PG_MAKES_DATABASES -e PG_ACTS_AS -e PG_ROLE_SETTINGS ${container} psql -U postgres "$@"\n`);
chmodSync(join(shims, 'psql'), 0o755);

const run = (database, actsAs) => {
  writeFileSync(join(creds, 'login'), `postgresql://example_login:example-password@127.0.0.1/${database}`);
  return spawnSync('sh', [script], { encoding: 'utf8', env: { PATH: `${shims}:${process.env.PATH}`, CREDENTIALS_DIRECTORY: creds, SECRET_NAME: 'login', PG_ACTS_AS: actsAs } });
};
const loginSetting = (database) => sql(`SELECT COALESCE((SELECT s FROM pg_db_role_setting d, unnest(d.setconfig) s WHERE d.setdatabase = (SELECT oid FROM pg_database WHERE datname = '${database}') AND d.setrole = (SELECT oid FROM pg_roles WHERE rolname = 'example_login') AND s LIKE 'role=%'), '')`);

test('set-up-postgres-role refuses an acts-as role that reads nothing, and sets one that does', { skip: haveDocker ? false : `needs Docker with ${image}` }, async (t) => {
  assert.equal(docker(['run', '-d', '--rm', '--name', container, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', image]).status, 0);
  t.after(() => docker(['kill', container]));
  for (let tries = 0; tries < 60 && docker(['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status !== 0; tries++) await new Promise(done => setTimeout(done, 500));
  // The old role owned the old database; the database was renamed, its tables kept their owner, and the new acts-as role was never given any right.
  sql(`CREATE ROLE old_owner; CREATE ROLE new_owner; CREATE DATABASE renamed_database OWNER old_owner;`);
  sqlIn('renamed_database', `SET ROLE old_owner; CREATE TABLE public.example_things (id int);`);
  // First run, acts as old_owner (reads the table): the login is set.
  const first = run('renamed_database', 'old_owner');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(loginSetting('renamed_database'), 'role=old_owner');

  // Today's case: the acts-as role changes to one with no rights on the renamed database's tables.
  const refused = run('renamed_database', 'new_owner');
  assert.equal(refused.status, 3, `exit code, stderr: ${refused.stderr}`);
  assert.match(refused.stderr, /login role example_login would act as role new_owner in database renamed_database, but new_owner cannot read public\.example_things/);
  assert.match(refused.stderr, /rights were not changed/);
  assert.equal(loginSetting('renamed_database'), 'role=old_owner', 'a refusal leaves the earlier setting untouched');
  assert.equal(sql(`SELECT pg_has_role('example_login', 'new_owner', 'MEMBER')`), 'f', 'a refusal does not make the login a member of the new role');

  // With the rights given, the same run sets it.
  sqlIn('renamed_database', `GRANT USAGE ON SCHEMA public TO new_owner; GRANT SELECT ON ALL TABLES IN SCHEMA public TO new_owner;`);
  const allowed = run('renamed_database', 'new_owner');
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(loginSetting('renamed_database'), 'role=new_owner');

  // The held login is the acts-as role itself (a role cannot be its own member): refused before anything is written, the setting stays.
  const itself = run('renamed_database', 'example_login');
  assert.equal(itself.status, 3, itself.stderr);
  assert.match(itself.stderr, /login role example_login is named as the role it would act as/);
  assert.equal(loginSetting('renamed_database'), 'role=new_owner');

  // The rollback after it re-runs the restored old unit: its acts-as role still has no grants on this database, with the login now
  // the held value. Refused, so the rollback sets nothing (Dec 2 2026, 3:33 PM CST: it set the owner login to act as such a role).
  sql(`CREATE ROLE no_grants_role;`);
  const rerun = run('renamed_database', 'no_grants_role');
  assert.equal(rerun.status, 3, rerun.stderr);
  assert.match(rerun.stderr, /no_grants_role cannot read public\.example_things/);
  assert.equal(loginSetting('renamed_database'), 'role=new_owner');

  // A database made by the run, owned by the acts-as role, has no tables: it is set.
  const fresh = run('fresh_database', 'new_owner');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(loginSetting('fresh_database'), 'role=new_owner');
});
