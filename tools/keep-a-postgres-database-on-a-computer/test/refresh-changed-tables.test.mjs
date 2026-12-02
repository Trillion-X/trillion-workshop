// tools/keep-a-postgres-database-on-a-computer/test/refresh-changed-tables.test.mjs
//
// scripts/refresh-changed-tables.sh writes each named table of a copy from the old database's rows with
// read-data/upsert-a-table-from-staging.sql, and never removes a row of the copy (Dec 1 2026). Proved here on an in-memory
// PostgreSQL (PGlite) with made-up rows: the file runs as the script runs it, in one transaction with
// session_replication_role=replica, after a staging table and the old sequences table are filled. A row only the copy has
// survives, a changed row takes the old database's values, an unchanged row is not rewritten, a new row is added, a sequence
// goes forward and never back, and a table with no primary key is refused by name with nothing written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const UPSERT = readFileSync(new URL('../read-data/upsert-a-table-from-staging.sql', import.meta.url), 'utf8');

// psql fills :'name' with the variable as a quoted literal; the test fills it the same way.
const filled = vars => UPSERT.replace(/:'(\w+)'/g, (_, name) => {
  assert.ok(name in vars, `the file reads the psql variable ${name}`);
  return `'${vars[name].replaceAll("'", "''")}'`;
});

const SCHEMA = `
create table people (id text primary key, name text not null, facts json, loud text generated always as (upper(name)) stored);
create table notes (id bigserial primary key, person text references people(id), said text);
create table counted (id int generated always as identity primary key, said text);
create table tags (person text, tag text, primary key (person, tag));
create table loose (id int, said text);`;

const open = async rows => {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(rows);
  return db;
};

/** Runs the file for `table` as the script does: staging filled with `staged` (an INSERT's column list and VALUES). */
async function refresh(db, table, staged, oldSequences = []) {
  await db.exec('BEGIN');
  try {
    await db.exec(`SET LOCAL session_replication_role = replica;
      CREATE TEMP TABLE refresh_old_sequences (name text PRIMARY KEY, value bigint) ON COMMIT DROP;
      CREATE TEMP TABLE refresh_staging_1 (LIKE ${table} INCLUDING DEFAULTS) ON COMMIT DROP;
      INSERT INTO refresh_staging_1 ${staged};`);
    for (const [name, value] of oldSequences) await db.query('INSERT INTO refresh_old_sequences VALUES ($1, $2)', [name, value]);
    await db.exec(filled({ target: table, staging: 'refresh_staging_1', old_sequences: 'refresh_old_sequences' }));
    await db.exec('COMMIT');
  } catch (error) {
    await db.exec('ROLLBACK');
    throw error;
  }
}

const rows = async (db, sql) => (await db.query(sql)).rows;

test('a row only the copy has survives, a changed row takes the old values, a new row is added, an equal row is not rewritten', async () => {
  const copy = await open(`insert into people (id, name, facts) values ('a','Ann',null),('b','Bo','{"x":1,"y":2}'),('z','Zed',null);`);
  const [{ xmin: before }] = await rows(copy, `select xmin::text from people where id = 'b'`);
  await refresh(copy, 'public.people',
    `(id, name, facts, loud) values ('a','Anne',null,'ANNE'),('b','Bo','{"x":1,"y":2}','BO'),('c','Cy',null,'CY')`);
  assert.deepEqual(await rows(copy, 'select id, name, loud from people order by id'), [
    { id: 'a', name: 'Anne', loud: 'ANNE' }, { id: 'b', name: 'Bo', loud: 'BO' },
    { id: 'c', name: 'Cy', loud: 'CY' }, { id: 'z', name: 'Zed', loud: 'ZED' }]);
  const [{ xmin: after }] = await rows(copy, `select xmin::text from people where id = 'b'`);
  assert.equal(after, before, 'a row equal to the old one, json included, is left as it was');
});

test('a sequence the table owns goes forward to the old value and never back', async () => {
  const copy = await open(`insert into people (id, name) values ('a','Ann');
    insert into notes (person, said) values ('a','one'),('a','two'),('a','three');
    insert into counted (said) values ('1'),('2'),('3'),('4'),('5');`);
  await refresh(copy, 'public.notes', `(id, person, said) values (1,'a','one'),(2,'a','second'),(7,'a','seven')`,
    [['public.notes_id_seq', 9]]);
  assert.deepEqual(await rows(copy, 'select id::int, said from notes order by id'),
    [{ id: 1, said: 'one' }, { id: 2, said: 'second' }, { id: 3, said: 'three' }, { id: 7, said: 'seven' }]);
  assert.deepEqual(await rows(copy, `select nextval('notes_id_seq')::int as next`), [{ next: 10 }]);
  // An identity column: the old value 2 is behind the copy's 5, so the copy's sequence stays.
  await refresh(copy, 'public.counted', `(id, said) values (1,'one'),(8,'eight')`, [['public.counted_id_seq', 2]]);
  assert.deepEqual(await rows(copy, 'select id, said from counted order by id'), [
    { id: 1, said: 'one' }, { id: 2, said: '2' }, { id: 3, said: '3' }, { id: 4, said: '4' }, { id: 5, said: '5' }, { id: 8, said: 'eight' }]);
  assert.deepEqual(await rows(copy, `select last_value::int from pg_sequences where sequencename = 'counted_id_seq'`), [{ last_value: 5 }]);
});

test('a table whose columns are all its key adds the new keys and keeps the others', async () => {
  const copy = await open(`insert into tags values ('a','x'),('a','only-in-copy');`);
  await refresh(copy, 'public.tags', `values ('a','x'),('a','y')`);
  assert.deepEqual(await rows(copy, 'select tag from tags order by tag'), [{ tag: 'only-in-copy' }, { tag: 'x' }, { tag: 'y' }]);
});

test('a table with no primary key is refused by name and nothing is written', async () => {
  const copy = await open(`insert into loose values (1,'x');`);
  await assert.rejects(refresh(copy, 'public.loose', `values (2,'y')`), /loose has no primary key: refused, no row written/);
  assert.deepEqual(await rows(copy, 'select id, said from loose'), [{ id: 1, said: 'x' }]);
});
