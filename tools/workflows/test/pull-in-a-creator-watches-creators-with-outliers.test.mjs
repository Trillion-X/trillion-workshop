// workflow:pull-in-a-creator's watch-each-account step told every pull to leave watchers unchanged. Dec 13 2026, the person's words
// (via the lead): "why would we want every fidvdoe that is bad we wan t the outliars nad by time bc they have a decay rate". New uploads of a
// creator with at least one outlier are watched, so new outliers and a format's decay show over time; a creator with 0 outliers is not.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {correctedDefinition, correction} from '../do-work/correct-checks-read-bindings.mjs';

const original = JSON.parse(fs.readFileSync(new URL('./fixtures/pull-in-a-creator-before-watch-outliers.json', import.meta.url), 'utf8')).definition;
const rule = correction('pull-in-a-creator-watches-creators-with-outliers');
const fixed = correctedDefinition(original, rule).definition;
const step = (definition, id) => definition.steps.find(s => s.id === id);

test('the recipe as it was says to leave watchers unchanged for a bounded intake and never says an outlier creator is watched (fails before the correction)', () => {
  assert.doesNotMatch(step(original, 'watch-each-account').config.input.do, /at least one outlier/);
});

test('after the correction a creator with one or more outliers is switched on and a creator with none is not, in the step and its context', () => {
  for (const where of ['input', 'context']) {
    const words = step(fixed, 'watch-each-account').config[where].do;
    assert.match(words, /switched_on true for every creator whose pull-everything answer has outliers of 1 or more/);
    assert.match(words, /0 outliers stays unwatched and switched_on is false/);
    assert.match(words, /decay/);
  }
});

test('only the watch-each-account words change, and applying twice changes nothing', () => {
  assert.deepEqual(fixed.edges, original.edges);
  for (const old of original.steps) if (old.id !== 'watch-each-account') assert.deepEqual(step(fixed, old.id), old);
  assert.deepEqual(step(fixed, 'watch-each-account').config.input.submit, step(original, 'watch-each-account').config.input.submit);
  assert.equal(correctedDefinition(fixed, rule).changed, false);
});
