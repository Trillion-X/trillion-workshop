// tools/read-silently-mouthed-words-from-headphone-motion/test/read-silently-mouthed-words.test.mjs
//
// The recognizer on real silently mouthed takes (test/fixtures/real-takes.json: AirPods Pro 3, two sessions, 3 sentences
// and nothing said), its filter against scipy's numbers, its refusals, and a model kept as JSON reading the same.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { butterHighpass2, dtw, resolveOptions } from '../do-work/motion-words.mjs';
import { readSilentlyMouthedWords } from '../do-work/read-silently-mouthed-words.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/real-takes.json', import.meta.url), 'utf8'));
const s2 = fixture.takes.filter((t) => t.session === 's2');
const s3 = fixture.takes.filter((t) => t.session === 's3');

test('the high pass is scipy.signal.butter(2, 1, "highpass", fs=50)', () => {
  const { b, a } = butterHighpass2(1, 50);
  const scipy = { b: [0.9149691441130827, -1.8299382882261654, 0.9149691441130827], a: [1, -1.8226949251963085, 0.837181651256023] }; // scipy 1.x, read Dec 16 2026
  b.forEach((v, i) => assert.ok(Math.abs(v - scipy.b[i]) < 1e-12, `b[${i}] ${v}`));
  a.forEach((v, i) => assert.ok(Math.abs(v - scipy.a[i]) < 1e-12, `a[${i}] ${v}`));
});

test('DTW is 0 for the same take, smaller for a stretched copy than for a different shape, and symmetric', () => {
  const C = 1;
  const wave = Float32Array.from({ length: 40 }, (_, i) => Math.sin(i / 4));
  const stretched = Float32Array.from({ length: 40 }, (_, i) => Math.sin(Math.min(39, i * 1.1) / 4));
  const other = Float32Array.from({ length: 40 }, (_, i) => (i % 10 < 5 ? 1 : -1));
  assert.equal(dtw(wave, 40, wave, 40, C, 4), 0);
  assert.ok(dtw(wave, 40, stretched, 40, C, 4) < dtw(wave, 40, other, 40, C, 4));
  assert.equal(dtw(wave, 40, other, 40, C, 4), dtw(other, 40, wave, 40, C, 4));
});

test('trained on one session, it reads the other session of real takes right at least 11 times in 12', () => {
  const { model, takes_per_label } = readSilentlyMouthedWords({ do: 'train', takes: s2, words: fixture.words });
  assert.deepEqual(takes_per_label, { help: 3, none: 3, text_mom: 3, volume_up: 3 });
  const { readings } = readSilentlyMouthedWords({ do: 'read', model, takes: s3 });
  const right = readings.filter((r, i) => r.label === s3[i].label).length;
  assert.ok(right >= 11, `${right} of 12 right`);
  const said = readings.find((r, i) => s3[i].label === 'text_mom' && r.label === 'text_mom');
  assert.equal(said.words, fixture.words.text_mom, 'a label reads as the sentence it stands for');
  for (const r of readings.filter((x) => x.label === 'none')) {
    assert.equal(r.words, '');
    assert.equal(r.accepted, false, 'nothing said is never acted on');
  }
});

test('a take with no movement is not read as words', () => {
  const { model } = readSilentlyMouthedWords({ do: 'train', takes: fixture.takes, words: fixture.words });
  const still = { samples: Array.from({ length: 100 }, (_, i) => ({ t: i / 50, rr: [0, 0, 0], ua: [0, 0, 0] })) };
  const [reading] = readSilentlyMouthedWords({ do: 'read', model, takes: [still] }).readings;
  assert.equal(reading.accepted, false);
});

test('a kept model reads exactly as the model that was trained', () => {
  const { model } = readSilentlyMouthedWords({ do: 'train', takes: s2, words: fixture.words });
  const kept = JSON.parse(JSON.stringify(model));
  const first = readSilentlyMouthedWords({ do: 'read', model, takes: s3 }).readings;
  const again = readSilentlyMouthedWords({ do: 'read', model: kept, takes: s3 }).readings;
  assert.deepEqual(again.map((r) => r.label), first.map((r) => r.label));
  again.forEach((r, i) => assert.ok(Math.abs(r.confidence - first[i].confidence) < 1e-6));
});

test('measure leaves one session out, says chance, and finds the signal real with shuffled labels', () => {
  const m = readSilentlyMouthedWords({ do: 'measure', takes: fixture.takes, shuffles: 19 });
  assert.equal(m.protocol, 'session');
  assert.equal(m.takes, 24);
  assert.equal(m.chance, 0.25);
  assert.ok(m.accuracy >= 0.9, `accuracy ${m.accuracy}`);
  assert.deepEqual(Object.keys(m.per_session).sort(), ['s2', 's3']);
  assert.equal(m.coverage.length, 7);
  for (const c of m.coverage) assert.equal(c.nothing_fired, 0, `nothing said fired at bar ${c.bar}`);
  assert.equal(m.signal.shuffles, 19);
  assert.ok(m.signal.p_value <= 0.05, `p ${m.signal.p_value}`);
  assert.ok(m.signal.shuffled_accuracy_max < m.accuracy);
});

test('one session is measured by leaving one take out', () => {
  const m = readSilentlyMouthedWords({ do: 'measure', takes: s2, shuffles: 0 });
  assert.equal(m.protocol, 'take');
  assert.equal(m.signal, undefined);
  assert.equal(m.per_session, undefined);
});

test('each wrong request is refused with what to give instead', () => {
  assert.throws(() => readSilentlyMouthedWords({}), /do is train, read or measure/);
  assert.throws(() => readSilentlyMouthedWords({ do: 'read', takes: s3 }), /read needs a model/);
  assert.throws(() => readSilentlyMouthedWords({ do: 'train', takes: s2.filter((t) => t.label === 'help') }), /at least 2 labels/);
  assert.throws(() => readSilentlyMouthedWords({ do: 'train', takes: [{ samples: s2[0].samples }, s2[1]] }), /has no label/);
  assert.throws(() => readSilentlyMouthedWords({ do: 'train', sessions: [{ clips: [] }] }), /not an ss-dataset v1 session/);
  assert.throws(() => readSilentlyMouthedWords({ do: 'measure', takes: s2, protocol: 'session' }), /at least 2 sessions/);
  assert.throws(() => resolveOptions({ speed: 2 }), /options.speed is not an option/);
  const long = { label: 'none', samples: [{ t: 0, rr: [0, 0, 0], ua: [0, 0, 0] }, { t: 61, rr: [0, 0, 0], ua: [0, 0, 0] }] };
  assert.throws(() => readSilentlyMouthedWords({ do: 'train', takes: [long, s2[0]] }), /at most 60 s/);
});

test('sessions as silent-speech records them are taken with their sentences as words', () => {
  const session = (name) => ({
    format: 'ss-dataset', v: 1, session: name, device: { loc: 'left' },
    classes: [{ id: 'help', sentence: 'I need help right now' }, { id: 'none', sentence: '(still)' }],
    clips: fixture.takes.filter((t) => t.session === name && (t.label === 'help' || t.label === 'none')).map((t, i) => ({ id: `${name}-${i}`, label: t.label, samples: t.samples })),
  });
  const { model } = readSilentlyMouthedWords({ do: 'train', sessions: [session('s2')] });
  assert.deepEqual(model.words, { help: 'I need help right now' });
  const m = readSilentlyMouthedWords({ do: 'measure', sessions: [session('s2'), session('s3')], shuffles: 0, exclude: ['s3-0'] });
  assert.equal(m.takes, 11);
});
