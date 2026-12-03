// The mix of the narration over a spine of many joined segments is as long as the picture, not as long as the spine's own sound: the spine's
// stream-copied segments each carry encoder padding and the joined sound can come out short of the picture, and `amix duration=first` then
// ended the mix there with the last narration cut off (Austin part 2: the last line played one second, then digital silence).
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureLoudness } from '../do-work/measure-loudness.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const compose = process.env.COMPOSE_FILE ?? join(root, 'do-work/video-compose.mjs');
const made = tempFolder(join(tmpdir(), 'spine-sound-'));
const ENCODE = { width: 64, height: 36, fps: '24/1', crf: 4, preset: 'ultrafast' };

function render(name, edl) {
  const out = join(made, `${name}.mp4`);
  const work = tempFolder(join(made, `${name}-work-`));
  writeFileSync(join(made, `${name}.json`), JSON.stringify(edl));
  const run = spawnSync(process.execPath, [compose, '--edl', join(made, `${name}.json`), '--out', out, '--workdir', work], { encoding: 'utf8', timeout: 480000 });
  return { out, run };
}

describe('the length of the sound mix', () => {
  test('48 joined segments with a sound of their own, and a narration that ends at the end of the picture: the last narration plays to its end', { timeout: 500000 }, () => {
    const source = join(made, 'source.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x36:rate=24:duration=3', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', '3', source]);
    const voice = join(made, 'voice.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=700:sample_rate=48000:duration=1.2', '-af', 'volume=-6dB', voice]);
    // the cutter's spine: muted clips and held stills (each with a silent sound of its own), of frame counts that are not whole sound frames
    const segments = Array.from({ length: 48 }, (_, k) => (k % 3 === 2
      ? { id: `s${k}`, kind: 'clip', source, still: { at: 1 }, frames: 3 + (k % 5) }
      : { id: `s${k}`, kind: 'clip', source, in: 0, out: 0.5, frames: 7 + (k * 7) % 13, muted: true }));
    const seconds = segments.reduce((sum, sg) => sum + sg.frames, 0) / 24;
    const { out, run } = render('long-spine', { encode: ENCODE, spine: { segments }, audio_graph: { narration: [{ artifact: voice, start: seconds - 1.25 }] } });
    assert.equal(run.status, 0, run.stderr.slice(-800));
    const tail = measureLoudness(out, { from: seconds - 1.0, seconds: 0.8, channels: 2 }).integrated_lufs;
    const early = measureLoudness(out, { from: seconds - 2.6, seconds: 1.0, channels: 2 }).integrated_lufs;
    assert.ok(early === null || early < -60, `and it is not heard early (${early} LUFS 1.4 s before its place)`);
    assert.ok(tail !== null && tail > -40, `the last narration plays to the end of the picture (its last 0.8 s read ${tail} LUFS)`);
  });
});
