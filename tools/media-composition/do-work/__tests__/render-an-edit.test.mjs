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
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    image_overlays: [{ image_path: 'arrow.png', scale: 0.5, x: '100', y: 50 }], text_overlays: [{ text: 'label', size: 60, x: 10, y: 'H-100' }] };
  const shown = previewEdl(edl);
  assert.deepEqual(shown.encode, { width: 304, height: 540, fps: '30/1', crf: 28, preset: 'medium', audio_bitrate: '96k', deterministic: true });
  assert.equal(shown.spine, edl.spine);
  assert.deepEqual(shown.video_overlays, [{ source_path: 'captions.mov', start: 1, scale: 0.28125 }, { source_path: 'badge.mov', width: 112.5, x: 5.63, y: '(H-h)/2', start: 2 }, { source_path: 'leak.mov', blend: 'screen' }]);
  assert.deepEqual(shown.image_overlays, [{ image_path: 'arrow.png', scale: 0.140625, x: 28.13, y: 14.06 }]);
  assert.deepEqual(shown.text_overlays, [{ text: 'label', size: 16.88, x: 2.81, y: 'H-100' }]);
  assert.equal(edl.encode.width, 1080);
  assert.equal(edl.video_overlays[0].scale, undefined);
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
