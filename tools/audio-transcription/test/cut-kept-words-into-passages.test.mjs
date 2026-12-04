// cut-kept-words-into-passages over made-up words: the windows, the last passage reaching the last word, the refusal of
// non-continuous speech, parameterised values, plain-identifier checks, and the statement running on PGlite when present.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cutKeptWords, cutPassages, passageStatement, windowStarts } from '../batch/cut-kept-words-into-passages.mjs';

const words = n => Array.from({ length: n }, (_, i) => `w${i}`);
const SHAPE = { table: 'passages', id: 'id', title: 'title', body: 'body', collection: 'collection', used: 'used', came_from: 'came_from', changed_at: 'changed_at', extra: { stroke: 'forehand' } };

test('starts step by the stride and the last passage reaches the last word', () => {
  assert.deepEqual(windowStarts(100, 270, 135), [0]);
  assert.deepEqual(windowStarts(270, 270, 135), [0]);
  assert.deepEqual(windowStarts(271, 270, 135), [0, 135]);
  assert.deepEqual(windowStarts(700, 270, 135), [0, 135, 270, 405, 540]);
  for (const total of [1, 135, 136, 269, 270, 271, 540, 1611]) {
    const starts = windowStarts(total, 270, 135); const last = starts.at(-1);
    assert.ok(last + 270 >= total, `total ${total}: last window reaches the end`);
    assert.ok(total - last >= 135 || last === 0, `total ${total}: no stub tail`);
  }
  assert.throws(() => windowStarts(10, 5, 9), /stride at most window/);
});

test('passages hold the owner words in order, joined by spaces, and overlap by window minus stride', () => {
  const p = cutPassages(words(300), { window: 270, stride: 135 });
  assert.equal(p.length, 2); assert.equal(p[0].body.split(' ').length, 270); assert.equal(p[1].start, 135);
  assert.equal(p[1].body.split(' ')[0], 'w135'); assert.equal(p[1].body.split(' ').at(-1), 'w299');
});

test('a recording that is not continuous speech is refused by name and writes nothing', () => {
  const r = cutKeptWords({ shape: SHAPE, jobs: [{ key: 'a', title: 'A', collection: 'c:a', seconds: 600, words: words(300) }, { key: 'b', title: 'B', collection: 'c:b', seconds: 60, words: words(300) }, { key: 'c', collection: 'c:c', seconds: 5, words: [] }] });
  assert.deepEqual(r.kept, [{ key: 'b', words: 300, passages: 2 }]);
  assert.equal(r.statements.length, 1);
  assert.match(r.refused[0].reason, /30 words a minute, below 90/); assert.equal(r.refused[1].reason, 'no words kept');
});

test('the statement takes every value as a parameter and names only checked columns', () => {
  const s = passageStatement(SHAPE, { collection: 'transcript:c-lesson-01', title: 'T', came_from: 'src', id_prefix: 'record:p:' }, cutPassages(words(300), { window: 270, stride: 135 }));
  assert.match(s.sql, /^insert into passages \(id, title, body, collection, used, came_from, changed_at, stroke\) select x\.id, \$2, x\.body, \$3, 0, \$4, now\(\), \$5 from jsonb_to_recordset\(\$1::jsonb\)/);
  assert.match(s.sql, /on conflict \(id\) do nothing returning id$/);
  assert.equal(JSON.parse(s.params[0])[1].id, 'record:p:transcript:c-lesson-01@135');
  assert.deepEqual(s.params.slice(1), ['T', 'transcript:c-lesson-01', 'src', 'forehand']);
  assert.throws(() => passageStatement({ ...SHAPE, table: 'p; drop table x' }, { collection: 'c', title: 't' }, []), /plain column or table name/);
  assert.throws(() => passageStatement({ ...SHAPE, extra: { 'a b': 1 } }, { collection: 'c', title: 't' }, []), /plain column or table name/);
});

let pglite = null;
try { ({ PGlite: pglite } = await import('@electric-sql/pglite')); } catch { /* the statement text is still checked above */ }
test('on PGlite the statement keeps the passages once and leaves a kept one alone', { skip: !pglite }, async () => {
  const db = new pglite();
  await db.exec('create table passages (id text primary key, title text, body text, collection text, used numeric, came_from text, changed_at timestamptz, stroke text)');
  const r = cutKeptWords({ shape: SHAPE, jobs: [{ key: 'b', title: 'B', collection: 'c:b', seconds: 60, words: words(300), came_from: 'kept words' }] });
  const run = async () => (await db.query(r.statements[0].sql, r.statements[0].params)).rows.length;
  assert.equal(await run(), 2); assert.equal(await run(), 0);
  assert.equal((await db.query('select count(*)::int n from passages')).rows[0].n, 2);
  assert.equal((await db.query("select stroke, title from passages where id like '%@135'")).rows[0].stroke, 'forehand');
});
