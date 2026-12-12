import test from 'node:test';
import assert from 'node:assert/strict';
import { checkHeardSegments } from '../batch/check-heard-segments.mjs';
const segment = { start: 0.25, end: 1.5, text: ' hello ', words: [{word:' hello', start:0.25, end:1.5, probability:0.8, bounded:true}] };
test('empty and whitespace-only hearing never authorizes a replacement', () => {
  for (const segments of [[], [{...segment,text:'  ',words:[]}]]) assert.throws(() => checkHeardSegments({duration:2,segments}), /no spoken segments/);
});
test('explicitly incomplete results and absent arrays are refused', () => {
  for (const heard of [{heard_whole:false,duration:2,segments:[segment]}, {heard_whole:null,duration:2,segments:[segment]}, {heard_whole:'true',duration:2,segments:[segment]}, {}, null]) assert.throws(() => checkHeardSegments(heard), /Incomplete hearing result/);
});
test('invalid segment timings cannot be written', () => {
  for (const bad of [{start:NaN},{start:-1},{end:0},{end:0.25},{end:'1.5'}]) assert.throws(() => checkHeardSegments({duration:2,segments:[{...segment,...bad}]}), /segment timing/);
});
test('word timing is required by the owner shape and malformed lexical words are not silently dropped', () => {
  assert.throws(() => checkHeardSegments({duration:2,segments:[{...segment,words:[]}]}, true), /no timed words/);
  for (const word of [{word:'hello',start:NaN,end:1},{word:'hello',start:2,end:1}]) assert.throws(() => checkHeardSegments({duration:2,segments:[{...segment,words:[word]}]}, true), /word timing/);
});
test('the existing segment-only shape remains usable', () => {
  assert.deepEqual(checkHeardSegments({duration:2,segments:[{...segment,words:undefined}]}), [{start:0.25,end:1.5,text:'hello',words:[]}]);
});
test('valid measured word times and annotations are retained, blank tokens ignored', () => {
  const words = [...segment.words, {word:' ', start:1.5,end:1.5}];
  assert.deepEqual(checkHeardSegments({duration:2,segments:[{...segment,words}]},true), [{start:0.25,end:1.5,text:'hello',words:[{text:'hello',start:0.25,end:1.5,probability:0.8,bounded:true}]}]);
});
test('words must be contained by the measured segment, even when the owner does not require words', () => {
  for (const requireWords of [true, false]) {
    for (const [start, end] of [[0, 0.5], [1, 2], [100, 101]]) {
      assert.throws(() => checkHeardSegments({duration:2,segments:[{...segment,words:[{word:'hello',start,end}]}]}, requireWords), /outside.*segment/);
    }
  }
});
test('offset and overlapping words retain measured times within the segment', () => {
  const words = [{word:'hello',start:100,end:101.5},{word:'world',start:101,end:101.25}];
  const segments = checkHeardSegments({duration:101.5,segments:[{start:100,end:101.5,text:'hello world',words}]},true);
  assert.deepEqual(segments[0].words.map(({start,end})=>[start,end]), [[100,101.5],[101,101.25]]);
});

test('partial ranged hearing cannot replace the whole recording', () => {
  assert.throws(() => checkHeardSegments({range:[0,2],duration:2,segments:[segment]}), /Incomplete hearing/);
});
test('the actual hearing duration bounds the segment without using video duration', () => {
  for (const duration of [undefined,null,0,-1,NaN,Infinity,'2']) assert.throws(() => checkHeardSegments({duration,segments:[segment]}), /Invalid measured hearing duration/);
  assert.throws(() => checkHeardSegments({duration:1,segments:[segment]}), /exceeds measured hearing duration/);
  assert.equal(checkHeardSegments({duration:1.5,segments:[segment]},true).length,1);
});

test('missing measured duration cannot authorize replacement even with nonempty timed words', () => {
  assert.throws(() => checkHeardSegments({segments:[segment]},true), /Invalid measured hearing duration/);
});
test('required measured words must account for the segment text, without changing its measured tokens', () => {
  assert.throws(() => checkHeardSegments({duration:2,segments:[{...segment,text:'hello world'}]},true), /timed words do not account/);
  const words = [{word:' hello ',start:0.25,end:1},{word:' world',start:1,end:1.5}];
  const result = checkHeardSegments({duration:2,segments:[{...segment,text:' hello  world ',words}]},true);
  assert.equal(result[0].text,'hello  world');
  assert.deepEqual(result[0].words.map(w=>w.text),['hello','world']);
});

test('blank segment text cannot silently discard measured lexical words or malformed word data', () => {
  const kept = {...segment, start:1.5, end:2, text:'kept', words:[{word:'kept',start:1.5,end:2}]};
  for (const requireWords of [false,true]) {
    for (const words of [[{word:'lost',start:0.25,end:1}], [{word:5}], [null], {}]) {
      assert.throws(() => checkHeardSegments({duration:2,segments:[{...segment,text:' ',words},kept]},requireWords), /unaccounted word data/);
    }
    const blank = {...segment,text:' ',words:[{word:' ',start:0.25,end:1.5}]};
    assert.equal(checkHeardSegments({duration:2,segments:[blank,kept]},requireWords).length,1);
  }
});
