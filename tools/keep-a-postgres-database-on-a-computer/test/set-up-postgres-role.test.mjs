// tools/keep-a-postgres-database-on-a-computer/test/set-up-postgres-role.test.mjs
//
// scripts/set-up-postgres-role.sh run as it is, on a real Postgres in a Docker container (the Mac's own, no server touched):
// `psql` is a shim that runs the container's psql, and the held connection string is a file under CREDENTIALS_DIRECTORY, as the
// unit gives it. Today's case: a database renamed to a name whose tables the acts-as role has no rights on. The run must refuse in
// plain words and leave the login's `role` setting as it was; with the rights given it sets the login to act as the role.
// Every name is invented. The test is skipped, said so in its name, on a computer without Docker or the postgres:17-alpine image.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
writeFileSync(join(shims, 'psql'), `#!/bin/sh\nexec docker exec -i -e PG_ROLE -e PG_PASSWORD -e PG_DATABASE -e PG_MAKES_ROLES -e PG_MAKES_DATABASES -e PG_ACTS_AS -e PG_ROLE_SETTINGS -e PG_RETIRES -e PG_TAKER -e PG_TAKES_FROM -e PG_MEMBER_OF -e PG_CUTS_OFF -e PG_IN -e PG_LAST ${container} psql -U postgres "$@"\n`);
chmodSync(join(shims, 'psql'), 0o755);

const run = (database, actsAs, retires = '') => {
  writeFileSync(join(creds, 'login'), `postgresql://example_login:example-password@127.0.0.1/${database}`);
  return spawnSync('sh', [script], { encoding: 'utf8', env: { PATH: `${shims}:${process.env.PATH}`, CREDENTIALS_DIRECTORY: creds, SECRET_NAME: 'login', PG_ACTS_AS: actsAs, PG_RETIRES: retires } });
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

// PG_RETIRES (Dec 2 2026): after a pursuit's databases were renamed, each database had two acts-as roles: the
// pre-rename one owned the tables and every login acted as it, the new-name one read nothing. The owner unit retires the old
// role into the one named after the database, in one transaction, and a retirement that cannot finish changes nothing.
const runAs = (login, database, actsAs, retires) => {
  writeFileSync(join(creds, 'login'), `postgresql://${login}:example-password@127.0.0.1/${database}`);
  return spawnSync('sh', [script], { encoding: 'utf8', env: { PATH: `${shims}:${process.env.PATH}`, CREDENTIALS_DIRECTORY: creds, SECRET_NAME: 'login', PG_ACTS_AS: actsAs, PG_RETIRES: retires } });
};
const sqlAt = (database, text) => { const done = docker(['exec', '-i', container, 'psql', '-U', 'postgres', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-d', database], text); assert.equal(done.status, 0, done.stderr); return done.stdout.trim(); };

test('set-up-postgres-role retires an old acts-as role into the role named after the database, or changes nothing', { skip: haveDocker ? false : `needs Docker with ${image}` }, async (t) => {
  for (let tries = 0; tries < 40 && docker(['inspect', container]).status === 0; tries++) await new Promise(done => setTimeout(done, 250));
  assert.equal(docker(['run', '-d', '--rm', '--name', container, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', image]).status, 0);
  t.after(() => docker(['kill', container]));
  for (let tries = 0; tries < 60 && docker(['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status !== 0; tries++) await new Promise(done => setTimeout(done, 500));
  sql(`CREATE ROLE old_owner LOGIN; CREATE ROLE new_owner LOGIN; CREATE ROLE reader_role; CREATE ROLE acting_login LOGIN;
       CREATE DATABASE renamed_database OWNER old_owner; GRANT old_owner TO acting_login WITH INHERIT TRUE, SET TRUE;
       ALTER ROLE acting_login IN DATABASE renamed_database SET role = 'old_owner'; GRANT reader_role TO old_owner;
       ALTER ROLE old_owner IN DATABASE renamed_database SET lock_timeout = '60s';`);
  sqlAt('renamed_database', `SET ROLE old_owner;
    CREATE TABLE public.things (id int, secret text); CREATE VIEW public.recent AS SELECT id FROM public.things; CREATE SEQUENCE public.counter;
    CREATE SCHEMA kept; CREATE TABLE kept.rows (id int); CREATE FUNCTION public.answer() RETURNS int LANGUAGE sql AS 'SELECT 42';
    GRANT SELECT ON public.things TO reader_role; GRANT SELECT (id) ON public.things TO acting_login;
    ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO reader_role; ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
    ALTER TABLE public.things ENABLE ROW LEVEL SECURITY; CREATE POLICY seen ON public.things TO old_owner, reader_role USING (true);
    RESET ROLE; CREATE TABLE public.kept_by_the_server (id int); GRANT SELECT, INSERT ON public.kept_by_the_server TO old_owner;
    ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO old_owner;`);

  // A role that is the one taking its place is refused before anything is written.
  const itself = runAs('new_owner', 'renamed_database', '', 'new_owner');
  assert.equal(itself.status, 3, itself.stderr);
  assert.match(itself.stderr, /PG_RETIRES names new_owner, which is the role that takes its place/);

  // The old role also owns a table in a stale copy (another database): that copy is carried too. While that copy takes no
  // connections, the run is refused before anything moves.
  sql(`CREATE DATABASE stale_copy OWNER old_owner;`);
  sqlAt('stale_copy', `SET ROLE old_owner; CREATE TABLE public.held_there (id int);`);
  sql(`ALTER DATABASE stale_copy ALLOW_CONNECTIONS false;`);
  const blocked = runAs('new_owner', 'renamed_database', '', 'old_owner');
  assert.equal(blocked.status, 3, blocked.stderr);
  assert.match(blocked.stderr, /role old_owner has objects or rights in database stale_copy, which takes no connections/);
  assert.equal(sqlAt('renamed_database', `SELECT tableowner FROM pg_tables WHERE tablename = 'things'`), 'old_owner', 'nothing moved');
  assert.equal(sql(`SELECT count(*) FROM pg_roles WHERE rolname = 'old_owner'`), '1');
  sql(`ALTER DATABASE stale_copy ALLOW_CONNECTIONS true;`);

  const retired = runAs('new_owner', 'renamed_database', '', 'old_owner,role_already_gone');
  assert.equal(retired.status, 0, retired.stderr);
  assert.equal(sql(`SELECT count(*) FROM pg_roles WHERE rolname = 'old_owner'`), '0', 'the old role is gone');
  assert.equal(sql(`SELECT string_agg(pg_get_userbyid(datdba), ',' ORDER BY datname) FROM pg_database WHERE datname IN ('renamed_database', 'stale_copy')`), 'new_owner,new_owner');
  assert.equal(sqlAt('stale_copy', `SELECT tableowner FROM pg_tables WHERE tablename = 'held_there'`), 'new_owner', 'the stale copy is carried too');
  assert.equal(sqlAt('renamed_database', `SELECT string_agg(DISTINCT pg_get_userbyid(relowner), ',') FROM pg_class WHERE relname IN ('things', 'recent', 'counter', 'rows')`), 'new_owner');
  assert.equal(sqlAt('renamed_database', `SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'kept'`), 'new_owner');
  assert.equal(sqlAt('renamed_database', `SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE proname = 'answer'`), 'new_owner');
  assert.equal(sqlAt('renamed_database', `SELECT has_table_privilege('new_owner', 'public.kept_by_the_server', 'SELECT') AND has_table_privilege('new_owner', 'public.kept_by_the_server', 'INSERT')`), 't', 'a grant on another owner\'s table is carried');
  assert.equal(sqlAt('renamed_database', `SELECT has_table_privilege('reader_role', 'public.things', 'SELECT') AND has_column_privilege('acting_login', 'public.things', 'id', 'SELECT')`), 't', 'grants the old role gave stay');
  assert.equal(sqlAt('renamed_database', `SELECT array_to_string(ARRAY(SELECT pg_get_userbyid(x) FROM unnest(polroles) x ORDER BY 1), ',') FROM pg_policy WHERE polname = 'seen'`), 'new_owner,reader_role');
  assert.equal(sqlAt('renamed_database', `SELECT count(*) FROM pg_default_acl d, aclexplode(d.defaclacl) a WHERE d.defaclrole = 'new_owner'::regrole AND d.defaclobjtype = 'r' AND a.grantee = 'reader_role'::regrole`), '1', 'its default grants are carried');
  assert.equal(sqlAt('renamed_database', `SELECT count(*) FROM pg_default_acl d, aclexplode(d.defaclacl) a WHERE d.defaclrole = 'new_owner'::regrole AND d.defaclobjtype = 'f' AND a.grantee = 0`), '0', 'its default revoke is carried');
  assert.equal(sqlAt('renamed_database', `SELECT count(*) FROM pg_default_acl d, aclexplode(d.defaclacl) a WHERE d.defaclrole = 'postgres'::regrole AND a.grantee = 'new_owner'::regrole`), '1', 'a default that granted to it grants to the new role');
  assert.equal(loginSettingOf('acting_login', 'renamed_database'), 'role=new_owner', 'the login now acts as the new role');
  assert.equal(sql(`SELECT pg_has_role('acting_login', 'new_owner', 'MEMBER') AND pg_has_role('new_owner', 'reader_role', 'MEMBER')`), 't');
  assert.equal(sql(`SELECT s FROM pg_db_role_setting d, unnest(d.setconfig) s WHERE d.setrole = 'new_owner'::regrole AND s LIKE 'lock_timeout=%'`), 'lock_timeout=60s');

  // The same run again changes nothing.
  const again = runAs('new_owner', 'renamed_database', '', 'old_owner,role_already_gone');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(loginSettingOf('acting_login', 'renamed_database'), 'role=new_owner');
});

function loginSettingOf(login, database) {
  return sql(`SELECT COALESCE((SELECT s FROM pg_db_role_setting d, unnest(d.setconfig) s WHERE d.setdatabase = (SELECT oid FROM pg_database WHERE datname = '${database}') AND d.setrole = (SELECT oid FROM pg_roles WHERE rolname = '${login}') AND s LIKE 'role=%'), '')`);
}

// PG_TAKES_FROM (Dec 4 2026): after a merge, a pursuit's databases were owned by another company's role. The pursuit's own role
// takes the database and everything in it, in that database only: the old owner keeps its other database and all it owns there.
const runWith = (login, database, env) => {
  writeFileSync(join(creds, 'login'), `postgresql://${login}:example-password@127.0.0.1/${database}`);
  return spawnSync('sh', [script], { encoding: 'utf8', env: { PATH: `${shims}:${process.env.PATH}`, CREDENTIALS_DIRECTORY: creds, SECRET_NAME: 'login', ...env } });
};
const ownersIn = (database) => sqlAt(database, `SELECT string_agg(DISTINCT pg_get_userbyid(owner), ',' ORDER BY pg_get_userbyid(owner)) FROM (
    SELECT relowner AS owner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'kept')
    UNION ALL SELECT nspowner FROM pg_namespace WHERE nspname = 'kept'
    UNION ALL SELECT proowner FROM pg_proc WHERE proname = 'answer'
    UNION ALL SELECT typowner FROM pg_type WHERE typname = 'mood') AS o`);

test('set-up-postgres-role gives one database and what is in it to its own role, and leaves the old owner its other database', { skip: haveDocker ? false : `needs Docker with ${image}` }, async (t) => {
  for (let tries = 0; tries < 40 && docker(['inspect', container]).status === 0; tries++) await new Promise(done => setTimeout(done, 250));
  assert.equal(docker(['run', '-d', '--rm', '--name', container, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', image]).status, 0);
  t.after(() => docker(['kill', container]));
  for (let tries = 0; tries < 60 && docker(['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status !== 0; tries++) await new Promise(done => setTimeout(done, 500));
  sql(`CREATE ROLE other_company LOGIN; CREATE ROLE pursuit_owner LOGIN; CREATE ROLE reader_role;
       CREATE DATABASE pursuit_rows OWNER other_company; CREATE DATABASE other_company_rows OWNER other_company;
       GRANT pursuit_owner TO other_company WITH INHERIT TRUE, SET TRUE;`);
  for (const database of ['pursuit_rows', 'other_company_rows']) {
    sqlAt(database, `SET ROLE other_company;
      CREATE TABLE public.things (id serial PRIMARY KEY, words text); CREATE VIEW public.recent AS SELECT id FROM public.things;
      CREATE SEQUENCE public.counter; CREATE SCHEMA kept; CREATE TABLE kept.rows (id int); CREATE TYPE public.mood AS ENUM ('fine');
      CREATE FUNCTION public.answer() RETURNS int LANGUAGE sql AS 'SELECT 42'; GRANT SELECT ON public.things TO reader_role;
      ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO reader_role;`);
  }
  const before = sqlAt('other_company_rows', `SELECT md5(string_agg(format('%s %s %s', relname, pg_get_userbyid(relowner), relacl), ',' ORDER BY relname)) FROM pg_class WHERE relnamespace IN ('public'::regnamespace, 'kept'::regnamespace)`);
  const shared = () => sql(`SELECT string_agg(format('%s:%s', datname, pg_get_userbyid(datdba)), ',' ORDER BY datname) FROM pg_database WHERE datname LIKE '%_rows'`);

  // The taker itself, the login itself or a superuser as the old owner is refused before anything moves.
  for (const [old, why] of [['pursuit_owner', 'is the role that takes database pursuit_rows'], ['postgres', 'is a superuser']]) {
    const refused = runWith('pursuit_owner', 'pursuit_rows', { PG_TAKES_FROM: old });
    assert.equal(refused.status, 3, refused.stderr);
    assert.match(refused.stderr, new RegExp(`PG_TAKES_FROM names ${old}, which ${why}`));
  }
  assert.equal(shared(), 'other_company_rows:other_company,pursuit_rows:other_company', 'a refusal moves nothing');

  const taken = runWith('pursuit_owner', 'pursuit_rows', { PG_TAKES_FROM: 'other_company' });
  assert.equal(taken.status, 0, taken.stderr);
  assert.equal(shared(), 'other_company_rows:other_company,pursuit_rows:pursuit_owner', 'only the named database changes owner');
  assert.equal(ownersIn('pursuit_rows'), 'pursuit_owner', 'every table, view, sequence, schema, type and function in it is the taker\'s');
  assert.equal(ownersIn('other_company_rows'), 'other_company', 'the other database keeps every object the old owner had');
  assert.equal(sqlAt('other_company_rows', `SELECT md5(string_agg(format('%s %s %s', relname, pg_get_userbyid(relowner), relacl), ',' ORDER BY relname)) FROM pg_class WHERE relnamespace IN ('public'::regnamespace, 'kept'::regnamespace)`), before, 'the other database is untouched, rights included');
  assert.equal(sqlAt('pursuit_rows', `SELECT has_table_privilege('reader_role', 'public.things', 'SELECT')`), 't', 'a right given on a moved object is kept');
  assert.match(sqlAt('pursuit_rows', `SELECT string_agg(pg_get_userbyid(defaclrole), ',') FROM pg_default_acl`), /pursuit_owner/, 'the old owner\'s default privileges are carried to the taker');
  assert.equal(sql(`SELECT rolcanlogin FROM pg_roles WHERE rolname = 'other_company'`), 't', 'the old owner keeps its login');
  sqlAt('pursuit_rows', `SET ROLE pursuit_owner; CREATE TABLE public.made_after (id int);`);
  assert.equal(sqlAt('pursuit_rows', `SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = 'made_after'`), 'pursuit_owner');

  // A second run changes nothing; an old owner that is gone only keeps the database with the taker.
  const again = runWith('pursuit_owner', 'pursuit_rows', { PG_TAKES_FROM: 'other_company' });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(shared(), 'other_company_rows:other_company,pursuit_rows:pursuit_owner');
  const gone = runWith('pursuit_owner', 'pursuit_rows', { PG_TAKES_FROM: 'no_such_role' });
  assert.equal(gone.status, 0, gone.stderr);
  assert.equal(shared(), 'other_company_rows:other_company,pursuit_rows:pursuit_owner');
});

test('set-up-postgres-role makes the login a member of each PG_MEMBER_OF role, and refuses itself or a role that does not exist', { skip: haveDocker ? false : `needs Docker with ${image}` }, async (t) => {
  for (let tries = 0; tries < 40 && docker(['inspect', container]).status === 0; tries++) await new Promise(done => setTimeout(done, 250));
  assert.equal(docker(['run', '-d', '--rm', '--name', container, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', image]).status, 0);
  t.after(() => docker(['kill', container]));
  for (let tries = 0; tries < 60 && docker(['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status !== 0; tries++) await new Promise(done => setTimeout(done, 500));
  sql(`CREATE ROLE bridge_login LOGIN; CREATE ROLE new_home; CREATE DATABASE bridge_rows OWNER bridge_login;`);
  const membership = () => sql(`SELECT coalesce(string_agg(format('%s inherit=%s set=%s', pg_get_userbyid(roleid), inherit_option, set_option), ','), '') FROM pg_auth_members WHERE member = 'bridge_login'::regrole`);
  for (const [roles, why] of [['bridge_login', 'is this login itself'], ['new_home,missing_role', 'does not exist']]) {
    const refused = runWith('bridge_login', 'bridge_rows', { PG_MEMBER_OF: roles });
    assert.equal(refused.status, 3, refused.stderr);
    assert.match(refused.stderr, new RegExp(`PG_MEMBER_OF names [a-z_]+, which ${why}`));
    assert.equal(membership(), '', 'a refusal grants nothing');
  }
  const granted = runWith('bridge_login', 'bridge_rows', { PG_MEMBER_OF: 'new_home' });
  assert.equal(granted.status, 0, granted.stderr);
  assert.equal(membership(), 'new_home inherit=t set=t');
  assert.equal(sql(`SELECT coalesce(string_agg(s, ','), '') FROM pg_db_role_setting d, unnest(d.setconfig) s WHERE d.setrole = 'bridge_login'::regrole`), '', 'no role setting is made');
  const again = runWith('bridge_login', 'bridge_rows', { PG_MEMBER_OF: 'new_home' });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(membership(), 'new_home inherit=t set=t');
});

// PG_CUTS_OFF (Dec 4 2026): once a merged company's callers have moved to its own roles, the other company's roles must lose every
// road into its database: membership in the owner, rights on the database and on what is in it, and the settings of logins that
// acted as them there. A role that still reaches the database another way is refused, and a lock held too long fails a take.
test('set-up-postgres-role cuts roles off from the database, removes the settings of logins that lost it, and refuses a cut that leaves a road', { skip: haveDocker ? false : `needs Docker with ${image}` }, async (t) => {
  for (let tries = 0; tries < 40 && docker(['inspect', container]).status === 0; tries++) await new Promise(done => setTimeout(done, 250));
  assert.equal(docker(['run', '-d', '--rm', '--name', container, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', image]).status, 0);
  t.after(() => docker(['kill', container]));
  for (let tries = 0; tries < 60 && docker(['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status !== 0; tries++) await new Promise(done => setTimeout(done, 500));
  sql(`CREATE ROLE pursuit_owner LOGIN; CREATE ROLE other_company LOGIN; CREATE ROLE other_login LOGIN; CREATE ROLE direct_member LOGIN;
       CREATE ROLE own_login LOGIN; CREATE ROLE middle; CREATE ROLE sneaky LOGIN; CREATE ROLE holds_a_table LOGIN;
       CREATE DATABASE pursuit_rows OWNER pursuit_owner; CREATE DATABASE other_company_rows OWNER other_company;
       REVOKE ALL ON DATABASE pursuit_rows FROM PUBLIC; REVOKE ALL ON DATABASE other_company_rows FROM PUBLIC;
       GRANT pursuit_owner TO other_company WITH INHERIT TRUE, SET TRUE; GRANT pursuit_owner TO direct_member WITH INHERIT TRUE, SET TRUE;
       GRANT pursuit_owner TO own_login WITH INHERIT TRUE, SET TRUE; GRANT other_company TO other_login WITH INHERIT TRUE, SET TRUE;
       GRANT pursuit_owner TO middle; GRANT middle TO sneaky; GRANT CONNECT ON DATABASE pursuit_rows TO other_company;
       ALTER ROLE other_login IN DATABASE pursuit_rows SET role = 'other_company'; ALTER ROLE other_login IN DATABASE other_company_rows SET role = 'other_company';
       ALTER ROLE own_login IN DATABASE pursuit_rows SET role = 'pursuit_owner'; ALTER DATABASE pursuit_rows SET jit = off;`);
  sqlAt('pursuit_rows', `SET ROLE pursuit_owner; CREATE TABLE public.things (id int, words text); CREATE SCHEMA kept; CREATE SEQUENCE public.counter;
    CREATE FUNCTION public.answer() RETURNS int LANGUAGE sql AS 'SELECT 42'; RESET ROLE;
    GRANT SELECT, UPDATE ON public.things TO other_company; GRANT SELECT (words) ON public.things TO direct_member; GRANT USAGE ON SCHEMA kept TO other_company;
    GRANT USAGE ON SEQUENCE public.counter TO other_company; GRANT EXECUTE ON FUNCTION public.answer() TO direct_member;
    CREATE TABLE public.not_theirs (id int); ALTER TABLE public.not_theirs OWNER TO holds_a_table; GRANT pursuit_owner TO holds_a_table;`);
  const state = () => [
    sql(`SELECT coalesce(string_agg(m, ',' ORDER BY m), '') FROM (SELECT format('%s>%s', pg_get_userbyid(member), pg_get_userbyid(roleid)) AS m FROM pg_auth_members WHERE pg_get_userbyid(member) NOT LIKE 'pg\\_%') AS x`),
    sql(`SELECT coalesce(string_agg(r, ',' ORDER BY r), '') FROM (SELECT format('%s@%s:%s', coalesce(pg_get_userbyid(nullif(setrole, 0)), 'ALL'), (SELECT datname FROM pg_database WHERE oid = setdatabase), array_to_string(setconfig, ';')) AS r FROM pg_db_role_setting) AS x`),
    sql(`SELECT string_agg(format('%s:%s', datname, datacl), ',' ORDER BY datname) FROM pg_database WHERE datname LIKE '%_rows'`),
    sqlAt('pursuit_rows', `SELECT concat_ws('|', (SELECT string_agg(format('%s:%s', relname, relacl), ',' ORDER BY relname) FROM pg_class WHERE relnamespace = 'public'::regnamespace),
      (SELECT string_agg(attacl::text, ',') FROM pg_attribute WHERE attrelid = 'public.things'::regclass AND attacl IS NOT NULL), (SELECT nspacl::text FROM pg_namespace WHERE nspname = 'kept'), (SELECT proacl::text FROM pg_proc WHERE proname = 'answer'))`),
  ].join('\n');
  const connects = (role, database) => sql(`SELECT has_database_privilege('${role}', '${database}', 'CONNECT')`);
  const before = state();

  for (const [cut, why] of [['pursuit_owner', 'is the role that owns database pursuit_rows'], ['postgres', 'is a superuser'], ['holds_a_table', 'which owns something in database pursuit_rows'], ['sneaky', 'can still connect to database pursuit_rows by another road']]) {
    const refused = runWith('pursuit_owner', 'pursuit_rows', { PG_CUTS_OFF: `other_company,${cut}` });
    assert.equal(refused.status, 3, refused.stderr);
    assert.match(refused.stderr, new RegExp(why));
    assert.equal(state(), before, `a refusal for ${cut} changes nothing`);
  }
  const itself = runWith('other_login', 'pursuit_rows', { PG_ACTS_AS: 'pursuit_owner', PG_CUTS_OFF: 'other_login' });
  assert.equal(itself.status, 3, itself.stderr);
  assert.match(itself.stderr, /PG_CUTS_OFF names other_login, which is this login itself/);

  // A long query holding a lock on a table PG_TAKES_FROM must move makes the run fail within its lock wait, changing nothing.
  const holder = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-X', '-q', '-d', 'pursuit_rows'], { stdio: ['pipe', 'ignore', 'ignore'] });
  holder.stdin.write(`BEGIN; LOCK TABLE public.not_theirs IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(30);\n`);
  for (let tries = 0; tries < 40 && sql(`SELECT count(*) FROM pg_locks WHERE mode = 'AccessExclusiveLock' AND relation IS NOT NULL AND granted AND pid <> pg_backend_pid()`) === '0'; tries++) await new Promise(done => setTimeout(done, 250));
  const started = Date.now();
  const waited = runWith('pursuit_owner', 'pursuit_rows', { PG_TAKES_FROM: 'holds_a_table' });
  assert.notEqual(waited.status, 0, 'a lock held longer than the wait fails the run');
  assert.match(waited.stderr, /lock timeout/);
  assert.ok(Date.now() - started < 20000, 'the run gives up within its lock wait');
  holder.kill(); sql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'pursuit_rows' AND pid <> pg_backend_pid()`);
  assert.equal(state(), before, 'a lock wait that ends changes nothing');
  assert.equal(sqlAt('pursuit_rows', `SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = 'not_theirs'`), 'holds_a_table', 'the table stays with its owner');

  const cut = runWith('pursuit_owner', 'pursuit_rows', { PG_CUTS_OFF: 'other_company,direct_member,no_such_role' });
  assert.equal(cut.status, 0, cut.stderr);
  for (const role of ['other_company', 'direct_member', 'other_login']) assert.equal(connects(role, 'pursuit_rows'), 'f', `${role} can no longer connect`);
  assert.equal(connects('own_login', 'pursuit_rows'), 't', 'a login of the database\'s own owner still connects');
  assert.equal(connects('other_login', 'other_company_rows'), 't', 'the other company keeps its own database');
  const [members, settings, databases, inside] = state().split('\n');
  assert.equal(members, 'holds_a_table>pursuit_owner,middle>pursuit_owner,other_login>other_company,own_login>pursuit_owner,sneaky>middle');
  assert.equal(settings, 'ALL@pursuit_rows:jit=off,other_login@other_company_rows:role=other_company,own_login@pursuit_rows:role=pursuit_owner', 'only the setting of the login that lost the database is removed');
  assert.equal(databases, 'other_company_rows:{other_company=CTc/other_company},pursuit_rows:{pursuit_owner=CTc/pursuit_owner}', 'only the owner keeps a right on the database; the other company keeps its own');
  assert.doesNotMatch(inside, /other_company=|direct_member=/, 'no right inside the database is left to a cut role');
  const again = runWith('pursuit_owner', 'pursuit_rows', { PG_CUTS_OFF: 'other_company,direct_member' });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(state(), [members, settings, databases, inside].join('\n'), 'a second run changes nothing');
});
