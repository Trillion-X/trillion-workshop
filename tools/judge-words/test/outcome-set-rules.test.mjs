// tools/judge-words: a pursuit's kept outcome words become judge rows (do-work/outcome-set-rules.mjs). The row is the owner's own
// (an outcome_words row: the whole set and the words refused for each); made-up words stand in for the pursuit's here.
// The known bad case is the owner's correction of Dec 4 2026 on a hero line: "Get more power and pace from your forehand, effortlessly."
// ("three orthogonal outcomes ... never stacks a synonym").
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { judge } from '../do-work/judge-words.mjs';
import { outcomeSetRules, readOutcomeRow } from '../do-work/outcome-set-rules.mjs';

const ROW = {
  words: ['spin', 'power', 'precision'],
  synonyms_refused: { spin: ['topspin'], power: ['pace', 'speed', 'force'], precision: ['accuracy', 'control'] },
};
const line = text => [{ text, kind: 'line', path: ['lines', 0] }];
const judged = text => judge({ rules: outcomeSetRules(ROW), items: line(text) });
const rulesFound = answer => answer.findings.map(finding => finding.rule);

test('the known bad line stacks pace on power and leaves out spin and precision: both rows find it', () => {
  const answer = judged('Get more power and pace from your forehand, effortlessly.');
  assert.equal(answer.passed, false);
  assert.deepEqual(rulesFound(answer).sort(), ['outcome-set-one-word', 'outcome-set-whole']);
});

test('the whole set with its kept words passes', () => {
  const answer = judged('More spin, power and precision from your forehand, effortlessly.');
  assert.equal(answer.passed, true, JSON.stringify(answer.findings));
});

test('the whole set with a refused word beside a kept one fails the one-word row only', () => {
  const answer = judged('More spin, power and precision, with pace, from your forehand.');
  assert.deepEqual(rulesFound(answer), ['outcome-set-one-word']);
});

test('two of the three kept words is a line that does not name the whole set', () => {
  assert.deepEqual(rulesFound(judged('More spin and power from your forehand.')), ['outcome-set-whole']);
});

test('a refused word in place of a kept one is found, in any case and with punctuation around it', () => {
  assert.deepEqual(rulesFound(judged('SPIN, POWER, and (accuracy)!')).sort(), ['outcome-set-one-word', 'outcome-set-whole']);
  assert.equal(judged('Spin. Power. Precision.').passed, true);
});

test('a line that names no outcome is not judged by the set, and a word that only contains one does not count', () => {
  assert.equal(judged('Book a lesson with a coach this week.').passed, true);
  assert.equal(judged('Your forehand, uncontrolled and forceful, in a powerful rally.').passed, true);
});

test('a word kept inside a longer hyphenated word is not the outcome', () => {
  assert.equal(judged('A spin-off lesson for the weekend.').passed, true);
});

test('a row with no set, or a refused word for a word not kept, is refused by name', () => {
  assert.throws(() => readOutcomeRow({ words: ['spin'] }), /whole set/);
  assert.throws(() => readOutcomeRow({ words: ['a', 'b'], synonyms_refused: { c: ['d'] } }), /not one of the kept words/);
});

test('a set with no refused words has only the whole-set row', () => {
  assert.deepEqual(outcomeSetRules({ words: ['calm', 'focus'] }).map(rule => rule.id), ['outcome-set-whole']);
});

test('run directly it reads the row on standard input and prints the rules', () => {
  const ran = spawnSync(process.execPath, [resolve(import.meta.dirname, '../do-work/outcome-set-rules.mjs')], { input: JSON.stringify(ROW), encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout).map(rule => rule.id), ['outcome-set-whole', 'outcome-set-one-word']);
});
