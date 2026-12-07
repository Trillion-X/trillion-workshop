// The kept-vectors lane over a host that answers tool:run-sql-in-my-database like an owner database would (made-up rows):
// one question asks each named database once, hits come back as timed moments of their file, rows with no kept vector are
// named in unavailable, a database that refuses is named, a run with no owner database asks none and names the lanes\n// unavailable, and map_in finds the databases and tables through the owner's map.
import test from 'node:test';
import assert from 'node:assert/strict';
import { searchEverything } from '../do-work/search-everything.mjs';
import { embedTexts, refreshKeptVectors } from '../meaning/read-data/kept-vectors.mjs';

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

const bulkEncoder = { model_id: 'embeddinggemma', endpoint: 'http://127.0.0.1:11434', dims: 2, document_form: 'title: none | text: {text}' };
const bulkSettings = { text_encoders: [bulkEncoder], kept_vectors: { descriptor_table: 'things', facts_column: 'facts', kind_column: 'kind', kind: 'semantic-index-descriptor', sql_tool: 'tool:run-sql-in-my-database', request_bytes: 800000, busy_retries: 0 } };
const bulkDescriptor = { index_id: 'sample', model_id: 'embeddinggemma', kept_vectors: { table: 'passages', id: 'id', text: 'words', vector_column: 'meaning_vector', digest_column: 'meaning_vector_of', only_rows_matching: { source_kind: ['transcript-video', "quote's kind"] } } };

function bulkHost() {
  return host(input => {
    if (input.sql?.startsWith('select facts')) return { rows: [{ facts: bulkDescriptor }] };
    if (input.statements) return { rows: [] };
    if (input.sql?.startsWith('with changed')) return { rows: [{ persisted: 1 }] };
    if (input.sql?.includes('as id,')) return { rows: [{ id: 'a', text: 'duplicate' }, { id: 'b', text: 'duplicate' }, { id: 'c', text: 'third' }] };
    if (input.sql?.includes('as kept')) return { rows: [{ text: 'sample', kept: '[1,0]' }] };
    if (input.sql?.includes('as remaining')) return { rows: [{ remaining: '2' }] };
    throw new Error('Unexpected SQL: ' + input.sql);
  });
}
const embedReply = (texts, vectorFor, model = 'embeddinggemma:latest') => ({ ok: true, json: async () => ({ model, embeddings: texts.map(vectorFor) }) });

test('guarded batches preserve the existing text form, compute exact duplicates once, and count persisted writes', async () => {
  const h = bulkHost(), requested = [];
  const result = await refreshKeptVectors({ database: 'owner_db', batch: 3, max_batches: 1 }, { host: h, settings: bulkSettings,
    fetchImpl: async (_, req) => {
      const texts = JSON.parse(req.body).input; requested.push(texts);
      return embedReply(texts, text => text.startsWith('title:') ? [0, 1] : [1, 0]);
    } });
  const summary = result.indexes[0];
  assert.equal(summary.embedding_form, 'raw_form');
  assert.equal(summary.embedded, 1);
  assert.equal(summary.computed, 2);
  assert.equal(summary.batches, 1);
  assert.equal(summary.remaining, 2);
  assert.deepEqual(requested[2], ['duplicate', 'third']);
  const update = h.asked.find(call => call.input.sql?.startsWith('with changed')).input;
  assert.ok(update.sql.includes('(p.words)::text = v.words'));
  assert.ok(update.sql.includes('p.meaning_vector is null'));
  assert.ok(update.sql.includes('any($4::text[])'));
  assert.ok(!update.sql.includes("quote's kind"));
  assert.deepEqual(update.params[3], ['transcript-video', "quote's kind"]);
});

test('an incompatible existing vector form refuses to write any new vectors', async () => {
  const h = bulkHost();
  const result = await refreshKeptVectors({ database: 'owner_db', max_batches: 1 }, { host: h, settings: bulkSettings,
    fetchImpl: async (_, req) => embedReply(JSON.parse(req.body).input, () => [0, 1]) });
  assert.match(result.indexes[0].error, /does not reproduce/);
  assert.equal(result.indexes[0].embedded, 0);
  assert.equal(result.indexes[0].remaining, 2);
  assert.ok(!h.asked.some(call => call.input.sql?.startsWith('with changed')));
});

test('embedding responses with another model or non-finite values are refused', async () => {
  await assert.rejects(embedTexts(bulkEncoder, ['one'], 'raw_form', async () => embedReply(['one'], () => [1, 0], 'wrong-model')), { code: 'query_model_mismatch' });
  await assert.rejects(embedTexts(bulkEncoder, ['one'], 'raw_form', async () => embedReply(['one'], () => [NaN, 0])), { code: 'query_model_mismatch' });
});
