// tools/page-critic/do-work/judge-words.mjs: the write-time judge of page words. A measured text rule decides words on
// their own with the same comparison the rendered-page judge uses; a rule that needs layout or a model is named, never
// passed; a rule that misses a known case is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeWords, lineValues, measuredFails, contentWordsAndPairs } from '../do-work/judge-words.mjs';

const LINES = { kind: 'text-lines', scopes: ['main'], most_words: 400, joining_words: ['or', 'and', 'but'] };
const COLON = { id: 'colon', reads: LINES, state: 'The words "{text}".', says: '"{text}" has a colon reveal',
  fails_when: [{ value: 'text', op: 'matches', than: '(^|[.!?]\\s+)\\s*([^\\s:.!?]+\\s+){0,5}[^\\s:.!?]+:\\s+[^\\s"]' }],
  calibration: [{ values: { text: 'The result: a serve that lands.' }, expect: true }, { values: { text: 'The toss decides where it lands.' }, expect: false }] };
const NAME = { id: 'name', reads: LINES, state: '{text}', says: '"{text}" names me in the third person', fails_when: [{ value: 'text', op: 'matches', than: '\\bDana\\b' }],
  calibration: [{ values: { text: 'Two calls a month with Dana.' }, expect: true }, { values: { text: 'Two calls a month with me.' }, expect: false }] };
const JOINING = { id: 'joining', reads: { ...LINES, most_words: 30 }, state: '{text}', says: '"{text}" is a fragment',
  fails_when: [[{ value: 'opens_with_joining_word', op: 'eq', than: true }, { value: 'sentence', op: 'eq', than: false }]],
  calibration: [{ values: { opens_with_joining_word: true, sentence: false }, expect: true }, { values: { opens_with_joining_word: true, sentence: true }, expect: false }] };
const LABEL = { id: 'label', reads: LINES, state: '{text}', says: 'label', fails_when: [[{ value: 'next_to_heading', op: 'ne', than: 'none' }, { value: 'sentence', op: 'eq', than: false }]],
  calibration: [{ values: { next_to_heading: 'above a heading', sentence: false }, expect: true }, { values: { next_to_heading: 'none', sentence: false }, expect: false }] };
const MODEL = { id: 'model', reads: LINES, state: '{text}', says: 'x', question: 'Was the thing introduced?' };
const WRONG = { ...NAME, id: 'wrong', calibration: [{ values: { text: 'with me' }, expect: true }, { values: { text: 'with Dana' }, expect: false }] };
const BOXES = { id: 'boxes', reads: { kind: 'boxes' }, fails_when: [{ value: 'a', op: 'lt', than: 1 }] };
const UNKNOWN_OP = { ...NAME, id: 'unknown-op', fails_when: [{ value: 'text', op: 'sounds_like', than: 'x' }] };

test('words that break a measured text rule are findings at write time, and kept words are not', () => {
  const report = judgeWords({ lines: ['Included: Storage for your files.', 'Two 1-hour calls a month with Dana.', 'and the same AIs on your phone', 'I keep every file you give me.'], rubrics: [COLON, NAME, JOINING] });
  assert.deepEqual(report.findings.map(finding => [finding.rubric, finding.line]), [['colon', 0], ['name', 1], ['joining', 2]]);
  assert.deepEqual(report.refused, []);
  assert.equal(report.findings[0].says, '"Included: Storage for your files." has a colon reveal');
});

test('a rule that needs the rendered page or a model is named, never passed; a miscalibrated rule is refused', () => {
  const report = judgeWords({ lines: ['with Dana'], rubrics: [LABEL, MODEL, WRONG, BOXES, UNKNOWN_OP] });
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.verdicts, []);
  assert.deepEqual(report.needs_the_page.map(entry => entry.rubric), ['label', 'boxes']);
  assert.match(report.needs_the_page[0].why, /next_to_heading/);
  assert.deepEqual(report.needs_a_model.map(entry => entry.rubric), ['model']);
  assert.deepEqual(report.refused.map(entry => entry.rubric), ['wrong', 'unknown-op']);
  assert.match(report.refused[1].why, /fails_when op must be one of/);
});

test('a line carries the words its writer says were shown before it', () => {
  const before = { id: 'before', reads: LINES, state: '{text} after {before}', says: 'x', fails_when: [{ value: 'before', op: 'matches', than: '^$' }],
    calibration: [{ values: { before: '' }, expect: true }, { values: { before: 'Keep your files in one folder.' }, expect: false }] };
  const report = judgeWords({ lines: [{ text: 'Point it at the folder once.', before: 'Keep your files in one folder.' }, { text: 'Point it at the folder once.' }], rubrics: [before] });
  assert.deepEqual(report.findings.map(finding => finding.line), [1]);
});

test('lineValues reads only the words', () => {
  assert.deepEqual(lineValues('  THE   CATALOG ', ['and']), { text: 'THE CATALOG', words: 2, sentence: false, capitals: true, ends_with_ellipsis: false, opens_with_joining_word: false });
  assert.equal(lineValues('and 425 more workflows', ['and']).opens_with_joining_word, true);
  assert.equal(lineValues('along with…', []).ends_with_ellipsis, true);
});

test('a complete line keeps a material clause after its first 200 characters', () => {
  const text = 'I read the video you send and give you a change to practise, then review another video as you put it into your game. You can ask a question when a movement feels unclear, and I explain what to try on the next ball. Dana answers every question himself.';
  assert.ok(text.indexOf('Dana') > 200);
  assert.equal(lineValues(text, []).text, text);
  const report = judgeWords({ lines: [text], rubrics: [NAME] });
  assert.equal(report.findings.length, 1, 'the actual third-person claim beyond character 200 is still judged');
  assert.equal(report.findings[0].state, text, 'the evidence retains the whole shown line');
});

test('a size comparison holds only between numbers, so a value the page did not give never fails a rule', () => {
  const gap = { fails_when: [{ value: 'gap_below', op: 'lt', than: 28 }] };
  assert.equal(measuredFails(gap, { gap_below: 16 }), true);
  assert.equal(measuredFails(gap, { gap_below: null }), false);
  assert.equal(measuredFails({ fails_when: [{ value: 'size', op: 'ge', than_value: 'h1' }] }, { size: 64, h1: 64 }), true);
  assert.equal(measuredFails({ fails_when: [{ value: 'tag', op: 'in', than: ['p', 'li'] }] }, { tag: 'li' }), true);
});

test('a claim with none of the buyer words fails, and the buyer words are made from the phrases the caller hands in', () => {
  const slots = { desire: { phrases: [{ words: 'How to get more power from my forehand?' }] }, pain: { phrases: [{ words: 'My arm feels tight when I swing' }] } };
  const common = { common_words: ['how', 'get', 'more', 'from', 'when', 'feels'] };
  const words = contentWordsAndPairs(slots, common);
  assert.ok(words.includes('power') && words.includes('forehand') && words.includes('power forehand'), words.join(','));
  assert.ok(!words.includes('how') && !words.includes('my'));
  assert.deepEqual(contentWordsAndPairs({ complete: true, audience: 'players', slots }, common), words, 'the reader\'s whole answer gives the same words');
  assert.deepEqual(contentWordsAndPairs({ output: { complete: false, slots } }, common), [], 'an answer that is not complete gives no words');
  const claim = { id: 'claim', reads: { ...LINES, include_headings: true, headings: 'h1' }, state: '{text}', says: '"{text}" uses none of the buyer words',
    given: { buyer_words: { derive: 'content-words-and-pairs', common_words: ['how', 'get', 'more', 'from', 'when', 'feels'] } },
    fails_when: [{ value: 'text', op: 'contains_none_of', than_value: 'buyer_words' }],
    calibration: [{ values: { text: 'Unlock elastic recoil', buyer_words: ['power', 'forehand'] }, expect: true }, { values: { text: 'More power in your forehand', buyer_words: ['power', 'forehand'] }, expect: false }] };
  const report = judgeWords({ lines: ['Unlock elastic recoil.', 'Get more power from your forehand.'], rubrics: [claim], given: { buyer_words: slots } });
  assert.deepEqual(report.findings.map(finding => finding.line), [0]);
  const missing = judgeWords({ lines: ['Unlock elastic recoil.'], rubrics: [claim] });
  assert.deepEqual(missing.findings, []);
  assert.match(missing.refused[0].why, /did not hand in buyer_words/);
});
