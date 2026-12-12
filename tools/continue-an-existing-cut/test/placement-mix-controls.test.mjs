import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEditOperations, identityOfFile, refuseWhatThePersonDidNotAsk } from '../do-work/prepare-revision.mjs';
import { layersOf } from '../../media-composition/do-work/edit-layers.mjs';

const RATE = 48000;
const WORKSHOP = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const COMPOSITOR = join(WORKSHOP, 'tools/media-composition/do-work/video-compose.mjs');

function wave(folder, name, seconds, sample) {
  const count = Math.round(seconds * RATE), raw = Buffer.alloc(count * 2), head = Buffer.alloc(44);
  for (let i = 0; i < count; i++) raw.writeInt16LE(Math.round(32767 * sample(i / RATE)), i * 2);
  head.write('RIFF', 0); head.writeUInt32LE(36 + raw.length, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24); head.writeUInt32LE(RATE * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(raw.length, 40);
  const file = join(folder, name); writeFileSync(file, Buffer.concat([head, raw]));
  return { file, identity: identityOfFile(file) };
}

function fixture(t) {
  const keep = process.env.WS4_MUSIC_EVIDENCE;
  const parent = keep ? resolve(keep) : tmpdir(); mkdirSync(parent, { recursive: true });
  const folder = mkdtempSync(join(parent, 'placement-mix-'));
  if (!keep) t.after(() => rmSync(folder, { recursive: true, force: true }));
  const voice = wave(folder, 'voice.wav', 4, s => ((s >= 1 && s < 2) || (s >= 3 && s < 3.5)) ? 0.16 * Math.sin(2 * Math.PI * 700 * s) : 0);
  const music = wave(folder, 'music.wav', 4, s => 0.1 * Math.sin(2 * Math.PI * 200 * s));
  const effect = wave(folder, 'effect.wav', 0.2, s => 0.08 * Math.sin(2 * Math.PI * 1300 * s));
  const base = { encode: { width: 64, height: 112, fps: '30/1' }, sound_only: true, sound_seconds: 4,
    spine: { segments: [] }, audio_graph: { narration: [{ role: 'voice', artifact: voice.file, artifact_identity: voice.identity,
      start: 0, in: 0, out: 4, name: 'Synthetic voice-frequency marker with natural gaps.' }] } };
  const musicOp = { op: 'add-placement', role: 'music', artifact: music.file, artifact_identity: music.identity,
    start: 0, in: 0, out: 4, volume: 0.25, why: 'Exercise music placement with a synthetic tone only.' };
  const effectOp = { op: 'add-placement', role: 'effect', artifact: effect.file, artifact_identity: effect.identity,
    start: 2.5, in: 0, out: 0.2, volume: 0.5, why: 'Exercise an effect cue with a synthetic tone only.' };
  return { folder, base, musicOp, effectOp };
}

function render(f, name, edl) {
  const file = join(f.folder, `${name}.edl.json`), out = join(f.folder, `${name}.flac`), workdir = join(f.folder, `${name}-work`);
  writeFileSync(file, JSON.stringify(edl, null, 2) + '\n'); mkdirSync(workdir);
  const run = spawnSync(process.execPath, [COMPOSITOR, '--edl', file, '--out', out, '--workdir', workdir],
    { cwd: f.folder, encoding: 'utf8', timeout: 60000 });
  writeFileSync(join(f.folder, `${name}.stdout.txt`), run.stdout ?? '');
  writeFileSync(join(f.folder, `${name}.stderr.txt`), run.stderr ?? '');
  assert.equal(run.status, 0, `${name}: ${run.error?.message ?? run.stderr?.slice(-2000)}`);
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-map', '0:a:0', '-ac', '1', '-ar', String(RATE), '-c:a', 'pcm_f32le', '-f', 'f32le', '-']);
  assert.equal(pcm.length / 4, 4 * RATE, 'the final mix keeps the exact requested duration');
  return pcm;
}

function amplitude(pcm, hz, from, to) {
  let sin = 0, cos = 0, count = 0;
  for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i++) {
    const x = pcm.readFloatLE(i * 4), angle = 2 * Math.PI * hz * i / RATE;
    sin += x * Math.sin(angle); cos += x * Math.cos(angle); count++;
  }
  return 2 * Math.hypot(sin, cos) / count;
}

function rms(pcm, from, to) {
  let sum = 0, count = 0;
  for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i++) { sum += pcm.readFloatLE(i * 4) ** 2; count++; }
  return Math.sqrt(sum / count);
}

test('add-placement keeps duck and fade controls without changing prior speech rows or the permission guard', t => {
  const f = fixture(t), before = structuredClone(f.base);
  const ops = [{ ...f.musicOp, duck: true, fade_in: 0.25, fade_out: 0.5 }, { ...f.effectOp, duck: false, fade_in: 0, fade_out: 0 }];
  const applied = applyEditOperations(f.base, ops), rows = applied.edl.audio_graph.narration;
  assert.deepEqual(f.base, before);
  assert.deepEqual(rows[0], before.audio_graph.narration[0]);
  assert.deepEqual(applied.carried_over.narration.map(r => r.narration), [0]);
  assert.deepEqual(rows.slice(1).map(({ duck, fade_in, fade_out }) => ({ duck, fade_in, fade_out })),
    [{ duck: true, fade_in: 0.25, fade_out: 0.5 }, { duck: false, fade_in: 0, fade_out: 0 }]);
  const layers = layersOf(applied.edl, { elapsed: 4 }).narration;
  assert.deepEqual(layers.map(l => [l.role, l.start_frame, l.end_frame]), [['voice', 0, 120], ['music', 0, 120], ['effect', 75, 81]]);
  assert.throws(() => refuseWhatThePersonDidNotAsk(undefined, ops, applied.changes), /operations.said must be/);
});

test('add-placement refuses invalid duck or fade values and still pins exact input bytes', t => {
  const f = fixture(t);
  for (const duck of ['true', 1, null, {}, { threshold: 0.1 }]) {
    assert.throws(() => applyEditOperations(f.base, [{ ...f.musicOp, duck }]), /duck must be true or false/);
  }
  for (const key of ['fade_in', 'fade_out']) for (const value of [-1, Infinity, NaN, '1', null]) {
    assert.throws(() => applyEditOperations(f.base, [{ ...f.musicOp, [key]: value }]), new RegExp(`${key} must be`));
  }
  assert.throws(() => applyEditOperations(f.base, [{ ...f.musicOp, duck: true, artifact_identity: `1f:${'a'.repeat(64)}` }]), /not the file its identity names/);
});

test('duck false and zero fades render exactly the same samples as omitted controls', t => {
  const f = fixture(t), plain = applyEditOperations(f.base, [f.musicOp, f.effectOp]);
  const off = applyEditOperations(f.base, [{ ...f.musicOp, duck: false, fade_in: 0, fade_out: 0 }, f.effectOp]);
  const a = render(f, 'omitted', plain.edl), b = render(f, 'off', off.edl);
  assert.deepEqual(b, a);
  assert.ok(amplitude(b, 200, 3.7, 3.9) > 0.024, 'the uncompressed music reaches its final tail');
});

test('ducking preserves the final faded music tail, speech amplitude, gaps and effect timing', t => {
  const f = fixture(t), before = structuredClone(f.base.audio_graph.narration[0]);
  const { edl } = applyEditOperations(f.base, [{ ...f.musicOp, duck: true, fade_in: 0.25, fade_out: 0.25 }, f.effectOp]);
  assert.deepEqual(edl.audio_graph.narration[0], before);
  const pcm = render(f, 'ducked', edl), m = {
    music_gap: amplitude(pcm, 200, 0.4, 0.8), music_under_voice: amplitude(pcm, 200, 1.3, 1.7),
    music_start: amplitude(pcm, 200, 0.01, 0.05), music_end: amplitude(pcm, 200, 3.95, 3.99),
    voice: amplitude(pcm, 700, 1.3, 1.7), voice_gap: amplitude(pcm, 700, 2.2, 2.4), voice_after: amplitude(pcm, 700, 3.7, 3.9),
    effect: amplitude(pcm, 1300, 2.52, 2.68), effect_before: amplitude(pcm, 1300, 2.25, 2.4), effect_after: amplitude(pcm, 1300, 2.8, 2.9),
  };
  assert.ok(m.music_gap > 0.024 && m.music_gap < 0.026);
  assert.ok(m.music_under_voice > 0 && m.music_under_voice < m.music_gap * 0.3);
  assert.ok(m.music_start > 0.001 && m.music_start < m.music_gap * 0.3);
  assert.ok(m.music_end > 0.001 && m.music_end < m.music_gap * 0.3, 'a fade must reach the final music tail, not silently truncate it');
  assert.ok(Math.abs(m.voice - 0.16) < 0.001);
  assert.ok(m.voice_gap < 0.001 && m.voice_after < 0.001);
  assert.ok(m.effect > 0.039 && m.effect_before < 0.001 && m.effect_after < 0.001);
  t.diagnostic(JSON.stringify(m));
});

test('multiple ducked cues keep their own bounds, long fades clamp, and padding leaves silence after the last cue', t => {
  const f = fixture(t); f.base.audio_graph.narration[0].out = 2;
  const before = structuredClone(f.base.audio_graph.narration[0]);
  const second = wave(f.folder, 'second-music.wav', 0.7, s => 0.1 * Math.sin(2 * Math.PI * 500 * s));
  const { edl } = applyEditOperations(f.base, [
    { ...f.musicOp, out: 0.8, duck: true, fade_in: 10, fade_out: 10 },
    { ...f.musicOp, artifact: second.file, artifact_identity: second.identity, start: 2.4, out: 0.7, duck: true },
    { ...f.effectOp, start: 1.1 }, { ...f.effectOp, start: 2 },
  ]);
  assert.deepEqual(edl.audio_graph.narration[0], before);
  const pcm = render(f, 'multiple-cues', edl), m = {
    first_start: amplitude(pcm, 200, 0.01, 0.05), first_middle: amplitude(pcm, 200, 0.35, 0.45), first_end: amplitude(pcm, 200, 0.75, 0.79),
    first_after: amplitude(pcm, 200, 0.85, 0.95), second_before: amplitude(pcm, 500, 2.25, 2.35),
    second_middle: amplitude(pcm, 500, 2.7, 2.9), second_tail: amplitude(pcm, 500, 3.04, 3.08),
    voice: amplitude(pcm, 700, 1.5, 1.9), voice_after: amplitude(pcm, 700, 2.3, 2.4),
    final_silence: rms(pcm, 3.2, 3.9),
  };
  t.diagnostic(JSON.stringify(m));
  // Two full-length qsin fades overlap: their product peaks at half the unfaded amplitude.
  assert.ok(m.first_start < 0.002 && m.first_middle > 0.01 && m.first_end < 0.002, 'both edge fades remain audible inside the cue');
  const bounded = structuredClone(edl);
  bounded.audio_graph.narration[1].fade_in = 0.8; bounded.audio_graph.narration[1].fade_out = 0.8;
  assert.deepEqual(pcm, render(f, 'explicitly-bounded-fades', bounded), 'fades beyond a cue clamp to its duration');
  assert.ok(m.first_after < 0.001 && m.second_before < 0.001);
  assert.ok(m.second_middle > 0.024 && m.second_tail > 0.024, 'a later cue stays audible through its own final samples');
  assert.ok(Math.abs(m.voice - 0.16) < 0.001 && m.voice_after < 0.001);
  assert.ok(m.final_silence < 0.000001, 'padding adds silence and does not repeat or extend a cue');
});
