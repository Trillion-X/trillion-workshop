// Structured source content must reach the describer. These probes use no model or database connection.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { rowText } from '../do-work/say-why.mjs';
import { describeRows, descriptionInputRow, wordsKey } from '../do-work/describe-the-library.mjs';
import { crossingRow, READING as libraryReading } from '../do-work/cross-the-library.mjs';

const reading = JSON.parse(readFileSync(new URL('../do-work/technique-conventions.json', import.meta.url))).reading;

test('a format stored in a JSON object reaches the writer as its video content, not only its id', () => {
  const row = { format_id: 'format:long-form', reference: {
    kind: 'A landscape video episode with the person’s own recorded voice',
    frame: { width: 1920, height: 1080, fps: 30 }, silent: false,
  } };
  const text = rowText(row, reading);
  assert.match(text, /reference: kind: A landscape video episode/);
  assert.match(text, /width: 1920/);
  assert.match(text, /fps: 30/);
  assert.match(text, /silent: false/);
});

test('objects and arrays encoded as JSON strings have the same readable content as native values', () => {
  const reference = { kind: 'A silent comparison', beats: [{ name: 'Before', description: 'Show the earlier swing' }, { name: 'After', description: 'Show the later swing' }] };
  assert.equal(rowText({ reference }, reading), rowText({ reference: JSON.stringify(reference) }, reading));
  assert.equal(rowText({ beats: reference.beats }, reading), rowText({ beats: JSON.stringify(reference.beats) }, reading));
  assert.match(rowText({ reference }, reading), /name: Before, description: Show the earlier swing/);
  assert.match(rowText({ description: '{unfinished source text' }, reading), /unfinished source text/);
});

test('a described structured source also reaches the crossing itself, with the first source field and its bound preserved', () => {
  const reference = { kind: 'A landscape video episode', frame: { width: 1920, height: 1080, fps: 30 } };
  const row = { id: 'one', reference, mechanism: ['visual proof'], operates_on: ['understanding'] };
  const source = { database: 'owner_db', table: 'formats' };
  const native = crossingRow(row, source).row;
  assert.match(native.description, /kind: A landscape video episode/);
  assert.match(native.description, /width: 1920/);
  assert.equal(crossingRow({ ...row, reference: JSON.stringify(reference) }, source).row.description, native.description);
  assert.match(crossingRow({ ...row, reference: [reference] }, source).row.description, /landscape video episode/);
  assert.equal(crossingRow({ ...row, description: 'The first source field wins.' }, source).row.description, 'The first source field wins.');
  const bounded = crossingRow(row, source, { ...libraryReading, words_max_chars: 40 }).row.description;
  assert.ok(bounded.length <= 40);
  assert.doesNotMatch(native.description, /visual proof|understanding/);
});

test('nested first fields precede large metadata, skipped fields and URL-only values remain excluded', () => {
  const custom = { ...reading, first: ['kind', 'description', 'private_note'], skip: [...reading.skip, 'private_note'] };
  const text = rowText({ private_note: 'root private', reference: {
    diagnostics: 'x'.repeat(2000), private_note: 'nested private',
    kind: 'A short voiced video', description: 'Show the full body and racket',
    link: 'https://example.test/source',
  }, citations: ['https://example.test/one', 'A readable attribution'] }, custom);
  assert.match(text, /reference: kind: A short voiced video, description: Show the full body and racket/);
  assert.doesNotMatch(text, /private|https:\/\//);
  assert.match(text, /A readable attribution/);
});

test('depth, visited-node and character bounds hold for nested, cyclic and large values', () => {
  const cyclic = { kind: 'Kept words' };
  cyclic.self = cyclic;
  assert.equal(rowText({ reference: cyclic }, reading), 'reference: kind: Kept words');
  assert.doesNotMatch(rowText({ reference: { a: { b: { c: 'too deep' } } } }, { ...reading, max_depth: 2 }), /too deep/);
  const limited = rowText({ rows: Array.from({ length: 1000 }, (_, i) => ({ description: `row-${i}` })) }, { ...reading, max_nodes: 6 });
  assert.match(limited, /row-0/);
  assert.doesNotMatch(limited, /row-9/);
  const clipped = rowText({ first: { description: 'x'.repeat(2000) }, second: 'y'.repeat(2000), third: 'z'.repeat(2000) }, { ...reading, max_chars: 80, row_max_chars: 100 });
  assert.ok(clipped.length <= 100);
});

test('source text is retained while derived crossing columns are excluded by their actual column types', () => {
  const row = { id: 'one', description: 'Original explanation', mechanism: 'Original mechanism', needs: 'Original needs',
    crossing_mechanism: ['stale inference'], crossing_needs: [{ says: 'stale need' }], crossing_stamp: { words: 'old' },
    operates_on: ['derived property'], produces: ['derived effect'], from_medium: 'derived medium' };
  const columns = { id: 'text', description: 'text', mechanism: 'text', needs: 'text',
    crossing_mechanism: 'jsonb', crossing_needs: 'jsonb', crossing_stamp: 'jsonb', operates_on: 'jsonb', produces: 'jsonb', from_medium: 'jsonb' };
  assert.deepEqual(descriptionInputRow(row, columns), { id: 'one', description: 'Original explanation', mechanism: 'Original mechanism', needs: 'Original needs' });
  assert.doesNotMatch(rowText({ reference: { kind: 'Original video' }, crossing_stamp: { words: 'leaked stamp' }, proposed: { description: 'old proposal' } }, reading), /leaked stamp|old proposal/);
});

test('the library describer reads structured sources, excludes old inferences, preserves stamps, and rechecks source ownership after the model call', async () => {
  const original = { format_id: 'format:video', reference: { kind: 'A landscape video episode', frame: { width: 1920, height: 1080 } },
    mechanism: ['stale reading inference'], operates_on: ['reading tolerance'], needs: [{ says: 'long text' }],
    produces: ['a text is read'], from_medium: 'written format', crossing_stamp: { words: 'old', describer: 'old' } };
  const untouched = structuredClone(original), key = wordsKey(original), shown = [], writes = [];
  let columnReads = 0;
  const fields = ['mechanism', 'operates_on', 'needs', 'produces', 'from_medium', 'crossing_stamp'];
  const answer = await describeRows({ sources: [{ source: { database: 'owner_db', table: 'formats' }, rows: [{
    id: 'owner_db.formats:format:video', rawId: 'format:video', idField: 'format_id', row: original,
  }] }], describe: { max_rows: 1 } }, {
    read: async ({ sql }) => {
      assert.match(sql, /information_schema.columns/);
      columnReads++;
      // Another writer changes this column into original source TEXT while the model is answering.
      return [{ c: 'format_id', t: 'text' }, { c: 'reference', t: 'jsonb' }, ...fields.map(c => ({ c, t: columnReads > 1 && c === 'mechanism' ? 'text' : 'jsonb' }))];
    },
    write: async request => { writes.push(request); return {}; },
    propose: async rows => { shown.push(...rows); return { proposed: rows.map(row => ({ row, proposed: {} })), unread: [] }; },
    settle: async rows => ({ rows: rows.map(row => ({ id: row.id, mechanism: ['visual proof'], operates_on: ['understanding'], needs: [], produces: ['the movement is understood'], from_medium: 'video' })), waiting: [], admitted: [] }),
  });
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].reference, original.reference);
  for (const field of fields) assert.equal(field in shown[0], false, `old derived field ${field} reached the writer`);
  assert.match(rowText(shown[0], reading), /landscape video episode/);
  assert.doesNotMatch(rowText(shown[0], reading), /reading inference|long text|written format/);
  assert.deepEqual(original, untouched);
  assert.equal(wordsKey(original), key);
  assert.equal(columnReads, 2, 'source column types are read again before writing after the model call');
  assert.equal(answer.described.length, 1);
  assert.equal(writes.length, 1);
  assert.match(writes[0].statements.at(-1).sql, /SET crossing_mechanism =/);
  assert.doesNotMatch(writes[0].statements.at(-1).sql, /SET mechanism =/);
  assert.equal(JSON.parse(writes[0].statements.at(-1).params[5]).words, key);
});
