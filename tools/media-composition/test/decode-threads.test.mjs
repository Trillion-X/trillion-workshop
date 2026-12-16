// A clip's recording is decoded with the threads the edit names (encode.decode_threads), and the frames do not depend on them:
// decoding was 4.6 of 5.1 s of a 24.4 s 4K 10-bit 4:2:2 clip's 540p render at ffmpeg's default threads (Dec 15 2026).
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const compose = process.env.COMPOSE_FILE ?? join(root, 'do-work/video-compose.mjs');
const made = tempFolder(join(tmpdir(), 'decode-threads-'));
const source = join(made, 'source.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=24:duration=2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', source]);

function render(name, encode) {
  const out = join(made, `${name}.mp4`);
  const edl = { encode: { width: 64, height: 36, fps: '24/1', deterministic: true, ...encode }, spine: { segments: [{ id: 'c', kind: 'clip', source, in: 0.25, out: 1.25, frames: 24, muted: true }] } };
  writeFileSync(join(made, `${name}.json`), JSON.stringify(edl));
  const run = spawnSync(process.execPath, [compose, '--edl', join(made, `${name}.json`), '--out', out, '--workdir', tempFolder(join(made, `${name}-work-`))], { encoding: 'utf8', timeout: 120000 });
  return { out, run };
}
const frames = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-f', 'framemd5', '-'], { encoding: 'utf8' }).split('\n').filter(line => !line.startsWith('#'));

test('a clip decoded with one thread or with many has the same frames', { timeout: 300000 }, () => {
  const one = render('one', { decode_threads: 1 });
  const many = render('many', { decode_threads: 64 });
  assert.equal(one.run.status, 0, one.run.stderr.slice(-600));
  assert.equal(many.run.status, 0, many.run.stderr.slice(-600));
  assert.deepEqual(frames(many.out), frames(one.out));
});

test('a decoder thread count that is not a whole number from 1 to 128 is refused by name', { timeout: 120000 }, () => {
  const { run } = render('zero', { decode_threads: 0 });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /encode\.decode_threads 0 is not a whole number in 1\.\.128/);
});
