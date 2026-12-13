import test from 'node:test';
import assert from 'node:assert/strict';
import { contentOf, decideParts, partsOfEdit, QUESTION } from '../do-work/decide-the-parts-a-correction-asks-for.mjs';

// The parts of a cut a correction asks to change are decided once, by a calibrated model, and named as partOfChange names them,
// so an operation can cite the row that keeps them (grade_rule:an-approved-part-changes-only-when-the-persons-words-ask-for-it).
const edit = {
  encode: { width: 1080, height: 1920, fps: '30/1' },
  spine: { segments: [
    { id: '01', kind: 'clip', source: '/media/a.mp4', in: 0, out: 3, frames: 90 },
    { id: '02', kind: 'clip', source: '/media/b.mp4', in: 0, out: 2, frames: 60 },
  ] },
  audio_graph: { narration: [
    { artifact: '/media/a.mp4', start: 0, in: 0, out: 2.5, name: 'The racket drags.' },
    { artifact: '/media/room.mp4', start: 0, in: 0, out: 5, name: 'room bridge at 0.000 s, piece 1 of 3' },
    { artifact: '/media/b.mp4', start: 3, in: 0, out: 2, name: 'So, the arm comes with the hips.' },
  ] },
  video_overlays: [{ source_path: '/media/captions.mov', start: 0 }],
};
const PROVIDERS = [{ via: 'hosted-classifier', model: 'a-small-classifier', endpoint: 'http://127.0.0.1:1/v1/systemone', needs_no_key: true, samples: 1 }];
const CALIBRATION = [
  { words: 'cut the clip after drags', part: 'span 01, 0 to 3 s of the cut', expect: true },
  { words: 'cut the clip after drags', part: 'span 02, 3 to 5 s of the cut', expect: false },
];

test('every part of the cut is offered, named as partOfChange names it, described by what plays there; a room row is not', () => {
  const parts = partsOfEdit(edit);
  assert.deepEqual(parts.map(p => p.part), ['span 01', 'span 02', 'narration 0', 'narration 2', 'overlay 0', 'span new', 'narration new']);
  assert.match(parts[0].describe, /^span 01, 0 to 3 s of the cut, picture a\.mp4, while these words are heard over it: "The racket drags\."/);
  assert.match(parts[1].describe, /"So, the arm comes with the hips\."/);
  assert.ok(!parts.some(p => /room bridge/.test(p.describe)));
});

test('one calibrated question per part; the parts the model answers yes to are the parts asked for', () => {
  const asked = [];
  const ask = request => { asked.push(request); return { answer: /span 01|narration 0/.test(request.content), accepted: true, answered_by: 'a-small-classifier', confidence: 0.9 }; };
  const result = decideParts({ words: 'cut the clip after drags', edit, calibration: CALIBRATION, providers: PROVIDERS }, ask);
  assert.deepEqual(result.parts, ['span 01', 'narration 0']);
  assert.equal(asked.length, 7);
  assert.equal(asked[0].rubric.question, QUESTION);
  assert.deepEqual(asked[0].rubric.calibration.map(c => c.expect), [true, false]);
  assert.equal(asked[0].content, contentOf('cut the clip after drags', partsOfEdit(edit)[0].describe));
  assert.deepEqual(result.asked_by, ['a-small-classifier']);
});

test('a model the verdict tool refuses decides nothing; words, both kinds of case and providers are required', () => {
  const refuses = () => { throw new Error('tool:ask-a-small-model-for-a-verdict refused: no candidate answered every calibration case correctly'); };
  assert.throws(() => decideParts({ words: 'w', edit, calibration: CALIBRATION, providers: PROVIDERS }, refuses), /no candidate answered/);
  assert.throws(() => decideParts({ words: ' ', edit, calibration: CALIBRATION, providers: PROVIDERS }), /words must be/);
  assert.throws(() => decideParts({ words: 'w', edit, calibration: [CALIBRATION[0]], providers: PROVIDERS }), /both answers/);
  assert.throws(() => decideParts({ words: 'w', edit, calibration: CALIBRATION, providers: [] }), /providers must/);
  assert.throws(() => decideParts({ words: 'w', edit: {}, calibration: CALIBRATION, providers: PROVIDERS }), /saved edit/);
});
