// Media's one search answer from its places (web/src/workspace/media-search-lanes.mjs), as old trillion's one search gave it
// (src/workspace/media-screen.tsx@48caeaa747 :220-227).
import assert from 'node:assert/strict';
import test from 'node:test';
import { answerFromLanes } from '../web/src/workspace/media-search-lanes.mjs';

const SOURCE = { id: 'media', label: 'Media' };
const PICTURES = { id: 'pictures', label: 'Pictures' };
const SAID = { id: 'said', label: 'Said' };
const NAMED = { id: 'name', label: 'Name' };
const found = (identity, place, { at = 0, timed = false, said = null, score = 1 } = {}) => ({
  id: identity, identity, file: identity, title: identity, name: identity, found_in: [place.id],
  places: [{ place: place.id, label: place.label, start: at, said, score }], moments: [{ start: at, end: at, timed, said, places: [place.id] }],
  start: at, end: at, timed, said, score,
});

test('one result per file, naming every place that found it, with every moment', () => {
  const answer = answerFromLanes('forehand', [
    { place: PICTURES, source: SOURCE, found: [found('1f:a', PICTURES, { at: 12, timed: true, score: 0.31 })] },
    { place: SAID, source: SOURCE, found: [found('1f:a', SAID, { said: 'a forehand with this figure eight' })] },
    { place: NAMED, source: SOURCE, found: [found('1f:b', NAMED)] },
  ]);
  assert.deepEqual(answer.results.map(result => result.identity).sort(), ['1f:a', '1f:b']);
  const both = answer.results.find(result => result.identity === '1f:a');
  assert.deepEqual(both.found_in, ['pictures', 'said']);
  assert.equal(both.moments.length, 2);
  assert.equal(both.said, 'a forehand with this figure eight');
  assert.deepEqual(answer.places.map(place => place.id), ['pictures', 'said', 'name']);
});

test('words and names rank before a picture that only looks like them', () => {
  const answer = answerFromLanes('serve', [
    { place: PICTURES, source: SOURCE, found: [found('1f:p', PICTURES, { at: 3, timed: true, score: 0.42 })] },
    { place: NAMED, source: SOURCE, found: [found('1f:n', NAMED)] },
  ]);
  assert.deepEqual(answer.results.map(result => result.identity), ['1f:n', '1f:p']);
});

test('a place that failed is named as unavailable and the others still answer', () => {
  const answer = answerFromLanes('serve', [
    { place: PICTURES, source: SOURCE, error: new Error('The words could not be turned into a picture search.') },
    { place: SAID, source: SOURCE, found: [found('1f:s', SAID, { said: 'serve' })] },
  ]);
  assert.equal(answer.results.length, 1);
  assert.deepEqual(answer.unavailable, [{ lane: 'pictures', place: 'pictures', source: 'media', reason: 'The words could not be turned into a picture search.' }]);
});

test('a search fails only when every place failed', () => {
  assert.throws(() => answerFromLanes('serve', [
    { place: PICTURES, source: SOURCE, error: new Error('down') },
    { place: SAID, source: SOURCE, error: new Error('down too') },
  ]), /down/);
});
