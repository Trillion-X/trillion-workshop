/**
 * file: packages/media-composition/do-work/__tests__/render-an-edit.test.mjs
 *
 * Tests `editWithItsOwnSize`: an edit that names no picture size and opens on a video clip renders at that clip's own
 * size (a portrait phone video was being stretched onto a 1920x1080 frame by change-speed-over-a-range), while an edit
 * that names a size, or opens on something that is not a video clip, is left exactly as written.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PREVIEW_MAX_MBPS, editWithItsOwnSize, previewEdl, previewEncode, renderEdl, renderPreview } from '../render-an-edit.mjs';
import { spawnSync, execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const clip = { kind: 'clip', id: 'a', source: 'https://files.example/video.mp4', in: 0, out: 2 };

test('an edit that names no size and opens on a clip keeps the clip size, other encode settings intact', () => {
  const edl = { encode: { crf: 20 }, spine: { segments: [clip] } };
  assert.deepEqual(editWithItsOwnSize(edl).encode, { crf: 20, resolution: 'source' });
  assert.deepEqual(editWithItsOwnSize({ spine: { segments: [clip] } }).encode, { resolution: 'source' });
});

test('an edit that names a size in any of the three ways is returned unchanged', () => {
  for (const encode of [{ resolution: '4k' }, { width: 1080 }, { height: 1920 }, { width: 720, height: 1280 }]) {
    const edl = { encode, spine: { segments: [clip] } };
    assert.equal(editWithItsOwnSize(edl), edl);
  }
});

test('an edit that opens on something other than a video clip is returned unchanged', () => {
  for (const first of [{ kind: 'base_span', in: 0, out: 1 }, { kind: 'color', color: 'black', duration: 1 }, { kind: 'clip', id: 'b' }]) {
    const edl = { spine: { segments: [first, clip] } };
    assert.equal(editWithItsOwnSize(edl), edl);
  }
  const empty = { spine: { segments: [] } };
  assert.equal(editWithItsOwnSize(empty), empty);
});

test('a preview is 540 rows tall at the edit\'s shape, never enlarged, and the budget is 2 Mbps', () => {
  assert.deepEqual(previewEncode(1080, 1920), { width: 304, height: 540, crf: 28, audio_bitrate: '96k' });
  assert.deepEqual(previewEncode(1920, 1080), { width: 960, height: 540, crf: 28, audio_bitrate: '96k' });
  assert.deepEqual(previewEncode(90, 160, 34), { width: 90, height: 160, crf: 34, audio_bitrate: '96k' });
  assert.equal(PREVIEW_MAX_MBPS, 2);
});

test('previewEdl changes the encode and moves the layers drawn over the picture to the picture\'s scale; spans, times and sound stay', () => {
  const edl = { encode: { width: 1080, height: 1920, fps: '30/1', crf: 14, preset: 'medium', audio_bitrate: '192k', deterministic: true }, spine: { segments: [clip] },
    video_overlays: [{ source_path: 'captions.mov', start: 1 }, { source_path: 'badge.mov', width: 400, x: 20, y: '(H-h)/2', start: 2 }, { source_path: 'leak.mov', blend: 'screen' }],
    image_overlays: [{ image_path: 'arrow.png', scale: 0.5, x: '100', y: 50 }], text_overlays: [{ text: 'label', size: 60, pad: 20, x: 0.5, y: 'H-100' }] };
  const shown = previewEdl(edl);
  assert.deepEqual(shown.encode, { width: 304, height: 540, fps: '30/1', crf: 28, preset: 'medium', audio_bitrate: '96k', deterministic: true });
  assert.equal(shown.spine, edl.spine);
  assert.deepEqual(shown.video_overlays, [{ source_path: 'captions.mov', start: 1, scale: 0.28125 }, { source_path: 'badge.mov', width: 112.5, x: 5.63, y: '(H-h)/2', start: 2 }, { source_path: 'leak.mov', blend: 'screen' }]);
  assert.deepEqual(shown.image_overlays, [{ image_path: 'arrow.png', scale: 0.140625, x: 28.13, y: 14.06 }]);
  // a text's x and y are shares of the frame (0 to 1), never pixels: only its type size and padding follow the picture
  assert.deepEqual(shown.text_overlays, [{ text: 'label', size: 16.88, pad: 5.63, x: 0.5, y: 'H-100' }]);
  assert.equal(edl.encode.width, 1080);
  assert.equal(edl.video_overlays[0].scale, undefined);
});

test('a preview drops the final\'s encoder and rate: a VideoToolbox edit at a target bitrate is previewed at the crf, the edit unchanged', () => {
  const edl = { encode: { width: 1080, height: 1920, fps: '30/1', audio_bitrate: '192k', video_encoder: 'h264_videotoolbox', deterministic: false, target_bitrate: '40M', bit_depth: 10 }, spine: { segments: [clip] } };
  const shown = previewEdl(edl);
  assert.deepEqual(shown.encode, { width: 304, height: 540, fps: '30/1', crf: 28, audio_bitrate: '96k', deterministic: false });
  assert.deepEqual(previewEdl(edl, 34).encode.crf, 34);
  assert.equal(edl.encode.video_encoder, 'h264_videotoolbox');
  assert.equal(edl.encode.target_bitrate, '40M');
});

test('previewEdl moves the labels, source-cell labels and card lines of the spine; a spine that draws none is the same object', () => {
  const card = { kind: 'card', id: 'c', duration: 2, lines: [{ text: 'a', size: 100, border_px: 8, gap: 0.5 }, { text: 'b' }] };
  const split = { kind: 'split', id: 's', sources: [{ source: 'x.mp4', label: { text: 'before', size: 80, pad: 40, x: 0.1 } }, { source: 'y.mp4' }] };
  const labelled = { ...clip, id: 'l', label: { text: 'hi', size: 64, box: false } };
  const edl = { encode: { width: 1080, height: 1920 }, spine: { segments: [clip, card, split, labelled] } };
  const [kept, shownCard, shownSplit, shownLabelled] = previewEdl(edl).spine.segments;
  assert.equal(kept, clip);
  assert.deepEqual(shownCard.lines, [{ text: 'a', size: 28.13, border_px: 2.25, gap: 0.5 }, { text: 'b' }]);
  assert.deepEqual(shownSplit.sources, [{ source: 'x.mp4', label: { text: 'before', size: 22.5, pad: 11.25, x: 0.1 } }, { source: 'y.mp4' }]);
  assert.deepEqual(shownLabelled.label, { text: 'hi', size: 18, box: false });
  assert.equal(edl.spine.segments[1].lines[0].size, 100);
  const plain = { encode: { width: 1080, height: 1920 }, spine: { segments: [clip, { kind: 'card', id: 'p', lines: [{ text: 'n' }] }] } };
  assert.equal(previewEdl(plain).spine, plain.spine);
});

test('an edit already at or under the preview height is not rescaled', () => {
  const edl = { encode: { width: 90, height: 160 }, spine: { segments: [clip] }, video_overlays: [{ source_path: 'a.mov' }] };
  assert.deepEqual(previewEdl(edl).video_overlays, [{ source_path: 'a.mov' }]);
});

test('previewEdl refuses an edit whose size it cannot know', () => {
  assert.throws(() => previewEdl({ spine: { segments: [{ kind: 'color', color: 'black', duration: 1 }] } }), /name its picture size/);
});

// ---- a preview frame is the final frame at the preview's scale -----------------------------------------------------------

/** The bounding box of the bright pixels of one frame at `second` (a 8-bit gray read of the video, scaled to `size` when given). */
function brightBox(file, second, size) {
  const [w, h] = size;
  const raw = spawnSync('ffmpeg', ['-v', 'error', '-ss', String(second), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}:flags=bicubic,format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 26 });
  assert.equal(raw.status, 0, String(raw.stderr));
  let [x0, y0, x1, y1] = [w, h, -1, -1];
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
    if (raw.stdout[y * w + x] > 200) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  return { x0, y0, x1, y1, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

test('the caption box and the mark of a preview frame are the final frame\'s, at the preview\'s scale, within 2 px', { timeout: 180000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'preview-scale-'));
  const make = args => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  make(['-f', 'lavfi', '-i', 'color=c=0x303030:s=1080x1920:r=30:d=1', '-pix_fmt', 'yuv420p', join(folder, 'base.mp4')]);
  // the overlay is drawn at the final's own size: a caption box 880x200 and a mark 120x120, white on transparent
  make(['-f', 'lavfi', '-i', 'color=c=black@0.0:s=1080x1920:r=30:d=1', '-vf', 'format=rgba,drawbox=x=100:y=1500:w=880:h=200:color=white@1:t=fill,drawbox=x=100:y=300:w=120:h=120:color=white@1:t=fill',
    '-c:v', 'qtrle', join(folder, 'overlay.mov')]);
  const edl = { encode: { width: 1080, height: 1920, fps: '30/1', crf: 18, preset: 'ultrafast' }, spine: { segments: [{ kind: 'clip', id: 'a', source: join(folder, 'base.mp4'), in: 0, out: 1 }] },
    video_overlays: [{ source_path: join(folder, 'overlay.mov'), start: 0 }] };
  renderEdl(edl, join(folder, 'final.mp4'));
  const shown = renderPreview(edl, join(folder, 'preview.mp4'));
  assert.deepEqual([shown.width, shown.height], [304, 540]);
  // the caption box is the bright run in the lower half, the mark the one in the upper
  const finalBox = brightBox(join(folder, 'final.mp4'), 0.5, [304, 540]);
  const previewBox = brightBox(join(folder, 'preview.mp4'), 0.5, [304, 540]);
  assert.ok(finalBox.y1 >= 0 && previewBox.y1 >= 0, 'both frames show the overlay');
  const near = (a, b, what) => assert.ok(Math.abs(a - b) <= 2, `${what}: preview ${a} px, final scaled down ${b} px`);
  near(previewBox.y0, finalBox.y0, 'top of the marks');
  near(previewBox.y1, finalBox.y1, 'bottom of the caption box');
  near(previewBox.x0, finalBox.x0, 'left edge');
  near(previewBox.x1, finalBox.x1, 'right edge');
  near(previewBox.height, finalBox.height, 'height of everything drawn');
});

test('the label of a spine clip and a text overlay of a preview frame are the final frame\'s, at the preview\'s scale, within 2 px', { timeout: 180000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'preview-text-scale-'));
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x303030:s=1080x1920:r=30:d=1', '-pix_fmt', 'yuv420p', join(folder, 'base.mp4')], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const zone = { x0: 0, x1: 1080, y0: 0, y1: 1920, frame: { width: 1080, height: 1920 }, rows: [] };
  // a label at a third of the way down and a text overlay at four fifths, type sizes and padding in the final's own pixels
  const edl = { encode: { width: 1080, height: 1920, fps: '30/1', crf: 18, preset: 'ultrafast' }, safe_zone: zone,
    spine: { segments: [{ kind: 'clip', id: 'a', source: join(folder, 'base.mp4'), in: 0, out: 1, label: { text: 'HELLO', size: 200, pad: 60, color: 'white', box: false, x: 0.5, y: 0.3 } }] },
    text_overlays: [{ text: 'MARK', size: 150, color: 'white', box: false, x: 0.2, y: 0.8, start: 0 }] };
  renderEdl(edl, join(folder, 'final.mp4'));
  renderPreview(edl, join(folder, 'preview.mp4'));
  const finalBox = brightBox(join(folder, 'final.mp4'), 0.5, [304, 540]);
  const previewBox = brightBox(join(folder, 'preview.mp4'), 0.5, [304, 540]);
  assert.ok(finalBox.y1 >= 0 && previewBox.y1 >= 0, 'both frames show the text');
  const near = (a, b, what) => assert.ok(Math.abs(a - b) <= 2, `${what}: preview ${a} px, final scaled down ${b} px`);
  near(previewBox.x0, finalBox.x0, 'left edge');
  near(previewBox.x1, finalBox.x1, 'right edge');
  near(previewBox.y0, finalBox.y0, 'top of the label');
  near(previewBox.y1, finalBox.y1, 'bottom of the text');
  near(previewBox.height, finalBox.height, 'height of everything drawn');
});

test('streamed CLI preserves an already resolved source instead of inventing an /input mount', { timeout: 180000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'render-resolved-source-'));
  try {
    const source = join(folder, 'source.mp4');
    const output = join(folder, 'preview.mp4');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const edl = { encode: { width: 320, height: 180, fps: '24/1' }, spine: { segments: [{ kind: 'clip', id: 'resolved', source, in: 0, out: 1, muted: true }] } };
    // A local resolved path stands in for the runtime's admitted source reference.
    // The old CLI rewrote the matching value to /input/source.mp4.
    const files = [{ name: 'source.mp4', identity: source, bytes: statSync(source).size }];
    const cli = fileURLToPath(new URL('../render-an-edit.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [cli, '--edl', JSON.stringify(edl), '--files', JSON.stringify(files), '--output', output, '--preview', 'true'], { encoding: 'utf8', timeout: 120000 });
    assert.equal(run.status, 0, run.stderr || String(run.error));
    const { result } = JSON.parse(run.stdout);
    assert.equal(result.preview, true);
    assert.equal(result.height, 180);
    assert.ok(result.mbps <= PREVIEW_MAX_MBPS);
    const decoded = spawnSync('ffmpeg', ['-v', 'error', '-xerror', '-i', output, '-f', 'null', '-'], { encoding: 'utf8' });
    assert.equal(decoded.status, 0, decoded.stderr);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('streamed CLI renders an HTTP byte-range source without replacing the URL', { timeout: 180000 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'render-http-range-'));
  let server;
  try {
    const source = join(folder, 'source.mp4');
    const output = join(folder, 'preview.mp4');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const bytes = readFileSync(source);
    const ranges = [];
    server = createServer((req, res) => {
      if (req.url !== '/fixture.mp4') { res.writeHead(404).end(); return; }
      const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      const start = match ? Number(match[1]) : 0;
      const end = match && match[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
      if (start > end || start >= bytes.length) { res.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length }).end(); return; }
      const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, Connection: 'close' };
      if (match) {
        ranges.push([start, end]);
        headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + bytes.length;
      }
      res.writeHead(match ? 206 : 200, headers);
      res.end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const url = 'http://127.0.0.1:' + server.address().port + '/fixture.mp4';
    const edl = { encode: { width: 320, height: 180, fps: '24/1' }, spine: { segments: [{ kind: 'clip', id: 'streamed', source: url, in: 0.5, out: 1.5, muted: true }] } };
    const files = [{ name: 'source.mp4', identity: url, bytes: bytes.length }];
    const cli = fileURLToPath(new URL('../render-an-edit.mjs', import.meta.url));
    // Run asynchronously so the parent can serve FFmpeg's byte-range requests.
    const { stdout } = await promisify(execFile)(process.execPath, [cli, '--edl', JSON.stringify(edl), '--files', JSON.stringify(files), '--output', output, '--preview', 'true'], { timeout: 120000, maxBuffer: 1024 * 1024 });
    const { result } = JSON.parse(stdout);
    assert.equal(result.preview, true);
    assert.equal(result.height, 180);
    assert.ok(result.mbps <= PREVIEW_MAX_MBPS);
    assert.ok(ranges.length > 0, 'FFmpeg must read actual HTTP byte ranges');
    const decoded = spawnSync('ffmpeg', ['-v', 'error', '-xerror', '-i', output, '-f', 'null', '-'], { encoding: 'utf8' });
    assert.equal(decoded.status, 0, decoded.stderr);
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  }
});
