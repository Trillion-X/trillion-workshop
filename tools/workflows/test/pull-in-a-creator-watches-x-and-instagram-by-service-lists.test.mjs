// BustaJack Golf, Dec 13 2026: workflow:keep-new-videos-from-a-public-feed failed on his X and Instagram accounts with "no feed_url",
// because watch-each-account sent every account to it. The step now routes by platform: only YouTube goes to the public-feed
// workflow; an X or Instagram account with an outlier gets a watched_lists service-lists row (research-a-creator-or-topic watch-rows.mjs).
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {correctedDefinition, correction} from '../do-work/correct-checks-read-bindings.mjs';

const before = JSON.parse(fs.readFileSync(new URL('./fixtures/pull-in-a-creator-before-watch-outliers.json', import.meta.url), 'utf8')).definition;
const outliers = correction('pull-in-a-creator-watches-creators-with-outliers');
const routing = correction('pull-in-a-creator-watches-x-and-instagram-by-service-lists');
const original = correctedDefinition(before, outliers).definition;
const fixed = correctedDefinition(original, routing).definition;
const step = (definition, id) => definition.steps.find(s => s.id === id);

test('before the correction the step never says an X or Instagram account has no feed_url (fails before)', () => {
  assert.doesNotMatch(step(original, 'watch-each-account').config.input.do, /no feed_url/);
});

test('after it, the step and its context route X and Instagram to a watched_lists row and keep YouTube on the public-feed workflow', () => {
  for (const where of ['input', 'context']) {
    const words = step(fixed, 'watch-each-account').config[where].do;
    assert.match(words, /YouTube account is watched by workflow:keep-new-videos-from-a-public-feed/);
    assert.match(words, /X or Instagram account has no feed_url/);
    assert.match(words, /watch_file/);
    assert.match(words, /never start the public-feed workflow for it/);
    assert.match(words, /switched_on true for every creator whose pull-everything answer has outliers of 1 or more/, 'the earlier outlier rule stays');
  }
});

test('only the watch-each-account words change, and applying twice changes nothing', () => {
  assert.deepEqual(fixed.edges, original.edges);
  for (const old of original.steps) if (old.id !== 'watch-each-account') assert.deepEqual(step(fixed, old.id), old);
  assert.deepEqual(step(fixed, 'watch-each-account').config.input.submit, step(original, 'watch-each-account').config.input.submit);
  assert.equal(correctedDefinition(fixed, routing).changed, false);
});
