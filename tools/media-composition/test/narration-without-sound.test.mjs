// A narration placement whose file holds no sound stream (a picture placed with its sound off, such as an original shown beside
// the cut) is silence for its stretch in every mix: the plain mix, the ducked mix and the sound-only stem. Before Dec 12 2026 its
// `[k:a]` matched no streams and the whole mix failed ("Stream specifier ':a' in filtergraph description ... matches no streams").
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const ff = args => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

function place() {
  const work = mkdtempSync(join(tmpdir(), 'narration-without-sound-'));
  ff(['-f', 'lavfi', '-i', 'testsrc=size=160x284:rate=30:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', '-pix_fmt', 'yuv420p', '-shortest', join(work, 'spine.mp4')]);
  ff(['-f', 'lavfi', '-i', 'testsrc=size=160x284:rate=30:duration=3', '-pix_fmt', 'yuv420p', join(work, 'original-comparison.mp4')]);
  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-ar', '48000', join(work, 'music.wav')]);
  return work;
}

function compose(work, edl, out) {
  const file = join(work, `${out}.edl.json`);
  writeFileSync(file, JSON.stringify(edl));
  mkdirSync(join(work, `${out}-pieces`), { recursive: true });
  return spawnSync(process.execPath, [join(root, 'do-work/video-compose.mjs'), '--edl', file, '--out', join(work, out), '--workdir', join(work, `${out}-pieces`)], { cwd: work, encoding: 'utf8', timeout: 240000 });
}

const peakDb = (file, from, to) => {
  const said = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', `atrim=${from}:${to},astats=metadata=0:reset=0`, '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const peak = [...said.matchAll(/Peak level dB:\s*(-?inf|-?[\d.]+)/g)].at(-1)?.[1];
  return /inf/.test(peak) ? -Infinity : Number(peak);
};

const encode = { width: 160, height: 284, fps: '30/1' };
const spine = { segments: [{ id: 'a', kind: 'clip', source: 'spine.mp4', in: 0, out: 3, frames: 90 }] };
const comparison = { artifact: 'original-comparison.mp4', start: 0.5, in: 0, out: 2, fade_in: 0.04, fade_out: 0.06, audio_filters: "volume=volume=0.1259:enable='between(t,0,1.5)'" };

test('a ducked mix with a placement that holds no sound is made, and the ducked music still plays', { timeout: 240000 }, () => {
  const work = place();
  const run = compose(work, { encode, spine, audio_graph: { narration: [comparison, { artifact: 'music.wav', start: 0, volume: 0.5, duck: true }] } }, 'ducked.mp4');
  assert.equal(run.status, 0, run.stderr.slice(-800));
  assert.ok(peakDb(join(work, 'ducked.mp4'), 0.2, 2.8) > -60, 'the mix sounds: the spine and the ducked music are heard');
});

test('a plain mix with a placement that holds no sound is made', { timeout: 240000 }, () => {
  const work = place();
  const run = compose(work, { encode, spine, audio_graph: { narration: [comparison, { artifact: 'music.wav', start: 0, volume: 0.5 }] } }, 'plain.mp4');
  assert.equal(run.status, 0, run.stderr.slice(-800));
});

test('a sound-only stem of a placement that holds no sound is silence for its length', { timeout: 240000 }, () => {
  const work = place();
  const run = compose(work, { encode: { ...encode, width: 64, height: 112 }, sound_only: true, sound_seconds: 3, spine: { segments: [] }, audio_graph: { narration: [{ ...comparison, level: { lufs: -16, gain_db: [-6, 6] } }] } }, 'stem.flac');
  assert.equal(run.status, 0, run.stderr.slice(-800));
  assert.equal(peakDb(join(work, 'stem.flac'), 0, 3), -Infinity);
});
