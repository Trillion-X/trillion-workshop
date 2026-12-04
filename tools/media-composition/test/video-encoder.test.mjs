// An edit may choose its video encoder (DATA encode.video_encoder): a hardware encoder on a Mac encodes each pass several times faster;
// an unknown encoder is refused by name. Skips, saying why, when ffmpeg has no VideoToolbox encoder (not a Mac).
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

const hasMain10 = (() => {
  if (process.platform !== 'darwin') return false;
  try {
    return /\bp010le\b/.test(execFileSync('ffmpeg', ['-hide_banner', '-h', 'encoder=hevc_videotoolbox'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }));
  } catch { return false; }
})();

test('output bit depth defaults to 8 and refuses incompatible requests', () => {
  const folder = resolve(tempFolder('video-depth-default-'));
  const out = join(folder, 'out.mp4');
  const edl = edit(folder, {});
  const run = (encode) => spawnSync(process.execPath, [
    RENDER, '--edl', JSON.stringify({ ...edl, encode: { ...edl.encode, ...encode } }),
    '--output', out, '--workdir', folder,
  ], { encoding: 'utf8' });
  const ordinary = run({});
  assert.equal(ordinary.status, 0, ordinary.stderr);
  assert.equal(pictureStream(out).pix_fmt, 'yuv420p');
  for (const [encode, error] of [
    [{ bit_depth: 12 }, /encode.bit_depth must be 8 or 10/],
    [{ bit_depth: 10, video_encoder: 'libx264' }, /encode.bit_depth 10 requires encode.video_encoder hevc_videotoolbox/],
    [{ bit_depth: 10, video_encoder: 'hevc_videotoolbox', deterministic: true }, /encode.deterministic off/],
    [{ target_bitrate: '45M' }, /encode.target_bitrate requires a VideoToolbox encoder/],
    [{ video_encoder: 'hevc_videotoolbox', target_bitrate: 'bad' }, /encode.target_bitrate must be a positive bitrate/],
  ]) {
    const bad = run(encode);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, error);
  }
});

function pictureStream(file) {
  return JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,codec_tag_string,profile,pix_fmt,width,height,color_range,color_space,color_primaries,color_transfer',
    '-of', 'json', file,
  ], { encoding: 'utf8' })).streams[0];
}

test('VideoToolbox passes an explicit Main 10 bitrate to FFmpeg and preserves quality mode', {
  skip: hasMain10 ? false : 'ffmpeg has no VideoToolbox Main 10 encoder here',
}, () => {
  const folder = resolve(tempFolder('video-main10-bitrate-'));
  const ffmpeg = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
  const bin = join(folder, 'bin');
  const argumentsLog = join(folder, 'ffmpeg-arguments.jsonl');
  mkdirSync(bin);
  writeFileSync(join(bin, 'ffmpeg'), `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argumentsLog)}, JSON.stringify(args) + String.fromCharCode(10));
const run = spawnSync(${JSON.stringify(ffmpeg)}, args, { stdio: 'inherit' });
process.exit(run.status ?? 1);
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const base = edit(folder, { video_encoder: 'hevc_videotoolbox', bit_depth: 10, quality: 81 });
  for (const [name, extra, want, value, absent] of [
    ['target', { target_bitrate: '45M' }, '-b:v', '45M', '-q:v'],
    ['quality', {}, '-q:v', '81', '-b:v'],
  ]) {
    const out = join(folder, `${name}.mp4`);
    const work = join(folder, name);
    mkdirSync(work);
    writeFileSync(argumentsLog, '');
    const built = spawnSync(process.execPath, [
      RENDER, '--edl', JSON.stringify({ ...base, encode: { ...base.encode, ...extra } }),
      '--output', out, '--workdir', work,
    ], { encoding: 'utf8', env });
    assert.equal(built.status, 0, built.stderr);
    const calls = readFileSync(argumentsLog, 'utf8').trim().split('\n').map(JSON.parse)
      .filter(args => args.includes('hevc_videotoolbox'));
    assert.ok(calls.length >= 1, 'the real hardware encoder was called');
    for (const args of calls) {
      assert.ok(args.includes(want), JSON.stringify(args));
      assert.equal(args[args.indexOf(want) + 1], value);
      assert.ok(!args.includes(absent), JSON.stringify(args));
    }
    const info = pictureStream(out);
    assert.deepEqual([info.codec_name, info.codec_tag_string, info.profile, info.pix_fmt, info.color_space],
      ['hevc', 'hvc1', 'Main 10', 'yuv420p10le', 'bt709']);
  }
});

test('HEVC Main 10 preserves a graded ramp through a dissolve and video overlay', {
  skip: hasMain10 ? false : 'ffmpeg has no VideoToolbox Main 10 encoder here',
}, () => {
  const folder = resolve(tempFolder('video-depth-main10-'));
  const src = join(folder, 'ramp.mov');
  const overlay = join(folder, 'overlay.mov');
  const out = join(folder, 'out.mp4');
  const runFfmpeg = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args]);
  runFfmpeg('-f', 'lavfi', '-i',
    "nullsrc=size=1024x64:rate=24:duration=0.65,format=yuv420p10le,geq=lum='64+876*X/W':cb=512:cr=512",
    '-c:v', 'ffv1', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', src);
  runFfmpeg('-f', 'lavfi', '-i', 'color=c=red:s=32x24:r=24:d=0.8', '-c:v', 'qtrle', overlay);
  const edl = {
    encode: { width: 1024, height: 64, fps: '24', video_encoder: 'hevc_videotoolbox', bit_depth: 10, quality: 95 },
    spine: {
      segments: ['a', 'b'].map(id => ({
        id, kind: 'clip', source: src, in: 0, out: 0.625, frames: 15, muted: true,
        grade: 'format=gbrp16le', bits: 10,
      })),
      transitions: [{ renderer: 'xfade', type: 'fade', duration: 0.25 }],
    },
    video_overlays: [{ source_path: overlay, x: 0, y: 0, start: 0, end: 1 }],
  };
  const built = spawnSync(process.execPath, [
    RENDER, '--edl', JSON.stringify(edl), '--output', out, '--workdir', folder,
  ], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const info = pictureStream(out);
  assert.equal(info.codec_name, 'hevc');
  assert.equal(info.codec_tag_string, 'hvc1');
  assert.equal(info.profile, 'Main 10');
  assert.equal(info.pix_fmt, 'yuv420p10le');
  assert.equal(info.color_range, 'tv');
  assert.equal(info.color_space, 'bt709');
  assert.equal(info.color_primaries, 'bt709');
  assert.equal(info.color_transfer, 'bt709');
  const stages = readFileSync(join(folder, 'stages.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).stage);
  assert.ok(stages.includes('xfade fade'), `dissolve stage absent: ${stages.join(', ')}`);
  assert.ok(stages.includes('video overlays'), `overlay stage absent: ${stages.join(', ')}`);
  // Sample within the dissolve, below the opaque overlay. A Main 10
  // stream fed 8-bit samples would normally have at most 256 luma codes.
  const middle = runFfmpeg('-ss', '0.5', '-i', out, '-frames:v', '1',
    '-vf', 'crop=1024:2:0:56', '-pix_fmt', 'yuv420p10le', '-f', 'rawvideo', '-');
  const y = new Set(Array.from({ length: 1024 }, (_, i) => middle.readUInt16LE(i * 2)));
  assert.ok(y.size > 320, `the decoded Main 10 ramp has ${y.size} luma codes`);
  const patch = runFfmpeg('-ss', '0.5', '-i', out, '-frames:v', '1',
    '-vf', 'crop=2:2:4:4', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-');
  assert.ok(patch[0] > 180 && patch[1] < 60 && patch[2] < 60, 'the overlay actually contributes red pixels');
});

test('a graded clip over a blur fill: the fill is a darkened copy of the GRADED picture, not the grade of a darkened source', () => {
  // a grade that sends everything under 0.3 to black (as an S-Log3 decode does to codes under its black): graded after the dim, a
  // mid-grey source's fill went to black (short ep1 v20, Dec 3 2026: fill L* 3 around a picture at 57)
  const folder = resolve(tempFolder('blur-graded-'));
  mkdirSync(join(folder, 'w'), { recursive: true });
  const src = join(folder, 'grey.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x808080:size=320x180:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', src]);
  const edl = { encode: { width: 180, height: 320, fps: '30' }, spine: { segments: [{ id: 'a', kind: 'clip', source: src, in: 0, out: 0.5, frames: 15,
    reframe: { fill_mode: 'blur', fill_blur: 20, fill_dim: 0.45 }, grade: 'format=gbrp16le,curves=all=0/0 0.3/0 1/1' }] } };
  const out = join(folder, 'out.mp4');
  const ok = spawnSync('node', [RENDER, '--edl', JSON.stringify(edl), '--output', out, '--workdir', join(folder, 'w')], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr.slice(-800));
  const mean = (crop) => { const px = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-frames:v', '1', '-vf', `${crop},format=gray`, '-f', 'rawvideo', '-']); return px.reduce((a, b) => a + b, 0) / px.length; };
  const picture = mean('crop=180:60:0:130'), fill = mean('crop=180:60:0:0');
  assert.ok(picture > 25, `the picture is graded (${picture})`);
  assert.ok(fill > picture * 0.3 && fill < picture * 0.7, `the fill is the graded picture darkened by 0.45 (fill ${fill}, picture ${picture})`);
});
