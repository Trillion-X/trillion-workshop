import test from 'node:test';
import assert from 'node:assert/strict';
import { checkHeardSegments } from '../batch/check-heard-segments.mjs';
const segment = { start: 0.25, end: 1.5, text: ' hello ', words: [{word:' hello', start:0.25, end:1.5, probability:0.8, bounded:true}] };
test('empty and whitespace-only hearing never authorizes a replacement', () => {
  for (const segments of [[], [{...segment,text:'  '}]]) assert.throws(() => checkHeardSegments({segments}), /no spoken segments/);
});
test('explicitly incomplete results and absent arrays are refused', () => {
  for (const heard of [{heard_whole:false,segments:[segment]}, {}, null]) assert.throws(() => checkHeardSegments(heard), /Incomplete hearing result/);
});
test('invalid segment timings cannot be written', () => {
  for (const bad of [{start:NaN},{start:-1},{end:0},{end:0.25},{end:'1.5'}]) assert.throws(() => checkHeardSegments({segments:[{...segment,...bad}]}), /segment timing/);
});
test('word timing is required by the owner shape and malformed lexical words are not silently dropped', () => {
  assert.throws(() => checkHeardSegments({segments:[{...segment,words:[]}]}, true), /no timed words/);
  for (const word of [{word:'hello',start:NaN,end:1},{word:'hello',start:2,end:1}]) assert.throws(() => checkHeardSegments({segments:[{...segment,words:[word]}]}, true), /word timing/);
});
test('the existing segment-only shape remains usable', () => {
  assert.deepEqual(checkHeardSegments({segments:[{...segment,words:undefined}]}), [{start:0.25,end:1.5,text:'hello',words:[]}]);
});
test('valid measured word times and annotations are retained, blank tokens ignored', () => {
  const words = [...segment.words, {word:' ', start:1.5,end:1.5}];
  assert.deepEqual(checkHeardSegments({segments:[{...segment,words}]},true), [{start:0.25,end:1.5,text:'hello',words:[{text:'hello',start:0.25,end:1.5,probability:0.8,bounded:true}]}]);
});
