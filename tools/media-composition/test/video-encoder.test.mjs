// An edit may choose its video encoder (DATA encode.video_encoder): a hardware encoder on a Mac encodes each pass several times faster;
// an unknown encoder is refused by name. Skips, saying why, when ffmpeg has no VideoToolbox encoder (not a Mac).
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const RENDER = fileURLToPath(new URL('../do-work/render-an-edit.mjs', import.meta.url));
const hasToolbox = (() => { try { return execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).includes('h264_videotoolbox'); } catch { return false; } })();

function edit(folder, encode) {
  const src = join(folder, 'src.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=duration=2',
    '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
  return { encode: { width: 320, height: 180, fps: '30', ...encode }, spine: { segments: [{ id: 'a', kind: 'clip', source: src, in: 0, out: 1.5, frames: 45 }] } };
}

test('a hardware video encoder renders the edit; an unknown one is refused by name', { skip: hasToolbox ? false : 'ffmpeg has no h264_videotoolbox here' }, () => {
  const folder = resolve(tempFolder('video-encoder-'));
  for (const w of ['w', 'w2']) mkdirSync(join(folder, w), { recursive: true });
  const out = join(folder, 'out.mp4');
  const ok = spawnSync('node', [RENDER, '--edl', JSON.stringify(edit(folder, { video_encoder: 'h264_videotoolbox', quality: 60 })), '--output', out, '--workdir', join(folder, 'w')], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr.slice(-800));
  const codec = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', out], { encoding: 'utf8' }).trim();
  assert.equal(codec, 'h264');
  const bad = spawnSync('node', [RENDER, '--edl', JSON.stringify(edit(folder, { video_encoder: 'made-up-encoder' })), '--output', join(folder, 'bad.mp4'), '--workdir', join(folder, 'w2')], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /video_encoder made-up-encoder/);
});

test('an edit may choose its scaler (encode.scaler): lanczos renders a cropped, enlarged clip; an unknown scaler is refused by name', () => {
  const folder = resolve(tempFolder('video-scaler-'));
  for (const w of ['w', 'w2']) mkdirSync(join(folder, w), { recursive: true });
  const base = edit(folder, { scaler: 'lanczos', width: 180, height: 320 });
  base.spine.segments[0] = { ...base.spine.segments[0], crop_rect: { x: 0.3, y: 0, w: 0.3, h: 1 }, reframe: { fill_mode: 'black' } };
  const out = join(folder, 'out.mp4');
  const ok = spawnSync('node', [RENDER, '--edl', JSON.stringify(base), '--output', out, '--workdir', join(folder, 'w')], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr.slice(-800));
  const bad = spawnSync('node', [RENDER, '--edl', JSON.stringify(edit(folder, { scaler: 'lanczos;rm' })), '--output', join(folder, 'bad.mp4'), '--workdir', join(folder, 'w2')], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /encode.scaler/);
});

test('a blur fill may be darkened (reframe fill_dim): the bars of a dimmed fill are darker than the plain blur fill', () => {
  const folder = resolve(tempFolder('blur-dim-'));
  const mean = (dim, w) => {
    mkdirSync(join(folder, w), { recursive: true });
    const base = edit(folder, { width: 180, height: 320 });
    base.spine.segments[0] = { ...base.spine.segments[0], reframe: { fill_mode: 'blur', fill_blur: 20, ...(dim === undefined ? {} : { fill_dim: dim }) } };
    const out = join(folder, `${w}.mp4`);
    const ok = spawnSync('node', [RENDER, '--edl', JSON.stringify(base), '--output', out, '--workdir', join(folder, w)], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr.slice(-800));
    const top = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-frames:v', '1', '-vf', 'crop=180:60:0:0,format=gray', '-f', 'rawvideo', '-']);
    return top.reduce((a, b) => a + b, 0) / top.length;
  };
  const plain = mean(undefined, 'plain');
  const dimmed = mean(0.45, 'dim');
  assert.ok(dimmed < plain * 0.7, `dimmed bars ${dimmed} against plain ${plain}`);
});
