import test from 'node:test';
import assert from 'node:assert/strict';
import { layersOf, roleOf } from '../edit-layers.mjs';

const edl = {
  encode: { width: 1080, height: 1920, fps: '30/1' },
  audio_graph: {
    music_bed: { artifact: '/bed.wav', trim: [0, 10], volume: 0.3 },
    narration: [
      { artifact: '/voice.wav', role: 'voice', start: 0, in: 0, out: 2 },
      { artifact: '/whoosh.wav', role: 'effect', start: 3, in: 0, out: 0.5 },
      { artifact: '/room.wav', start: 4, in: 0, out: 1 },
    ],
  },
};

test('every sound placement carries its role; an old music_bed is the placement with role music; a row with none is unknown and named', () => {
  const layers = layersOf(edl, { elapsed: 10 });
  assert.equal(layers.music.role, 'music');
  assert.deepEqual(layers.narration.map(layer => [layer.index, layer.role]), [[0, 'voice'], [1, 'effect'], [2, 'unknown']]);
  assert.deepEqual(layers.unknown_role, [2]);
});

test('the quiet background between lines is read by its plain name, from an old edit that says room or a row laid from a recording with no role (Dec 9 2026)', () => {
  const background = { ...edl, audio_graph: { narration: [
    { artifact: '/rec.wav', role: 'quiet-background-between-lines', start: 0, in: 0, out: 1 },
    { artifact: '/rec.wav', role: 'room', start: 1, in: 1, out: 2 },
    { artifact: '/rec.wav', start: 2, in: 2, out: 3, ambient_from: { identity: '1f:rec', in: 2, out: 3 } },
  ] } };
  const layers = layersOf(background, { elapsed: 10 });
  assert.deepEqual(layers.narration.map(layer => layer.role), ['quiet-background-between-lines', 'quiet-background-between-lines', 'quiet-background-between-lines']);
  assert.deepEqual(layers.unknown_role, []);
  assert.equal(roleOf({ role: 'effect' }), 'effect');
  assert.equal(roleOf({}), null);
});

test('an edit whose placements all name their role lists none as unknown', () => {
  const named = { ...edl, audio_graph: { narration: edl.audio_graph.narration.slice(0, 2) } };
  const layers = layersOf(named, { elapsed: 10 });
  assert.equal(layers.music, null);
  assert.deepEqual(layers.unknown_role, []);
});
