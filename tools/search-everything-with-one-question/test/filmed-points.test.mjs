// The filmed-points program: made-up records first (the logic with nothing else around it), then, where this Mac holds them,
// the fixtures cut from the real run (a scratch folder on this Mac only, never committed; FILMED_POINTS_FIXTURES names another folder, and without them those two tests skip with the reason): the 18 accepted questions, the part 1
// lead, the library rows and the transcript rows read through the map, against the answer the step accepted by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import Ajv from 'ajv';
import { prepare, assemble, beatsOf, stemsOf, slotNeedsOf, rowsOf } from '../do-work/filmed-points.mjs';

const SCRATCH = process.env.FILMED_POINTS_FIXTURES ?? null;
const MISSING = `the part 1 fixtures (fixture.json, submit-schema.json) are not found: set FILMED_POINTS_FIXTURES to the folder that holds them (now ${SCRATCH ?? 'unset'})`;
const EXAMPLE_INDEX = 'semantic-index-descriptor:example-transcript-segments';
const BY_TYPE = { transcript_segment: EXAMPLE_INDEX };
const submitSchema = SCRATCH && existsSync(`${SCRATCH}/submit-schema.json`) ? JSON.parse(readFileSync(`${SCRATCH}/submit-schema.json`, 'utf8')) : null;
const fixture = SCRATCH && existsSync(`${SCRATCH}/fixture.json`) ? JSON.parse(readFileSync(`${SCRATCH}/fixture.json`, 'utf8')) : null;
const accepts = answer => { const validate = new Ajv({ strict: false }).compile(submitSchema); assert.ok(validate(answer), JSON.stringify(validate.errors)); };

const ID = 'ffffeeeeddddcccc0000111122223333444455556666777788889999aaaabbbb';
const MEDIA = `1f:${ID}`;
const seg = (n, text, start, end) => ({ id: `made_up.transcript_segment:row-${n}`, type: 'transcript_segment', value: { id: `row-${n}`, media_ref: MEDIA, start_ms: String(start * 1000), end_ms: String(end * 1000), text } });
const RECORDS = [
  { id: 'made_up.transcript_entry:e1', type: 'transcript_entry', value: { media_ref: MEDIA, label: 'MADEUP1.MP4', extra: '{"source": "words file (word timestamps)"}' } },
  seg(1, 'Hold the pelican loosely in the morning.', 1, 4), seg(2, 'Then the walrus waits and the pelican turns.', 4, 7), seg(3, 'Nothing about birds here at all.', 7, 9),
  { id: 'made_up.passages:p-1', type: 'passages', value: { media: MEDIA, title: 'MADEUP1.MP4', start_s: 1, end_s: 4, words: 'Hold the pelican loosely in the morning.', came_from: 'words file (word timestamps)' } },
];
const INPUT = { questions: [{ id: 'q1', words: 'Why does the pelican turn?' }, { id: 'q2', words: 'zebra crossing' }], lead: 'First hold it loosely. Then the walrus waits.',
  library_rows: [{ id: 'made_up.format:f1', needs: [{ says: 'a walrus that waits', property: 'patience' }, { says: 'a loud finale', property: 'energy' }] }], records: RECORDS, allowed_use: 'made up, for the test', index_by_type: BY_TYPE };

test('stems and beats read any words, never a fixed list of slots', () => {
  assert.deepEqual(stemsOf('The racket is rotating over rotation'), ['racket', 'rotat']);
  assert.ok(beatsOf('First hold it; then the walrus waits (1) and next, the pelican.').length >= 4);
  assert.deepEqual(slotNeedsOf(INPUT.library_rows, INPUT.lead).map(need => need.says), ['a walrus that waits']);
  assert.match(slotNeedsOf(INPUT.library_rows, INPUT.lead)[0].id, /^s-[0-9a-f]{8}$/);
});

test('rows are read the same from a segment row and a passages row; word times only where the row says so', () => {
  const rows = rowsOf(RECORDS);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map(row => row.file), ['MADEUP1.MP4', 'MADEUP1.MP4', 'MADEUP1.MP4', 'MADEUP1.MP4']);
  assert.deepEqual(rows.map(row => row.time_basis), ['word', 'word', 'word', 'word']);
  assert.equal(rowsOf([{ id: 'x', type: 'transcript_segment', value: { media_ref: 'm', start_ms: '1000', end_ms: '2000', text: 'hello there' } }])[0].time_basis, 'estimated');
});

test('prepare finds the rows for a question and a slot need, fills every point field, names the seen lane unavailable', async () => {
  const prepared = await prepare(INPUT);
  assert.deepEqual(prepared.needs.map(need => need.kind), ['question', 'question', 'slot']);
  const [first] = prepared.candidates.q1;
  assert.equal(first.moment_kind, 'said');
  assert.equal(first.file, `MADEUP1.MP4 (${MEDIA})`);
  assert.match(first.quote, /pelican/);
  assert.equal(first.need, 'q1'); assert.equal(first.question_id, 'q1');
  assert.equal(first.index_id, EXAMPLE_INDEX);
  assert.equal(first.media_location, `Files (Backblaze) by identity ${MEDIA}, readable today as byte ranges`);
  assert.equal(first.allowed_use, 'made up, for the test');
  assert.deepEqual(prepared.candidates.q2, []);
  assert.match(prepared.candidates[prepared.needs[2].id][0].quote, /walrus/);
  assert.equal(prepared.candidates[prepared.needs[2].id][0].question_id, undefined);
  assert.ok(prepared.unavailable.some(item => item.lane === 'seen'));
  assert.equal(prepared.judge_requests.length, 1);
  // the passages row of the same words as a segment row is the same span: no two candidates of a need overlap
  const spans = prepared.candidates.q1;
  assert.ok(spans.every((a, i) => spans.every((b, j) => i === j || a.end <= b.start || b.end <= a.start)));
});

test('assemble gives the step shape: renumbered points, gaps for unanswered questions, slot needs only where a point answers', async () => {
  const prepared = await prepare(INPUT);
  const slot = prepared.needs[2].id;
  const answer = assemble({ prepared, picks: { q1: [prepared.candidates.q1[0].id], q2: [], [slot]: [prepared.candidates[slot][0].id] } });
  assert.deepEqual(answer.points.map(point => point.id), ['p1', 'p2']);
  assert.deepEqual(answer.gaps, ['q2']);
  assert.deepEqual(answer.slot_needs, [{ id: slot, says: 'a walrus that waits', from_row: 'made_up.format:f1' }]);
  assert.equal(answer.points[0].coverage, undefined); assert.equal(answer.points[0].around, undefined);
  const none = assemble({ prepared, picks: {} });
  assert.deepEqual([none.points, none.gaps, none.slot_needs], [[], ['q1', 'q2'], []]);
  assert.throws(() => assemble({ prepared, picks: { q1: ['c-nope'] } }), { code: 'unknown_candidate' });
});

test('index_by_type is required, never assumed', async () => {
  await assert.rejects(prepare({ ...INPUT, index_by_type: undefined }), { code: 'no_index_by_type' });
  await assert.rejects(prepare({ ...INPUT, index_by_type: {} }), { code: 'no_index_by_type' });
});

test('allowed_use is required, never defaulted', async () => {
  await assert.rejects(prepare({ ...INPUT, allowed_use: '' }), { code: 'no_allowed_use' });
});

test('a seen candidate is made only from a handed index or perception row, and refused without one', async () => {
  const seenRow = { identity: MEDIA, source: 'recording_facts', index_id: 'semantic-index-descriptor:made-up-pictures', file: 'MADEUP1.MP4', start_s: 2, end_s: 3, text: 'a pelican turning', recorded_on: '2026-08-28' };
  const prepared = await prepare({ ...INPUT, seen_rows: [seenRow, { identity: '', source: 'recording_facts', text: 'pelican' }, { identity: MEDIA, source: 'a guess', text: 'pelican' }] });
  const seen = prepared.candidates.q1.find(c => c.moment_kind === 'seen');
  assert.equal(seen.index_id, 'semantic-index-descriptor:made-up-pictures');
  assert.equal(seen.how_found, 'recorded');
  assert.equal(prepared.unavailable.filter(item => item.lane === 'seen').length, 2);
  assert.equal(seen.quote, 'a pelican turning');
  assert.equal(assemble({ prepared, picks: { q1: [seen.id] } }).points[0].moment_kind, 'seen');
  // the same candidate handed to assemble with no row behind it
  const forged = { ...prepared, seen_from: [] };
  assert.throws(() => assemble({ prepared: forged, picks: { q1: [seen.id] } }), { code: 'seen_without_row' });
  // a perception row as the map reads it holds Files identities and no words: no seen candidate, its pose track rides on the said candidates
  const perception = { identity: MEDIA, fact: 'perception', value: { pose_track: `1f:${'a'.repeat(64)}`, descriptor: `1f:${'b'.repeat(64)}`, duration_s: 9, windows: 1 } };
  const bareSeen = await prepare({ ...INPUT, seen_rows: [perception] });
  assert.ok(bareSeen.candidates.q1.every(c => c.moment_kind === 'said'));
  assert.deepEqual(bareSeen.candidates.q1[0].perception, { pose_track: `1f:${'a'.repeat(64)}`, descriptor: `1f:${'b'.repeat(64)}`, duration_s: 9 });
  assert.ok(bareSeen.unavailable.some(item => item.rows === 1));
  assert.equal(assemble({ prepared: bareSeen, picks: { q1: [bareSeen.candidates.q1[0].id] } }).points[0].perception, undefined);
  const bare = await prepare(INPUT);
  const invented = { ...seen, seen_from: undefined };
  bare.candidates.q1.push(invented);
  assert.throws(() => assemble({ prepared: bare, picks: { q1: [invented.id] } }), { code: 'seen_without_row' });
});

test('the CLI reads JSON on stdin in both modes', async () => {
  const run = (mode, input) => spawnSync('node', [resolve(import.meta.dirname, '../do-work/filmed-points.mjs'), mode], { input: JSON.stringify(input), encoding: 'utf8' });
  const prepared = JSON.parse(run('prepare', INPUT).stdout);
  assert.ok(prepared.seconds >= 0);
  const answer = JSON.parse(run('assemble', { prepared, picks: { q1: [prepared.candidates.q1[0].id] } }).stdout);
  assert.equal(answer.points.length, 1);
  assert.equal(run('nonsense', {}).status, 2);
});

test('part 1 fixtures: prepare finds the reference answer\'s question points (report the ones it cannot)', { skip: fixture ? false : MISSING }, async () => {
  const prepared = await prepare({ ...fixture.input, index_by_type: BY_TYPE });
  const reference = fixture.reference.points.filter(point => point.question_id);
  const found = []; const missing = [];
  for (const point of reference) {
    const name = point.file.split(' ')[0];
    const hit = (prepared.candidates[point.need] ?? []).find(c => c.file.split(' ')[0] === name && c.start < point.end && c.end > point.start);
    (hit ? found : missing).push(`${point.id} ${point.need} ${name} ${point.start}-${point.end}`);
  }
  console.log(`reference question points found ${found.length} of ${reference.length}; missing:\n${missing.join('\n')}`);
  assert.ok(found.length >= 8, `found ${found.length}`);
  assert.equal(prepared.needs.filter(need => need.kind === 'question').length, 18);
});

test('part 1 fixtures: assemble with the reference picks gives an answer the step\'s submit schema accepts, gaps computed', { skip: fixture && submitSchema ? false : MISSING }, async () => {
  const prepared = await prepare({ ...fixture.input, index_by_type: BY_TYPE });
  const picks = {};
  for (const point of fixture.reference.points) {
    const name = point.file.split(' ')[0];
    const hit = (prepared.candidates[point.need] ?? []).find(c => c.file.split(' ')[0] === name && c.start < point.end && c.end > point.start);
    if (hit) (picks[point.need] ??= []).push(hit.id);
  }
  const answer = assemble({ prepared, picks });
  accepts(answer);
  assert.ok(answer.points.length > 0);
  assert.deepEqual(answer.gaps.sort(), prepared.needs.filter(need => need.kind === 'question' && !picks[need.id]).map(need => need.id).sort());
  accepts(assemble({ prepared, picks: {} }));
});

const QV = [...INPUT.questions.map(q => q.words), 'a walrus that waits'].map((question, i) => ({
  question, model_id: 'embeddinggemma',
  vector_base64: Buffer.from(JSON.stringify({ vector: Array.from({ length: 768 }, (_, at) => Number(at === i)) })).toString('base64'),
}));

test('semantic SQL receives the vector of each question and slot even after reordering', async () => {
  for (const reversed of [false, true]) {
    const seen = [];
    const host = { run: async (_, input) => {
      const vectors = JSON.parse(input.statements[1].params[0]);
      seen.push(JSON.parse(vectors.embeddinggemma).indexOf(1));
      return { rows: [{ rows: [] }, { rows: [] }] };
    } };
    const questions = reversed ? [...INPUT.questions].reverse() : INPUT.questions;
    await prepare({ ...INPUT, questions, kept_vectors_in: [{ database: 'made_up_db' }],
      query_vectors: [{ ...QV[0], question: undefined }, ...QV] }, host);
    assert.deepEqual(seen, reversed ? [1, 0, 2] : [0, 1, 2]);
  }
});
const keptHost = hits => ({ asked: 0, run: async function run() { this.asked++; return { columns: ['statement'], rows: [{ statement: 0, rows: [] }, { statement: 1, rows: hits.map(r => ({ r })) }] }; } });

test('single-query compatibility, changed keys and conflicting vectors with the encoder offline', async t => {
  const offline = t.mock.method(globalThis, 'fetch', async () => { throw new Error('encoder offline'); });
  const host = keptHost([]);
  const single = { ...INPUT, questions: [INPUT.questions[0]], library_rows: [], kept_vectors_in: [{ database: 'made_up_db' }] };
  await prepare({ ...single, query_vectors: [{ ...QV[0], question: undefined }] }, host);
  assert.equal(host.asked, 1);
  assert.equal(offline.mock.callCount(), 0);
  for (const change of [
    { questions: [{ ...INPUT.questions[0], keys: ['new words'] }], query_vectors: QV },
    { query_vectors: [QV[0], { ...QV[1], question: QV[0].question }] },
  ]) {
    const result = await prepare({ ...single, ...change }, host);
    assert.ok(result.unavailable.some(lane => lane.lane === 'semantic' && lane.reason === 'encoder_unreachable' && lane.needs.includes('q1')));
    assert.ok(result.candidates.q1.length);
  }
  assert.equal(offline.mock.callCount(), 2);
  assert.equal(host.asked, 1);
});

test('the semantic lane: its hits on the recordings handed in join the pool, one ask per need, hits elsewhere are left out', async () => {
  const host = keptHost([
    { index_id: 'semantic-index-descriptor:example-transcript-segments', place: 'said', row: 'm1', text: 'Nothing about birds here at all.', file: MEDIA, name: 'MADEUP1.MP4', start: 7, end: 9, score: 0.9 },
    { index_id: 'semantic-index-descriptor:example-transcript-segments', place: 'said', row: 'm2', text: 'another recording', file: '1f:' + 'e'.repeat(64), name: 'OTHER.MP4', start: 1, end: 2, score: 0.8 },
  ]);
  const prepared = await prepare({ ...INPUT, kept_vectors_in: [{ database: 'made_up_db' }], query_vectors: QV }, host);
  assert.equal(host.asked, 3);
  // q2 ("zebra crossing") holds no word of any row, so only the meaning lane can answer it
  assert.equal(prepared.candidates.q2.length, 1);
  assert.match(prepared.candidates.q2[0].quote, /Nothing about birds/);
  assert.ok(prepared.candidates.q1.some(c => /Nothing about birds/.test(c.quote)));
  assert.ok(prepared.candidates.q1.every(c => !/another recording/.test(c.quote)));
  const without = await prepare(INPUT);
  assert.equal(without.candidates.q2.length, 0);
});

test('a refused semantic lane is named in unavailable and the word lane still answers', async () => {
  const host = { run: async () => { throw new Error('too many clients'); } };
  const prepared = await prepare({ ...INPUT, kept_vectors_in: [{ database: 'made_up_db' }], query_vectors: QV }, host);
  assert.ok(prepared.candidates.q1.length > 0);
  assert.ok(prepared.unavailable.some(item => item.lane === 'semantic' && item.reason === 'too many clients' && item.needs.length === 3), JSON.stringify(prepared.unavailable));
});

test('judge requests are batches of at most max_needs needs and max_bytes; assemble merges a list of picks', async () => {
  const many = Array.from({ length: 14 }, (_, at) => ({ id: `q${at}`, words: 'pelican turns' }));
  const prepared = await prepare({ ...INPUT, questions: many });
  assert.ok(prepared.judge_requests.length >= 3);
  assert.ok(prepared.judge_requests.every(request => request.need_ids.length <= 6 && request.messages.length === 2));
  assert.deepEqual(prepared.judge_requests.flatMap(request => request.need_ids).sort(), prepared.needs.map(need => need.id).sort());
  const picks = prepared.judge_requests.map(request => ({ [request.need_ids[0]]: [prepared.candidates[request.need_ids[0]][0]?.id].filter(Boolean) }));
  const answer = assemble({ prepared, picks });
  assert.equal(answer.points.length, picks.filter(one => Object.values(one)[0].length).length);
});

// Two places the owner's map lists for transcripts: the owner's own segments (which hold nothing of this recording) and a
// second database's passages, the only place the recording is kept, plus a mapped table no descriptor describes.
// Dec 12 2026: three Dec 4 recordings were transcribed only into the second place, and the step never searched it.
const SECOND = `1f:${'a'.repeat(64)}`;
const mapHost = () => ({ asked: [], run: async function run(tool, input) {
  this.asked.push({ tool, ...input });
  if (input.statements) return { rows: [{ statement: 0, rows: [] }, { statement: 1, rows: [] }] };
  if (/where_each_kind_lives/.test(input.sql)) return { rows: [
    { database: 'owner_db', source_table: 'transcript_segment' }, { database: 'owner_db', source_table: 'transcript_entry' }, { database: 'owner_db', source_table: 'recording_facts' }, { database: 'second_db', source_table: 'passages' }, { database: 'second_db', source_table: 'lesson_words' }] };
  if (/kept_vectors/.test(input.sql) && input.params?.[0] === 'semantic-index-descriptor') return { rows: input.database === 'owner_db'
    ? [{ facts: { index_id: 'semantic-index-descriptor:owner-segments', kept_vectors: { table: 'transcript_segment', id: 'id', text: 'text', joins: [{ table: 'transcript_entry', alias: 'e', on: ['id', 'transcript_ref'] }], points_to: { file: { alias: 'e', column: 'media_ref' }, start: { column: 'start_ms' }, end: { column: 'end_ms' } }, seconds_per_unit: 0.001, vector_column: 'meaning_vector', digest_column: 'meaning_vector_of' } } }]
    : [{ facts: JSON.stringify({ index_id: 'semantic-index-descriptor:second-recording-transcripts', kept_vectors: { table: 'passages', id: 'id', text: 'words', points_to: { file: { column: 'media' }, name: { column: 'title' }, start: { column: 'start_s' }, end: { column: 'end_s' } }, only_rows_with: ['media'], seconds_per_unit: 1, vector_column: 'meaning_vector', digest_column: 'meaning_vector_of' } }) }] };
  if (/= any\(\$1::text\[\]\)/.test(input.sql)) {
    assert.deepEqual(input.params[0], [SECOND]);
    assert.deepEqual(input.params[2], ['meaning_vector', 'meaning_vector_of']);
    return { rows: input.database === 'second_db' ? [{ row_id: 'p-7', value: JSON.stringify({ id: 'p-7', media: SECOND, name: 'C0007.MP4', start_s: 7.8, end_s: 21.16, text: 'The pelican turns when the hand lets go a little bit earlier.', words: 'The pelican turns when the hand lets go a little bit earlier.', word_timings: '[{"w":"The","s":7.8}]' }) }] : [] };
  }
  throw new Error(`unexpected SQL: ${input.sql}`);
} });

test('map_in: a recording kept only in the second place the map lists is read and found, with its index and word times', async () => {
  const host = mapHost();
  const prepared = await prepare({ ...INPUT, records: [], map_in: 'owner_db', recordings: [SECOND], query_vectors: QV }, host);
  const found = prepared.candidates.q1.find(c => /hand lets go/.test(c.quote));
  assert.ok(found, JSON.stringify(prepared.candidates.q1));
  assert.equal(found.file, `C0007.MP4 (${SECOND})`);
  assert.equal(found.index_id, 'semantic-index-descriptor:second-recording-transcripts');
  assert.equal(found.time_basis, 'word');
  assert.equal(found.start, 7.8);
  assert.ok(prepared.unavailable.some(item => item.lane === 'said' && item.database === 'second_db' && item.table === 'lesson_words'), JSON.stringify(prepared.unavailable));
  // a table a descriptor joins is read through it; a table the settings name as holding no words says so
  assert.ok(!prepared.unavailable.some(item => item.table === 'transcript_entry'), JSON.stringify(prepared.unavailable));
  assert.ok(prepared.unavailable.some(item => item.table === 'recording_facts' && /seen lane/.test(item.reason)), JSON.stringify(prepared.unavailable));
  assert.ok(prepared.unavailable.some(item => item.table === 'lesson_words' && /no kept-vectors descriptor/.test(item.reason)));
  // the meaning lane asked both mapped databases
  const meaning = host.asked.filter(call => call.statements).map(call => call.database);
  assert.deepEqual([...new Set(meaning)].sort(), ['owner_db', 'second_db']);
});

test('map_in without the recordings searched is refused', async () => {
  await assert.rejects(prepare({ ...INPUT, map_in: 'owner_db' }, mapHost()), /recordings/);
});
