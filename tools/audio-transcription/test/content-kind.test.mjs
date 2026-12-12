// The content-kind step over made-up words: the measures, the one judgment (through an injected tool:ask-a-model answer, never
// a model called directly), the vocabulary check, the statement that writes the row, and segment.only_when in the keep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { askBody, contentKindOf, contentKindStatement, kindOfAnswer, measuresOf } from '../batch/content-kind.mjs';
import { allowedBy, keepStatements } from '../batch/transcribe-an-owners-recordings.mjs';

const w = (text, start, end) => ({ text, start, end });
const SEGMENTS = [{ start: 0, end: 4, text: 'one two three four', words: [w('one', 0, 1), w('two', 1, 2), w('three', 2, 3), w('four', 3, 4)] },
  { start: 10, end: 11, text: 'five', words: [w('five', 10, 11)] }];
const CONFIG = { job: 'do-a-task-step', vocabulary: ['talk', 'teaching', 'interview', 'posing', 'b_roll', 'other'], made_by: 'tool:transcribe-an-owners-recordings' };
const answer = content => ({ exit_code: 0, tool: 'tool:ask-a-model', result: { choices: [{ message: { content } }] } });

test('measures: words a minute, speech share and the longest silence from the words', () => {
  const m = measuresOf(SEGMENTS, { seconds: 20 });
  assert.equal(m.words, 5); assert.equal(m.words_per_minute, 15); assert.equal(m.speech_share, 0.25); assert.equal(m.longest_silence_s, 9);
  assert.deepEqual(measuresOf([], { seconds: 30 }), { words: 0, seconds: 30, words_per_minute: 0, speech_share: 0, longest_silence_s: 30 });
});

test('the model answer counts only as one word of the vocabulary', () => {
  assert.equal(kindOfAnswer(answer('{"content_kind": "talk"}'), CONFIG.vocabulary), 'talk');
  assert.equal(kindOfAnswer(answer('Sure: {"content_kind": "podcast"}'), CONFIG.vocabulary), null);
  assert.equal(kindOfAnswer(answer('no json'), CONFIG.vocabulary), null);
  assert.equal(kindOfAnswer({ error: 'x', result: {} }, CONFIG.vocabulary), null);
});

test('the request goes to the asker with the vocabulary and measures; a failed ask leaves no kind and no row write', async () => {
  const seen = [];
  const ok = await contentKindOf(CONFIG, SEGMENTS, { seconds: 20, requestKey: 'k1', ask: async (body, key) => { seen.push([body, key]); return answer('{"content_kind":"posing"}'); } });
  assert.equal(ok.content_kind, 'posing'); assert.equal(seen[0][1], 'k1'); assert.equal(seen[0][0].job, 'do-a-task-step');
  assert.match(seen[0][0].messages[0].content, /talk, teaching, interview, posing, b_roll, other/);
  assert.match(seen[0][0].messages[1].content, /"words_per_minute":15/);
  const failed = await contentKindOf(CONFIG, SEGMENTS, { ask: async () => { throw new Error('down'); } });
  assert.equal(failed.content_kind, null); assert.equal(contentKindStatement({ identity: 'x' }, failed, 'm'), null);
  assert.equal((await contentKindOf(CONFIG, [], { ask: async () => assert.fail('no words, no ask') })).reason, 'no words');
  await assert.rejects(() => contentKindOf({ job: 'j' }, SEGMENTS, { ask: async () => null }), /needs job, vocabulary and made_by/);
});

test('the row statement merges the kind, its measures and made_by into the things facts', () => {
  const s = contentKindStatement({ identity: '1f:aa' }, { content_kind: 'talk', measures: { words: 5 } }, 'tool:x');
  assert.match(s.sql, /^update things set facts = facts \|\| \$2::jsonb/);
  const facts = JSON.parse(s.params[1]); assert.equal(facts.content_kind, 'talk'); assert.deepEqual(facts.content_kind_measures, { words: 5 }); assert.equal(facts.content_kind_made_by, 'tool:x');
});

const ROWS = { segment: { table: 'lines', id: 'id', text: 'words', start: 'start_s', end: 'end_s', media: 'media', unit: 's', id_prefix: 'line:', only_when: { fact: 'content_kind', in: ['talk', 'teaching', 'interview'] } } };
const ENTRY = { entry: { table: 'e', id: 'id', label: 'label', media: 'media_ref', extra: 'extra' }, segment: { table: 'l', id: 'id', text: 'text', start: 'start_ms', end: 'end_ms', ref: 'ref', unit: 'ms', only_when: ROWS.segment.only_when } };
const JOB = { identity: `1f:${'a'.repeat(64)}`, name: '/2026-01-01/A.MP4' };

test('only_when: a listed kind keeps its rows; another kind or none keeps none and removes earlier ones', () => {
  assert.equal(keepStatements(ROWS, JOB, [{ start: 0, end: 1, text: 'hi' }], 's', { kind: 'talk' }).length, 2);
  for (const kind of ['posing', 'b_roll', undefined, null]) {
    const s = keepStatements(ROWS, JOB, [{ start: 0, end: 1, text: 'hi' }], 's', { kind });
    assert.equal(s.length, 1); assert.match(s[0].sql, /^delete from lines where media = \$1/);
  }
  const e = keepStatements(ENTRY, JOB, [{ start: 0, end: 1, text: 'hi' }], 's', { kind: 'posing' });
  assert.ok(e.every(x => /^delete /.test(x.sql)), 'no entry and no lines are written for a kind outside the list');
  assert.equal(keepStatements(ENTRY, JOB, [{ start: 0, end: 1, text: 'hi' }], 's', { kind: 'interview' }).length, 3);
});

test('a shape with no only_when keeps for every kind, and a bad only_when is refused', () => {
  const plain = { segment: { ...ROWS.segment, only_when: undefined } };
  assert.equal(allowedBy(plain.segment, undefined), true);
  assert.equal(keepStatements(plain, JOB, [{ start: 0, end: 1, text: 'hi' }], 's').length, 2);
  assert.throws(() => keepStatements({ segment: { ...ROWS.segment, only_when: { fact: 'content_kind', in: [] } } }, JOB, [], 's'), /non-empty/);
  assert.throws(() => keepStatements({ segment: { ...ROWS.segment, only_when: { fact: 'x; drop', in: ['a'] } } }, JOB, [], 's'));
});

test('the step reaches a model only through tool:ask-a-model', () => {
  const code = readFileSync(new URL('../batch/content-kind.mjs', import.meta.url), 'utf8');
  assert.match(code, /tool:ask-a-model/); assert.doesNotMatch(code, /api\.anthropic|api\.openai|chat\/completions|fetch\(/);
  assert.ok(askBody(CONFIG, SEGMENTS, {}).messages.length === 2);
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transcribeRecordings as transcribeWithDeps } from '../batch/transcribe-an-owners-recordings.mjs';
// No run-sql settings of this computer reach the run: a home of the test's own, with none.
const transcribeRecordings = (input, deps = {}) => transcribeWithDeps(input, { home: mkdtempSync(join(tmpdir(), 'no-run-sql-settings-')), ...deps });

test('the batch judges each recording, writes the kind with its keep in one transaction, and keeps passages only for a listed kind', async () => {
  const state = mkdtempSync(join(tmpdir(), 'content-kind-'));
  const ID = n => `1f:${String(n).repeat(64).slice(0, 64)}`;
  try {
    const kinds = { [ID(1)]: 'talk', [ID(2)]: 'posing' };
    const sent = [];
    const read = async () => { throw new Error('no read'); }; read.call = async () => ({ results: [] });
    const sql = async (db, statements) => {
      if (/recording_sound' and/.test(statements[0].sql)) return { rows: [{ rows: [] }, { rows: [] }] };
      sent.push(statements); return { rows: [] };
    };
    const ask = async (body, key) => answer(JSON.stringify({ content_kind: kinds[Object.keys(kinds).find(k => `content-kind-${k.slice(3, 19)}` === key)] }));
    const keep = { o_db: { segment: { ...ROWS.segment } } };
    const result = await transcribeRecordings({ cli: 'x', state, videos_at_once: 1, keep, content_kind: CONFIG,
      jobs: [ID(1), ID(2)].map(identity => ({ identity, name: '/d/a.MP4', owner_db: 'o_db' })) },
    { skipEmbed: true, read, sql, ask, makeSound: async () => ({ read_bytes: 10, seconds: 20 }), hear: async () => ({ segments: SEGMENTS, duration: 20, seconds: 0.1 }) });
    assert.deepEqual([result.done, result.failed, result.content_kinds, result.words_not_kept_as_passages], [2, 0, { talk: 1, posing: 1 }, 1]);
    const [talk, posing] = sent;
    assert.ok(talk.some(s => /^insert into lines/.test(s.sql)) && talk.some(s => /^update things set facts/.test(s.sql)));
    assert.ok(!posing.some(s => /^insert into lines/.test(s.sql)) && posing.some(s => /^delete from lines/.test(s.sql)) && posing.some(s => /^update things set facts/.test(s.sql)));
    assert.equal(JSON.parse(talk.at(-1).params[1]).content_kind_measures.seconds, 20);
  } finally { rmSync(state, { recursive: true, force: true }); }
});
