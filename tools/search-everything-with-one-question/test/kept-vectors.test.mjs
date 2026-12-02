// The kept-vectors lane over a host that answers tool:run-sql-in-my-database like an owner database would (made-up rows):
// one question asks each named database once, hits come back as timed moments of their file, rows with no kept vector are
// named in unavailable, a database that refuses is named, a run with no owner database asks none and names the lanes\n// unavailable, and map_in finds the databases and tables through the owner's map.
import test from 'node:test';
import assert from 'node:assert/strict';
import { searchEverything } from '../do-work/search-everything.mjs';

const vector = Buffer.from(JSON.stringify({ vector: Array.from({ length: 768 }, (_, at) => (at === 0 ? 1 : 0)) })).toString('base64');
const QV = [{ model_id: 'embeddinggemma', vector_base64: vector }];

function host(rowsOf) {
  const asked = [];
  return { asked, run: async (tool, input, options) => { asked.push({ tool, input, options }); return rowsOf(input); } };
}
const answer = rows => ({ columns: ['statement'], rows: [{ statement: 0, row_count: 0, rows: [] }, { statement: 1, rows: rows.map(r => ({ r })) }] });

test('one hop per database answers ranked timed moments with their file and row', async () => {
  const h = host(() => answer([
    { index_id: 'idx:a', place: 'said', row: 'm1', text: 'late contact on the forehand', file: '1f:aa', name: '/Day/one.mp4', start: 12, end: 18, score: 0.71 },
    { index_id: 'idx:a', place: 'said', row: 'm2', text: 'early prep', file: '1f:bb', name: '/Day/two.mp4', start: null, end: null, score: 0.42 },
    { index_id: 'idx:a', place: 'said', row: 'y1', text: 'forehand contact talk', file: 'https://video.example/watch?v=abc', name: 'A talk', start: 3, end: 9, score: 0.40 },
    { index_id: 'idx:a', missing: 3 },
  ]));
  const out = await searchEverything({ question: 'forehand contact late', kept_vectors_in: [{ database: 'owner_db', computer: 'c1' }], query_vectors: QV }, h);
  assert.equal(h.asked.length, 1);
  assert.equal(h.asked[0].tool, 'tool:run-sql-in-my-database');
  assert.equal(h.asked[0].input.database, 'owner_db');
  assert.equal(h.asked[0].options.pin, 'c1');
  assert.deepEqual(out.results.map(r => r.identity), ['1f:aa', '1f:bb', 'https://video.example/watch?v=abc']);
  assert.equal(out.results[2].media_bytes.in_files, false, 'a transcript of an outside video never claims the video is held');
  assert.equal(out.results[0].moments[0].start, 12);
  assert.equal(out.results[0].moments[0].end, 18);
  assert.equal(out.results[0].address.row, 'm1');
  assert.ok(out.unavailable.some(u => u.reason === 'rows_without_kept_vectors' && u.needs.rows === 3));
});

test('a refusing database is named, not guessed', async () => {
  const h = host(() => { throw new Error('sorry, too many clients already'); });
  const out = await searchEverything({ question: 'anything', kept_vectors_in: [{ database: 'owner_db' }], query_vectors: QV }, h);
  assert.equal(out.results.length, 0);
  assert.ok(out.unavailable.some(u => /too many clients/.test(u.reason)));
});

test('without kept_vectors_in or map_in no database is asked, and both kept lanes are named unavailable', async () => {
  const h = host(() => answer([]));
  const out = await searchEverything({ question: 'anything', query_vectors: QV }, h);
  assert.equal(h.asked.length, 0);
  assert.deepEqual(out.unavailable.filter(u => u.reason === 'no_owner_databases').map(u => u.lane).sort(), ['kept-said', 'kept-written']);
});

test('map_in reads the owner map once and asks each database it names, only over the tables it names', async () => {
  const h = host(input => (input.sql ? { columns: ['database', 'source_table'], rows: [
    { database: 'owner_db', source_table: 'talk_line' }, { database: 'owner_db', source_table: 'talk_entry' }, { database: 'other_db', source_table: 'passages' }] }
    : answer([{ index_id: `idx:${input.database}`, place: 'said', row: 'r1', text: 'contact', file: `1f:${input.database}`, name: '/D/x.mp4', start: 1, end: 2, score: 0.5 }])));
  const out = await searchEverything({ question: 'contact', map_in: 'owner_db', computer: 'c1', query_vectors: QV }, h);
  assert.equal(h.asked.length, 3, 'one map read, then one hop per database');
  assert.equal(h.asked[0].input.database, 'owner_db');
  assert.deepEqual(h.asked[0].input.params, [['transcripts', 'recording_moments', 'course_lessons']]);
  const hops = h.asked.slice(1).map(a => [a.input.database, JSON.parse(a.input.statements[1].params[4])]).sort();
  assert.deepEqual(hops, [['other_db', ['passages']], ['owner_db', ['talk_line', 'talk_entry']]]);
  assert.deepEqual(out.results.map(r => r.identity).sort(), ['1f:other_db', '1f:owner_db']);
  assert.ok(!out.unavailable.some(u => u.reason === 'no_owner_databases'));
});
