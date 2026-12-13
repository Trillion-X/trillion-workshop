// workflow:pull-in-a-creator's pull-everything asked for the words of every post of a creator. The person, Dec 13 2026: "why would
// we want every fidvdoe that is bad we wan t the outliars nad by time bc they have a decay rate ... we dont ened eery fivoe tha
// twill create to much noise ... 7.5x is jus thte miimum ... there shoudl still be tiers of iloutliaers ... going to 100x".
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {correctedDefinition, correction} from '../do-work/correct-checks-read-bindings.mjs';

const original = JSON.parse(fs.readFileSync(new URL('./fixtures/pull-in-a-creator-before-outliers-only.json', import.meta.url), 'utf8')).definition;
const rule = correction('pull-in-a-creator-pulls-outliers-only');
const fixed = correctedDefinition(original, rule).definition;
const step = (definition) => definition.steps.find(s => s.id === 'pull-everything');

test('the step as it was asks for the words of every post and no outlier count (this fails on the stored recipe before the correction)', () => {
  for (const where of ['input', 'context']) {
    assert.doesNotMatch(step(original).config[where].do, /outlier/i);
    assert.deepEqual(step(original).config[where].submit.required, ['items', 'with_words', 'rows_file']);
  }
});

test('after the correction the step lists views and dates first, judges outliers at 7.5x and tiers to 100x, and pulls words for outliers only', () => {
  for (const where of ['input', 'context']) {
    const text = step(fixed).config[where].do;
    for (const phrase of ['views and date first, with no words', '7.5 times the median views of the newest 30', 'among the newest 100', '25,000 views', '7.5x, 15x, 30x, 50x or 100x and above', "each one's age", 'for the outliers only, never for every post', 'going to 100x']) assert.ok(text.includes(phrase), phrase);
    assert.deepEqual(step(fixed).config[where].submit.required, ['items', 'with_words', 'rows_file', 'outliers', 'by_tier']);
    assert.equal(step(fixed).config[where].submit.properties.outliers.type, 'integer');
    assert.equal(step(fixed).config[where].submit.properties.by_tier.type, 'object');
    assert.equal(step(fixed).config[where].submit.properties.rows_file.type, 'string');
  }
});

test('only pull-everything changes, and applying twice changes nothing', () => {
  assert.equal(rule.steps.length, 1);
  assert.deepEqual(fixed.edges, original.edges);
  assert.equal(correctedDefinition(fixed, rule).changed, false);
});
