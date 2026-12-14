import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportEditList } from '../export-edit-list.mjs';
import { probeLayerLengths, unsaidLayers } from '../probe-layer-lengths.mjs';

const CLI = new URL('../export-editor-timeline.mjs', import.meta.url).pathname;
const identity = `1f:${'cd'.repeat(32)}`;
const edit = (extra = {}) => ({
  encode: { width: 1080, height: 1920, fps: '30/1' },
  spine: { segments: [{ id: 'a', kind: 'clip', source: '/media/one.mp4', in: 0, out: 6, frames: 180 }] },
  audio_graph: {
    narration: [
      { artifact: '/media/said.wav', in: 0, out: 3, start: 0 },
      { artifact: 'assets/impact.mp3', artifact_identity: identity, role: 'effect', start: 2 },
    ],
  },
  video_overlays: [{ source_path: 'caption-layer/overlay.mov', start: 0, end: 6 }],
  ...extra,
});

test('only a layer that does not say how long it plays is asked about', () => {
  assert.deepEqual(unsaidLayers(edit()), [{ source: 'assets/impact.mp3', identity }]);
});

test('a layer on this computer is probed where it is, one in Files by identity is read once and probed, and the temporary file goes', () => {
  const read = [], probed = [];
  const lengths = probeLayerLengths(edit(), {
    readSmall: id => { read.push(id); return Buffer.from('bytes'); },
    probe: file => { probed.push(file); return 1.25; },
    exists: () => false,
  });
  assert.deepEqual(lengths, { 'assets/impact.mp3': { duration: 1.25 } });
  assert.deepEqual(read, [identity]);
  assert.equal(probed.length, 1);
  assert.match(probed[0], /layer-length-.*1f-cdcd/);
});

test('a layer whose file cannot be read stays unknown, never guessed', () => {
  assert.deepEqual(probeLayerLengths(edit(), { readSmall: () => { throw new Error('refused'); }, probe: () => 3, exists: () => false }), {});
  assert.deepEqual(probeLayerLengths(edit(), { readSmall: () => Buffer.from('x'), probe: () => null, exists: () => false }), {});
});

test('an overlay that says when it ends plays until then and is placed with no probe', () => {
  const { support } = exportEditList({ title: 'cut', edl: edit(), format: 'otio', sourceMetadata: { 'assets/impact.mp3': { duration: 1 } } });
  assert.equal(support.layers.overlays, 1);
  assert.equal(support.limitations.some(item => item.code === 'layer-length-unknown'), false);
});

test('the command probes a sound on this computer so no caller hands in its length', () => {
  const folder = mkdtempSync(join(tmpdir(), 'probe-layer-'));
  try {
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=2', join(folder, 'impact.wav')]);
    writeFileSync(join(folder, 'edit.json'), JSON.stringify(edit({ audio_graph: { narration: [{ artifact: 'impact.wav', role: 'effect', start: 1 }] } })));
    const out = join(folder, 'edit.otio');
    const ran = JSON.parse(execFileSync(process.execPath, [CLI, '--edit', join(folder, 'edit.json'), '--title', 'cut', '--output', out, '--format', 'otio'], { encoding: 'utf8' }).trim().split('\n').at(-1));
    assert.equal(ran.result.limitations.some(item => item.code === 'layer-length-unknown'), false);
    const otio = JSON.parse(readFileSync(out, 'utf8'));
    const audio = otio.tracks.children.filter(track => track.kind === 'Audio');
    assert.equal(audio.length, 1);
    assert.equal(audio[0].children.at(-1).source_range.duration.value, 60);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
