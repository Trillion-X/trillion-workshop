// The engine's run of the tool never saves page words around their gate: in a database that declares page words
// (public.page_words_places, read-data/page-words-places.sql), a write that changes a declared row, by one statement, by
// statements under then commit (each behind its own savepoint) or by a step without a use, is rolled back with words naming
// tool:keep-page-words. A write to an undeclared table, a database that declares nothing, another transaction's committed row,
// a trial (then rollback) and a statement that needs no transaction (VACUUM) keep their roads. A real PostgreSQL server in a
// temp folder.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { runSql as runSqlWithClock, withSqlWrite } from '../do-work/run-sql.mjs';

const PORT = 56000 + (process.pid % 900);
const ADMIN = `postgres://postgres:made-up-admin-pw@127.0.0.1:${PORT}`;
const SITE = `${ADMIN}/site`;
const PLAIN = `${ADMIN}/plain`;
const PLACES = readFileSync(new URL('../read-data/page-words-places.sql', import.meta.url), 'utf8');
const DOOR = JSON.parse(readFileSync(new URL('../read-data/page-words-door.json', import.meta.url), 'utf8'));
const REFUSED = /site\.pages holds page words: write them with tool:keep-page-words, which judges them against the site's grade rules before it saves them/;
let server;

const raw = async (connection, ...statements) => {
  const client = new pg.Client({ connectionString: connection });
  await client.connect();
  try {
    for (const sql of statements) await client.query(sql);
  } finally {
    await client.end();
  }
};
const read = async sql => {
  const client = new pg.Client({ connectionString: SITE });
  await client.connect();
  try { return (await client.query(sql)).rows; } finally { await client.end(); }
};

// The connection the tool opens, with every statement it sends counted.
const counted = sent => async connection => {
  const client = new pg.Client({ connectionString: connection });
  await client.connect();
  return { query: (...asked) => { sent.push(asked[0].text ?? asked[0]); return client.query(...asked); }, end: () => client.end() };
};
const runSql = options => runSqlWithClock({ usedMs: 0, ...options });

before(async () => {
  server = new EmbeddedPostgres({ databaseDir: tempFolder(join(tmpdir(), 'page-words-door-')), user: 'postgres', password: 'made-up-admin-pw', port: PORT, persistent: false, onLog: () => {}, onError: () => {} });
  await server.initialise();
  await server.start();
  await raw(`${ADMIN}/postgres`, 'CREATE DATABASE site', 'CREATE DATABASE plain');
  await raw(SITE, PLACES, 'CREATE TABLE pages (id text PRIMARY KEY, title text, body text, views integer DEFAULT 0)',
    'CREATE TABLE counters (id text PRIMARY KEY, n integer)',
    "INSERT INTO page_words_places VALUES ('pages', '{title,body}', 'example.test', 'store', 'the pages a test site shows')");
  await raw(PLAIN, 'CREATE TABLE notes (id text PRIMARY KEY, body text)');
});
after(async () => { await server.stop(); });
beforeEach(async () => { await raw(SITE, 'DELETE FROM pages', 'DELETE FROM counters'); });

test('one raw write of a declared row is refused, names the tool, and keeps nothing', async () => {
  for (const sql of [
    "INSERT INTO pages (id, title, body) VALUES ('a', 'A title', 'Included: Storage.')",
    "WITH made AS (INSERT INTO pages (id, title, body) VALUES ('a', 'A title', 'Some words.') RETURNING id) SELECT id FROM made",
    "/* a comment */ MERGE INTO pages USING (SELECT 'a' AS id) AS s ON pages.id = s.id WHEN NOT MATCHED THEN INSERT (id, title, body) VALUES (s.id, 'A', 'B')",
  ]) {
    await assert.rejects(runSql({ connection: SITE, input: { sql } }), error => REFUSED.test(error.message) && error.status === 403, sql);
  }
  assert.deepEqual(await read('SELECT id FROM pages'), []);
});

test('an update of a declared row is refused; the row keeps its words', async () => {
  await raw(SITE, "INSERT INTO pages (id, title, body) VALUES ('a', 'A title', 'Some words.')");
  await assert.rejects(runSql({ connection: SITE, input: { sql: "UPDATE pages SET body = 'Other words.' WHERE id = 'a'" } }), REFUSED);
  assert.deepEqual(await read('SELECT body FROM pages'), [{ body: 'Some words.' }]);
});

test('statements under then commit, each behind a released savepoint, are refused whole; a trial keeps its road', async () => {
  const statements = [{ sql: "INSERT INTO counters VALUES ('n', 1)" }, { sql: "INSERT INTO pages (id, title, body) VALUES ('a', 'A', 'B')" }];
  await assert.rejects(runSql({ connection: SITE, input: { statements, then: 'commit' } }), REFUSED);
  assert.deepEqual(await read('SELECT count(*)::int AS n FROM counters'), [{ n: 0 }], 'the whole transaction is rolled back');
  const trial = await runSql({ connection: SITE, input: { statements, then: 'rollback' } });
  assert.equal(trial.refused, 0);
  assert.deepEqual(await read('SELECT count(*)::int AS n FROM pages'), [{ n: 0 }]);
});

test('a step without a use is refused at the write that changes a declared row', async () => {
  await assert.rejects(withSqlWrite({ connection: SITE }, async query => {
    await query("INSERT INTO counters VALUES ('n', 1)");
    await query("INSERT INTO pages (id, title, body) VALUES ('a', 'A', 'B')");
  }), REFUSED);
  assert.deepEqual(await read('SELECT id FROM counters'), [{ id: 'n' }], 'each statement of such a step stands alone, as before');
  assert.deepEqual(await read('SELECT id FROM pages'), []);
});

test('another transaction\'s committed row is never counted as this one\'s', async () => {
  await raw(SITE, "INSERT INTO pages (id, title, body) VALUES ('old', 'A', 'B')");
  const answer = await runSql({ connection: SITE, input: { statements: [{ sql: "INSERT INTO counters VALUES ('n', 1)" }, { sql: 'SELECT count(*)::int AS n FROM pages' }], then: 'commit' } });
  assert.equal(answer.refused, 0);
  assert.deepEqual(await read('SELECT id FROM counters'), [{ id: 'n' }]);
});

test('an undeclared table, a database that declares nothing, a read and VACUUM keep their roads at the cost measured', async () => {
  const sent = [];
  await runSql({ connection: SITE, input: { sql: "INSERT INTO counters VALUES ('n', 1)" }, connect: counted(sent) });
  assert.deepEqual(sent.filter(text => !/set_config/.test(text)).slice(0, 4), [DOOR.declared, 'BEGIN', "INSERT INTO counters VALUES ('n', 1)", DOOR.wrote_and_declared]);
  assert.deepEqual(await read('SELECT id FROM counters'), [{ id: 'n' }]);
  sent.length = 0;
  await runSql({ connection: PLAIN, input: { sql: "INSERT INTO notes VALUES ('n', 'Included: a b')" }, connect: counted(sent) });
  assert.deepEqual(sent.filter(text => !/set_config/.test(text)), [DOOR.declared, "INSERT INTO notes VALUES ('n', 'Included: a b')"], 'one small query, then the statement as written');
  sent.length = 0;
  await runSql({ connection: SITE, input: { sql: 'SELECT count(*) FROM pages' }, connect: counted(sent) });
  assert.deepEqual(sent.filter(text => !/set_config/.test(text)), ['SELECT count(*) FROM pages'], 'a read costs nothing more');
  await runSql({ connection: SITE, input: { sql: 'VACUUM pages' } });
  await runSql({ connection: PLAIN, input: { statements: [{ sql: "UPDATE notes SET body = 'x'" }], then: 'commit' } });
});
