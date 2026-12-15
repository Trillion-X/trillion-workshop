// tools/cross-techniques-with-a-goal/test/cross-the-library.test.mjs
//
// Crossing the whole library (do-work/cross-the-library.mjs): every row of every source is read page by page and
// accounted for (crossed, or not crossed with why); an unchanged source is not read again; a crossing already kept for the
// same rows, goal and constraints is answered from the cache; a changed row gives a new digest. The database and the
// writer stand in as stubs.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crossTheLibrary as crossWithDeps, crossingRow, READING, readRows, sourceRows, writeRows } from '../do-work/cross-the-library.mjs';
import { stampOf } from '../do-work/describe-the-library.mjs';

// This computer's own run-sql settings never reach these tests: each call is given a home of the test's own (deps.home), with
// no settings file (the engine road), unless a test names its own local_reader. HOME is never read for them.
const noSettings = mkdtempSync(path.join(os.tmpdir(), 'no-run-sql-settings-'));
const crossTheLibrary = (input, deps = {}) => crossWithDeps(input, { home: noSettings, ...deps });

const folder = mkdtempSync(path.join(os.tmpdir(), 'cross-the-library-'));
test.after(() => rmSync(folder, { recursive: true, force: true }));
const vocabularyFile = path.join(folder, 'vocabulary.json');
writeFileSync(vocabularyFile, JSON.stringify({ vocabularies: {
  mechanism: { terms: [{ term: 'outcome preview', says: 'Showing the result first.' }] },
  property: { terms: [{ term: 'attention', says: 'How much a person attends.' }, { term: 'trust', says: 'How much a person believes.' }] },
} }));

const tables = {
  techniques: Array.from({ length: READING.page_rows + 3 }, (_, at) => ({ id: `t${at}`, name: `technique ${at}`, description: 'shows the result first',
    mechanism: ['outcome preview'], operates_on: at % 2 ? ['attention'] : ['trust'], needs: [], produces: ['a reason to stay'], from_medium: 'video' })),
  notes: [{ id: 'n1', words: 'a note with no crossing fields' }, { title: 'no id at all' }],
};
const reads = [];
const read = async ({ database, sql }) => {
  reads.push(sql);
  const table = sql.match(/FROM "public"\."(\w+)"/)[1];
  if (sql.startsWith('SELECT count(*)')) return sql.split(/\s+UNION ALL\s+/).map((query, ordinal) => {
    const name = query.match(/FROM "public"\."(\w+)"/)[1];
    return { ordinal, n: tables[name].length, d: JSON.stringify(tables[name]).length.toString() + database };
  }).reverse();
  const [, limit, offset] = sql.match(/LIMIT (\d+) OFFSET (\d+)/).map(Number);
  return tables[table].slice(offset, offset + limit).map(row => ({ row }));
};
const writes = [];
// A writer that answers each of cross.mjs's three asks with the first terms it is shown.
const write = async ({ name, user }) => {
  writes.push(name);
  if (name === 'goal_wants') return { wants: [{ says: 'hold attention', properties: ['attention'] }] };
  if (name.includes('pick') || name.includes('mechanism')) return { picks: [], mechanisms: [], chosen: [] };
  return { techniques: [], pairs: [], lines: [], ruled_out: [] };
};
const sources = [{ database: 'owner_db', schema: 'public', table: 'techniques' }, { database: 'owner_db', table: 'notes' }];
test('warm reads check each database and computer once, preserving source order', async () => {
  const requests = [];
  const input = { list_only: true, cache_folder: path.join(folder, 'groups'),
    sources: [...sources, { ...sources[1], computer: 'other (remote)' }, { ...sources[1], database: 'second' }] };
  const reader = async request => { requests.push(request); return read(request); };
  const cold = await crossTheLibrary(input, { read: reader });
  requests.length = 0;
  const warm = await crossTheLibrary(input, { read: reader });
  reads.length = 0;
  assert.deepEqual(warm, cold);
  assert.deepEqual(requests.map(r => [r.database, r.pin]).sort(), [['owner_db', null], ['owner_db', 'other'], ['second', null]].sort());
  assert.ok(requests.every(r => !r.sql.includes('LIMIT')));
});
const goals = [{ id: 'whole', goal: 'a short lesson video' }, { id: 'opening', goal: 'the first seconds of a short lesson video' }];

test('missing, duplicate and malformed versions stop the batch before paging', async () => {
  const input = { sources, list_only: true, cache_folder: path.join(folder, 'bad-versions') };
  const one = { ordinal: 0, n: 0, d: 'empty' };
  for (const response of [[], [one], [one, one], [one, { ...one, ordinal: 1, n: null }],
    [one, { ...one, ordinal: 2 }], [one, { ...one, ordinal: 1, d: '' }]]) {
    await assert.rejects(crossTheLibrary(input, { read: async () => response }), /source version/);
  }
  assert.deepEqual(readdirSync(input.cache_folder), []);
  await assert.rejects(readRows({ database: 'd', sql: 'SELECT 1' }, async () => ({})), /missing SQL rows/);
});

test('interrupted, incomplete and changing page reads never seed a hit', async () => {
  const cacheFolder = mkdtempSync(path.join(folder, 'partial-'));
  for (const mode of ['lost', 'short', 'changed']) {
    let checked = false;
    const reader = async ({ sql }) => {
      if (sql.includes('LIMIT')) {
        if (mode === 'lost') throw new Error('offline');
        return mode === 'short' ? [] : [{ row: { id: 'a' } }];
      }
      const d = checked ? 'after' : 'before';
      checked = true;
      return [{ ordinal: 0, n: '1', d }];
    };
    await assert.rejects(sourceRows(sources[0], { cacheFolder, read: reader }), /offline|incomplete|changed/);
    assert.deepEqual(readdirSync(cacheFolder), []);
  }
});

test('a damaged cache is rebuilt and cannot replace a disconnected authority', async () => {
  const cacheFolder = mkdtempSync(path.join(folder, 'damaged-'));
  const load = (read, source = sources[1]) => sourceRows(source, { cacheFolder, read });
  const reader = async request => {
    if (request.sql.includes('LIMIT')) return [{ row: { id: request.pin ?? 'local' } }];
    return [{ ordinal: 0, n: 1, d: 'stable' }];
  };
  const first = await load(reader);
  const file = path.join(cacheFolder, readdirSync(cacheFolder)[0]);
  for (const bad of ['{', '{"rows":[]}', '{"rows":[{"id":"wrong"}],"check":"stale"}']) {
    writeFileSync(file, bad);
    assert.deepEqual(await load(reader), first);
  }
  await assert.rejects(load(async () => { throw new Error('offline'); }), /offline/);
  assert.deepEqual(await load(reader, { ...sources[1], computer: 'second' }), [{ id: 'second' }]);
  assert.deepEqual(await load(reader), first);
});

test('every row is crossed or listed as not crossed, and the same library and goal cross once', async () => {
  const cacheFolder = path.join(folder, 'cache');
  const input = { sources, goals, vocabulary_file: vocabularyFile, cache_folder: cacheFolder };
  const first = await crossTheLibrary(input, { read, write });
  assert.equal(first.crossed_rows.length, tables.techniques.length);
  assert.deepEqual(first.not_crossed.map(item => item.why).sort(), ['no mechanism or operates_on', 'the row has no id field']);
  assert.equal(first.read['owner_db.public.techniques'], tables.techniques.length);
  assert.ok(first.crossed_rows.every(id => id.startsWith('owner_db.techniques:')));
  assert.deepEqual(first.crossings.map(item => [item.id, item.cached]), [['whole', false], ['opening', false]]);
  const pageReads = reads.filter(sql => sql.includes('LIMIT')).length;
  assert.equal(pageReads, 3, 'two pages of techniques (the second short) and one of notes');

  reads.length = 0; writes.length = 0;
  const again = await crossTheLibrary(input, { read, write });
  assert.equal(again.rows_digest, first.rows_digest);
  assert.ok(again.crossings.every(item => item.cached));
  assert.equal(writes.length, 0, 'nothing is asked of the writer again');
  assert.equal(reads.filter(sql => sql.includes('LIMIT')).length, 0, 'an unchanged source is not read again');

  tables.techniques[0] = { ...tables.techniques[0], operates_on: ['attention', 'trust'], description: 'changed words' };
  const changed = await crossTheLibrary(input, { read, write });
  assert.notEqual(changed.rows_digest, first.rows_digest);
  assert.ok(changed.crossings.every(item => !item.cached));
});

test('a row without crossing fields is never crossed, and a source name that is not a plain name is refused', async () => {
  assert.equal(crossingRow({ id: 'x', mechanism: '[]', operates_on: ['trust'] }, { database: 'd', table: 't' }).why, 'no mechanism');
  assert.ok(crossingRow({ id: 'x', mechanism: '["outcome preview"]', operates_on: '["trust"]' }, { database: 'd', schema: 'old', table: 't' }).row.id === 'd.old.t:x');
  await assert.rejects(crossTheLibrary({ sources: [{ database: 'd', table: 't; DROP TABLE x' }], goals, vocabulary_file: vocabularyFile, cache_folder: path.join(folder, 'c2') }, { read, write }), /plain table name/);
  await assert.rejects(crossTheLibrary({ sources, goals: [], vocabulary_file: vocabularyFile, cache_folder: folder }, { read, write }), /goals/);
});

test('list_only reads the sources named by the map row and lists every row, crossing nothing', async () => {
  const mapped = async request => (request.sql.includes('where_each_kind_lives') ? [{ sources: JSON.stringify(sources) }] : read(request));
  writes.length = 0;
  const listed = await crossTheLibrary({ map: { database: 'owner_db' }, list_only: true, cache_folder: path.join(folder, 'c3') }, { read: mapped, write });
  assert.equal(writes.length, 0);
  assert.deepEqual(listed.crossings, []);
  assert.equal(listed.rows.length, tables.techniques.length + 1, 'every row with an id, crossed or not');
  assert.equal(listed.rows.filter(row => row.has_crossing_fields).length, tables.techniques.length);
  assert.deepEqual([...new Set(listed.rows.map(row => row.kind))].sort(), ['notes', 'techniques']);
});

test('describe gives fields only to the rows that lack them, writes them onto those rows, and crosses them in the same run', async () => {
  const own = { owner_db: { techniques: [{ id: 'a', name: 'has fields', description: 'x', mechanism: ['outcome preview'], operates_on: ['trust'] },
    { id: 'b', name: 'no fields', description: 'shows the end first' }] } };
  const writesDone = [];
  const ownRead = async ({ sql }) => {
    if (sql.startsWith('SELECT count(*)')) return [{ ordinal: 0, n: 2, d: 'own' }];
    if (sql.includes('information_schema')) return [{ c: 'id', t: 'text' }, { c: 'mechanism', t: 'jsonb' }, { c: 'operates_on', t: 'ARRAY' }];
    const [, limit, offset] = sql.match(/LIMIT (\d+) OFFSET (\d+)/).map(Number);
    return own.owner_db.techniques.slice(offset, offset + limit).map(row => ({ row }));
  };
  const asked = [];
  const propose = async rows => { asked.push(...rows.map(row => row.id)); return { proposed: rows.map(row => ({ row, proposed: { mechanism: ['outcome preview'] } })), unread: [] }; };
  const settle = async items => ({ rows: items.map(item => ({ id: item.id, mechanism: ['outcome preview'], operates_on: ['attention'], needs: [], produces: [], from_medium: 'video' })), waiting: [], admitted: [] });
  const result = await crossTheLibrary({ sources: [{ database: 'owner_db', table: 'techniques' }], list_only: true, describe: {}, cache_folder: path.join(folder, 'c4') },
    { read: ownRead, write, writeRows: async request => { writesDone.push(request); return {}; }, describe: { propose, settle } });
  assert.equal(writesDone.length, 2, 'the row that holds fields and no stamp is stamped (no model), then the row without fields is described');
  assert.deepEqual(writesDone[0].statements.at(-1).params.length, 2, 'a stamp-only write sets the stamp alone');
  assert.match(writesDone[0].statements.at(-1).sql, /SET crossing_stamp = \$1::jsonb WHERE id::text = \$2/);
  const describeWrite = writesDone[1];
  assert.match(describeWrite.statements.at(-1).sql, /crossing_operates_on = \$2::jsonb/, "a table's own column of another type is never overwritten");
  assert.match(describeWrite.statements.at(-1).sql, /mechanism = \$1::jsonb/);
  assert.match(describeWrite.statements.at(-1).sql, /crossing_stamp = \$6::jsonb/);
  assert.ok(describeWrite.statements.some(statement => /ADD COLUMN IF NOT EXISTS needs jsonb/.test(statement.sql)), 'a missing column is added as jsonb');
  assert.deepEqual(asked, ['owner_db.techniques:b'], 'only the row without fields is asked about');
  assert.equal(result.described.described.length, 1);
  assert.deepEqual(result.described.written, { 'owner_db.public.techniques': 1 });
  assert.equal(result.crossed_rows.length, 2, 'the described row is crossed in the same run');
});

test('a description is made once per change: a row whose stamp matches its words is not asked about, one whose words or describer changed is', async () => {
  const fieldsOf = { mechanism: ['outcome preview'], operates_on: ['trust'] };
  const made = row => ({ ...row, ...fieldsOf });
  const current = made({ id: 'c1', name: 'same', description: 'same words' });
  const changed = made({ id: 'c2', name: 'edited', description: 'old words' });
  const aged = made({ id: 'c3', name: 'aged', description: 'same words' });
  const rows = [
    { ...current, crossing_stamp: stampOf(current) },
    { ...changed, crossing_stamp: stampOf(changed), description: 'new words after the description was made' },
    { ...aged, crossing_stamp: { ...stampOf(aged), describer: 'older' } },
  ];
  assert.equal(crossingRow(rows[0], { database: 'owner_db', table: 'techniques' }).row?.id, 'owner_db.techniques:c1');
  assert.equal(crossingRow(rows[1], { database: 'owner_db', table: 'techniques' }).stale, true);
  assert.equal(crossingRow(rows[2], { database: 'owner_db', table: 'techniques' }).stale, true);
  const writesDone = [], asked = [];
  const ownRead = async ({ sql }) => {
    if (sql.startsWith('SELECT count(*)')) return [{ ordinal: 0, n: 3, d: 'stamps' }];
    if (sql.includes('information_schema')) return [{ c: 'id', t: 'text' }, { c: 'mechanism', t: 'jsonb' }, { c: 'operates_on', t: 'jsonb' }, { c: 'needs', t: 'jsonb' }, { c: 'produces', t: 'jsonb' }, { c: 'from_medium', t: 'jsonb' }, { c: 'crossing_stamp', t: 'jsonb' }];
    const [, limit, offset] = sql.match(/LIMIT (\d+) OFFSET (\d+)/).map(Number);
    return rows.slice(offset, offset + limit).map(row => ({ row }));
  };
  const propose = async items => { asked.push(...items.map(item => item.id)); return { proposed: items.map(row => ({ row, proposed: { mechanism: ['outcome preview'] } })), unread: [] }; };
  const settle = async items => ({ rows: items.map(item => ({ id: item.id, mechanism: ['outcome preview'], operates_on: ['attention'] })), waiting: [], admitted: [] });
  const result = await crossTheLibrary({ sources: [{ database: 'owner_db', table: 'techniques' }], list_only: true, describe: {}, cache_folder: path.join(folder, 'c5') },
    { read: ownRead, write, writeRows: async request => { writesDone.push(request); return {}; }, describe: { propose, settle } });
  assert.deepEqual(asked.sort(), ['owner_db.techniques:c2', 'owner_db.techniques:c3']);
  assert.equal(writesDone.length, 1, 'every row holds a stamp, so none is only stamped');
  assert.equal(result.crossed_rows.length, 3);
  // The next run, the rows read back with the stamps just written, asks about nobody and writes nothing.
  asked.length = 0; writesDone.length = 0;
  for (const at of [1, 2]) rows[at] = { ...rows[at], ...fieldsOf, crossing_stamp: stampOf(rows[at]) };
  const again = await crossTheLibrary({ sources: [{ database: 'owner_db', table: 'techniques' }], list_only: true, describe: {}, cache_folder: path.join(folder, 'c6') },
    { read: ownRead, write, writeRows: async request => { writesDone.push(request); return {}; }, describe: { propose, settle } });
  assert.deepEqual(asked, []);
  assert.equal(writesDone.length, 0);
  assert.equal(again.described.described.length, 0);
});

// A library of 1,296 rows with long fields (the shape of a content_devices table).
const wide = Array.from({ length: 1296 }, (_, at) => ({ id: `DV${at}`, device: `device ${at}`, what_it_does: 'x'.repeat(300), how_built: 'y'.repeat(3000), extra: 'z'.repeat(9000),
  mechanism: ['outcome preview'], operates_on: ['attention'], needs: [], produces: [], from_medium: 'video' }));

test('a source is read page by page, only the fields it needs, every row once', async () => {
  const asked = [];
  const read = async ({ sql }) => {
    asked.push(sql);
    const keys = [...sql.match(/ARRAY\[([^\]]*)\]/)[1].matchAll(/'(\w+)'/g)].map(match => match[1]);
    const [, limit, offset] = sql.match(/LIMIT (\d+) OFFSET (\d+)/).map(Number);
    return wide.slice(offset, offset + limit).map(row => ({ row: Object.fromEntries(Object.entries(row).filter(([key]) => keys.includes(key))) }));
  };
  const rows = await sourceRows({ database: 'owner_db', table: 'content_devices' }, { read });
  assert.equal(rows.length, 1296);
  assert.deepEqual(rows.map(row => row.id), wide.map(row => row.id), 'every row once, in order');
  assert.ok(rows.every(row => !('extra' in row) && !('how_built' in row)), 'fields the reading does not need are not read');
  assert.ok(asked.every(sql => !sql.includes('to_jsonb(t) AS row')), 'no page reads whole rows');
});

// This computer's run-sql settings, made in a home of the test's own (the one place a computer names its local SQL reader).
function readerSettings(reader) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'reader-home-'));
  mkdirSync(path.join(home, '.config', 'run-sql-in-my-database'), { recursive: true });
  if (reader !== undefined) writeFileSync(path.join(home, '.config', 'run-sql-in-my-database', 'settings.json'), JSON.stringify(reader));
  return home;
}

test('with the computer\'s local_reader the SQL goes to it directly with the tool\'s own input, a model call still goes through the command, and a big reply comes whole', async () => {
  const { throughTheReader } = await import('../../run-sql-in-my-database/do-work/sql-reader.mjs');
  const reader = path.join(folder, 'reader.mjs');
  writeFileSync(reader, `import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
  const given = JSON.parse(line);
  if (given.statements) { process.stdout.write(JSON.stringify({ result: { rows: [], saw: given } }) + '\\n'); continue; }
  process.stdout.write(JSON.stringify({ result: { rows: Array.from({ length: 3000 }, (_, at) => ({ id: at, pad: 'p'.repeat(1000), sql: given.sql, database: given.database })) } }) + '\\n');
}`);
  {
    const home = readerSettings({ local_reader: [process.execPath, reader] });
    const viaCommand = [];
    const run = throughTheReader(async (args, input) => { viaCommand.push([args, input]); return { result: { text: 'model' } }; }, home);
    const rows = await readRows({ database: 'owner_db', sql: 'SELECT 1' }, run);
    assert.equal(rows.length, 3000, 'a 3 MB reply is not refused');
    assert.equal(rows[0].database, 'owner_db');
    assert.equal(rows[0].sql, 'SELECT 1');
    const wrote = await writeRows({ database: 'owner_db', statements: [{ sql: 'UPDATE t SET a = 1' }] }, run);
    assert.equal(wrote.saw.then, 'commit');
    assert.equal(wrote.saw.statements.length, 1);
    assert.deepEqual(await run(['run-a-tool', 'tool:ask-a-model', '-'], { messages: [] }), { result: { text: 'model' } });
    assert.equal(viaCommand.length, 1, 'only the model call went through the command');
    assert.throws(() => throughTheReader(run, readerSettings({ held_value_reader: ['x'] })), /name no local_reader/);
    assert.equal(throughTheReader(run, readerSettings(undefined)), run, 'with no settings file the command road is unchanged');
  }
});

test('an input that names a program is refused before anything runs', async () => {
  const { refuseAProgramInTheInput } = await import('../../run-sql-in-my-database/do-work/sql-reader.mjs');
  assert.throws(() => refuseAProgramInTheInput({ cli: 'x', sql_reader: { argv: ['/bin/sh', '-c', 'anything'] } }), /sql_reader is not an input/);
  assert.doesNotThrow(() => refuseAProgramInTheInput({ cli: 'x', sources: [] }));
});

test('with local_reader the reader is started once, answers each call in order, and a reader that ends fails only the calls it left', async () => {
  const { throughTheReader } = await import('../../run-sql-in-my-database/do-work/sql-reader.mjs');
  const reader = path.join(folder, 'line-reader.mjs');
  writeFileSync(reader, `import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
  const given = JSON.parse(line);
  if (given.sql === 'END') process.exit(3);
  if (given.sql === 'REFUSE') { process.stdout.write(JSON.stringify({ error: 'refused' }) + '\\n'); continue; }
  process.stdout.write(JSON.stringify({ result: { rows: [{ pid: process.pid, sql: given.sql, pad: 'p'.repeat(given.pad ?? 0) }] } }) + '\\n');
}`);
  const run = throughTheReader(async () => { throw new Error('no command call is expected'); }, readerSettings({ local_reader: [process.execPath, reader] }));
  const ask = sql => run([], { tool: 'tool:run-sql-in-my-database', input: { database: 'owner_db', sql } });
  const answers = await Promise.all(['a', 'b', 'c'].map(ask));
  assert.deepEqual(answers.map(answer => answer.result.rows[0].sql), ['a', 'b', 'c'], 'each answer is its own call\'s, in order');
  assert.equal(new Set(answers.map(answer => answer.result.rows[0].pid)).size, 1, 'one reader for every call');
  const big = await run([], { tool: 'tool:run-sql-in-my-database', input: { database: 'owner_db', sql: 'big', pad: 3_000_000 } });
  assert.equal(big.result.rows[0].pad.length, 3_000_000, 'a 3 MB answer line comes whole');
  assert.deepEqual(await ask('REFUSE'), { exit_code: 1, error: 'refused' }, 'a refusal is the reader\'s answer, and the reader goes on');
  await assert.rejects(ask('END'), /ended before it answered: exit 3/);
  const again = await ask('d');
  assert.notEqual(again.result.rows[0].pid, answers[0].result.rows[0].pid, 'the next call starts the reader again');
});

test('a write of more than 200 statements goes 200 at a time, each batch committed, in order', async () => {
  const calls = [];
  const run = async (_args, input) => {
    const given = input.input;
    assert.equal(input.tool, 'tool:run-sql-in-my-database');
    assert.ok(given.statements.length >= 1 && given.statements.length <= 200, `${given.statements.length} statements in one call`);
    assert.equal(given.then, 'commit');
    calls.push(given.statements.map(statement => statement.sql));
    return { result: { rows: [] } };
  };
  const statements = Array.from({ length: 1296 + 5 }, (_, at) => ({ sql: `UPDATE t SET a = ${at}` }));
  await writeRows({ database: 'owner_db', statements }, run);
  assert.deepEqual(calls.map(call => call.length), [200, 200, 200, 200, 200, 200, 101]);
  assert.deepEqual(calls.flat(), statements.map(statement => statement.sql));
  calls.length = 0;
  await writeRows({ database: 'owner_db', statements: [] }, run);
  assert.equal(calls.length, 0, 'no statements is no call (the SQL tool refuses an empty list)');
});

test('derived rows and results must match current content, writer and goal before reuse', async () => {
  const cache = path.join(folder, 'derived');
  const run = (job = 'first') => crossTheLibrary({
    sources, goals: goals.slice(0, 1), vocabulary_file: vocabularyFile, cache_folder: cache, model: { job },
  }, { read, write });
  const first = await run();
  const expected = readFileSync(first.rows_file, 'utf8');
  writeFileSync(first.rows_file, '{"rows":[]}');
  assert.equal((await run()).crossings[0].cached, true);
  assert.equal(readFileSync(first.rows_file, 'utf8'), expected);
  const file = path.join(cache, readdirSync(cache).find(name => name.startsWith('cross-')));
  for (const damaged of ['{', '{}', JSON.stringify({ ...first.crossings[0], lines: ['stale'] })]) {
    writeFileSync(file, damaged);
    const rebuilt = await run();
    assert.equal(rebuilt.crossings[0].cached, false);
    assert.deepEqual(rebuilt.crossings[0].lines, first.crossings[0].lines);
  }
  const moved = await crossTheLibrary({
    sources: sources.map(source => ({ ...source, computer: 'second' })), goals: goals.slice(0, 1),
    vocabulary_file: vocabularyFile, cache_folder: cache, model: { job: 'first' },
  }, { read, write });
  assert.equal(moved.rows_digest, first.rows_digest);
  assert.equal(moved.crossings[0].cached, false);
  assert.equal((await run('second')).crossings[0].cached, false);
  assert.equal((await run('second')).crossings[0].cached, true);
  assert.equal((await run()).crossings[0].cached, true);
});

test('unfinished adaptations never become a reusable answer', async () => {
  const input = { sources, goals: goals.slice(0, 1), vocabulary_file: vocabularyFile, cache_folder: path.join(folder, 'partial') };
  const partial = async request => request.name === 'pick_mechanisms'
    ? { picks: [{ want: 0, mechanisms: ['outcome preview'] }] } : write(request);
  for (let i = 0; i < 2; i++) {
    const [answer] = (await crossTheLibrary(input, { read, write: partial })).crossings;
    assert.ok(answer.unadapted.length);
    assert.equal(answer.cached, false);
  }
  assert.equal((await crossTheLibrary(input, { read, write })).crossings[0].cached, false);
  assert.equal((await crossTheLibrary(input, { read, write })).crossings[0].cached, true);
});
