// tools/cross-techniques-with-a-goal/test/cross-the-library.test.mjs
//
// Crossing the whole library (do-work/cross-the-library.mjs): every row of every source is read page by page and
// accounted for (crossed, or not crossed with why); an unchanged source is not read again; a crossing already kept for the
// same rows, goal and constraints is answered from the cache; a changed row gives a new digest. The database and the
// writer stand in as stubs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crossTheLibrary, crossingRow, READING } from '../do-work/cross-the-library.mjs';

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
  if (sql.startsWith('SELECT count(*)')) return [{ n: tables[table].length, d: JSON.stringify(tables[table]).length.toString() + database }];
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
const goals = [{ id: 'whole', goal: 'a short lesson video' }, { id: 'opening', goal: 'the first seconds of a short lesson video' }];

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
