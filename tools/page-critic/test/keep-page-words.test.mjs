// tools/page-critic/do-work/keep-page-words.mjs (tool:keep-page-words): words that keep the owner's grade rules are written to the
// site's own database with one upsert; words that break one are refused and nothing is written; a database the site's row names
// that the run was not handed is refused by name. The run is the real process: the two connections arrive on descriptors 3 and 4,
// the request on standard input, against a real PostgreSQL server in a temp folder.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { heldAsk } from '../do-work/keep-page-words.mjs';

const fromTheSqlTool = createRequire(new URL('../../run-sql-in-my-database/package.json', import.meta.url));
const EmbeddedPostgres = fromTheSqlTool('embedded-postgres').default ?? fromTheSqlTool('embedded-postgres');
const pg = fromTheSqlTool('pg');

const ENTRY = fileURLToPath(new URL('../do-work/keep-page-words.mjs', import.meta.url));
const { rows } = JSON.parse(readFileSync(new URL('./grade-rules-read-2026-12-03.json', import.meta.url), 'utf8'));
const row = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records.map(record => record.payload).find(payload => payload.id === 'tool:keep-page-words');

const PORT = 55000 + (process.pid % 900);
const PASSWORD = 'made-up-owner-pw-canary';
const connectionTo = database => `postgres://p_owner:${PASSWORD}@127.0.0.1:${PORT}/${database}`;
const STORE = 'shop_for_who_runs_it';
const SITE = 'shop_for_who_uses_it';
const OTHER = 'other_for_who_uses_it';
let server;

const query = async (database, text, values = []) => {
  const client = new pg.Client({ connectionString: connectionTo(database) });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
};
const blocks = () => query(SITE, 'SELECT block_order, heading, body FROM page_blocks ORDER BY block_order');

before(async () => {
  server = new EmbeddedPostgres({ databaseDir: tempFolder(join(tmpdir(), 'keep-page-words-')), user: 'p_owner', password: PASSWORD, port: PORT, postgresFlags: ['-c', 'unix_socket_directories='], persistent: false, onLog: () => {}, onError: () => {} });
  await server.initialise();
  await server.start();
  for (const database of [STORE, SITE, OTHER]) await server.createDatabase(database);
  await query(STORE, 'CREATE TABLE site_page_sets (site text PRIMARY KEY, site_database text NOT NULL, grade_rules_databases text[] NOT NULL)');
  await query(STORE, 'CREATE TABLE things (id text PRIMARY KEY, kind text NOT NULL, facts jsonb NOT NULL)');
  for (const { id, facts } of rows) await query(STORE, 'INSERT INTO things (id, kind, facts) VALUES ($1, $2, $3)', [id, 'grade_rule', JSON.stringify(facts)]);
  await query(STORE, 'INSERT INTO site_page_sets VALUES ($1, $2, $3)', ['bakery.example', SITE, [STORE]]);
  await query(STORE, 'INSERT INTO site_page_sets VALUES ($1, $2, $3)', ['elsewhere.example', OTHER, [STORE]]);
  await query(STORE, 'INSERT INTO site_page_sets VALUES ($1, $2, $3)', ['borrowed.example', SITE, [STORE, OTHER]]);
  await query(SITE, 'CREATE TABLE page_blocks (block_order int PRIMARY KEY, heading text, body text, offer text, price text)');
});

after(async () => { await server.stop(); });

// The tool's process as the engine runs it: the request on standard input, the site database's connection on descriptor 3 and the
// rules store's on descriptor 4 (the row's invoke.key), each from a file a descriptor is opened on.
const run = (input, { hold = { 3: connectionTo(SITE), 4: connectionTo(STORE) } } = {}) => new Promise(resolve => {
  const folder = tempFolder(join(tmpdir(), 'keep-page-words-fds-'));
  const fds = {};
  for (const [descriptor, value] of Object.entries(hold)) {
    const file = join(folder, `fd${descriptor}`);
    writeFileSync(file, value);
    fds[descriptor] = openSync(file, 'r');
  }
  const child = spawn(process.execPath, [ENTRY], { stdio: ['pipe', 'pipe', 'pipe', fds[3] ?? 'ignore', fds[4] ?? 'ignore'], env: {} });
  let out = ''; let err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  child.stdin.end(JSON.stringify(input));
  child.on('close', code => { Object.values(fds).forEach(closeSync); resolve({ code, out, err }); });
});
const request = (values, key = { block_order: 1 }, site = 'bakery.example') => ({ store: STORE, database: SITE, site, table: 'page_blocks', key, values });

test('the row hands the site database on descriptor 3 and the rules store on descriptor 4, and reaches the network only through the run\'s proxy', () => {
  assert.deepEqual(row.invoke.key, [
    { secret_name_from_input: 'database', held_suffix: '-connection', fd: 3, only_when: { input: 'database', present: true } },
    { secret_name_from_input: 'store', held_suffix: '-connection', fd: 4, only_when: { input: 'store', present: true } },
  ]);
  assert.deepEqual(row.invoke.may_reach, []);
  assert.deepEqual(row.invoke.run, ['node', '/opt/page-critic/do-work/keep-page-words.mjs']);
  assert.deepEqual(row.input_schema.required, ['store', 'database', 'site', 'table', 'key']);
  assert.deepEqual(row.input_schema.oneOf, [{ required: ['values'] }, { required: ['patch'] }]);
  const packed = Object.fromEntries(row.invoke.files.package_files.filter(item => item.package).map(item => [item.package, item]));
  assert.ok(packed['page-critic'].paths.includes('do-work') && packed['page-critic'].paths.includes('read-data'));
  assert.ok(packed['run-sql-in-my-database'].paths.includes('do-work') && packed['run-sql-in-my-database'].paths.includes('read-data'));
  assert.ok(Object.keys(row.invoke.packages).includes('pg'));
});

test('kept words are written with one upsert into the site\'s database, and written again they replace the row', async () => {
  const kept = await run(request({ heading: 'Fresh bread every morning', body: 'We bake before sunrise, so the loaf in your hands is still warm.' }));
  assert.equal(kept.code, 0, kept.err);
  const answer = JSON.parse(kept.out);
  assert.equal(answer.kept, true);
  assert.deepEqual(answer.wrote, { block_order: 1 });
  assert.deepEqual(await blocks(), [{ block_order: 1, heading: 'Fresh bread every morning', body: 'We bake before sunrise, so the loaf in your hands is still warm.' }]);
  const again = JSON.parse((await run(request({ heading: 'Warm bread every morning', body: 'We bake before sunrise.' }))).out);
  assert.equal(again.kept, true);
  assert.deepEqual((await blocks()).map(block => block.heading), ['Warm bread every morning']);
});

test('words that break a rule are refused with the rule\'s words, and nothing is written', async () => {
  const before = await blocks();
  for (const body of ['Included: storage for your files.', 'The oven runs all night — then it rests.']) {
    const refused = await run(request({ heading: 'Fresh bread', body }, { block_order: 2 }));
    assert.equal(refused.code, 0, refused.err);
    const answer = JSON.parse(refused.out);
    assert.equal(answer.kept, false, body);
    assert.equal(answer.wrote, null);
    assert.ok(answer.says.length >= 1 && answer.says[0].includes(body), answer.says.join('\n'));
  }
  assert.deepEqual(await blocks(), before);
});

test('a site database or a rules database the run was not handed is refused by name, and nothing is written', async () => {
  const before = await blocks();
  const wrongSite = await run(request({ heading: 'Fresh bread', body: 'We bake before sunrise.' }, { block_order: 3 }, 'elsewhere.example'));
  assert.equal(wrongSite.code, 1);
  assert.match(wrongSite.err, new RegExp(`"${OTHER}" is not held by tool:keep-page-words`));
  const borrowedRules = await run(request({ heading: 'Fresh bread', body: 'We bake before sunrise.' }, { block_order: 3 }, 'borrowed.example'));
  assert.equal(borrowedRules.code, 1);
  assert.match(borrowedRules.err, new RegExp(`"${OTHER}" is not held by tool:keep-page-words`));
  assert.deepEqual(await blocks(), before);
  assert.ok(![wrongSite, borrowedRules].some(result => result.err.includes(PASSWORD) || result.out.includes(PASSWORD)), 'no held value is in a word the run says');
});

test('a site with no row keeps no words, and a request that names no store or database is refused before any descriptor is read', async () => {
  const none = await run(request({ heading: 'Fresh bread' }, { block_order: 4 }, 'nowhere.example'));
  assert.equal(none.code, 1);
  assert.match(none.err, /nowhere\.example has no site_page_sets row/);
  for (const field of ['store', 'database']) {
    const { [field]: _left, ...without } = request({ heading: 'Fresh bread' });
    const refused = await run(without, { hold: {} });
    assert.equal(refused.code, 1);
    assert.match(refused.err, new RegExp(`${field} is required`));
  }
  const unmounted = await run(request({ heading: 'Fresh bread' }), { hold: { 3: connectionTo(SITE) } });
  assert.equal(unmounted.code, 1);
});

test('heldAsk opens each held database once and refuses any other by name', async () => {
  const opened = [];
  const ask = heldAsk({ site_db: 'connection-one', store_db: 'connection-two' }, async connection => {
    opened.push(connection);
    return { query: async () => ({ fields: [{ name: 'n' }], rows: [{ n: 1 }], rowCount: 1 }), end: async () => {} };
  });
  await ask({ database: 'site_db', sql: 'SELECT 1' });
  await ask({ database: 'site_db', sql: 'SELECT 1' });
  await ask({ database: 'store_db', sql: 'SELECT 1' });
  assert.deepEqual(opened, ['connection-one', 'connection-two']);
  await assert.rejects(ask({ database: 'third_db', sql: 'SELECT 1' }), /"third_db" is not held by tool:keep-page-words: it holds only "site_db" and "store_db"/);
  await ask.end();
});
