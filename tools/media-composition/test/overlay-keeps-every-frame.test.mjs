// A picture laid over the spine keeps every spine frame: the overlay passes write a constant frame rate and exactly the
// base's frame count, so a ProRes overlay on its own clock never makes mp4's variable frame rate drop frames.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;

const frameTimes = file => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=pts_time',
  '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim().split('\n').map(line => Number(line.replace(/,$/, '')));

test('an overlay laid on in slices is drawn on every frame, the first frame of each slice too', { timeout: 300_000 }, () => {
  // Dec 8 2026: a 1092-frame cut laid on in 3 slices; the slice starting at frame 728 sought to round3(728 / 30) = 24.267 s,
  // after that frame, and frame 728 came out with no caption
  const work = tempFolder(join(tmpdir(), 'overlay-slices-'));
  try {
    const at = name => join(work, name);
    const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
    ff('-f', 'lavfi', '-i', 'color=c=black:s=96x160:r=30:d=36.4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', at('base.mp4'));
    ff('-f', 'lavfi', '-i', 'color=black@0.0:s=96x160:r=30:d=36.4,format=rgba,drawbox=x=8:y=8:w=40:h=40:color=white@1:t=fill:replace=1',
      '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', at('overlay.mov'));
    const edl = {
      encode: { width: 96, height: 160, fps: '30/1', crf: 23, preset: 'veryfast' },
      overlay_chunks: 3,
      spine: { segments: [{ id: '00', kind: 'clip', source: at('base.mp4'), in: 0, out: 36.4, frames: 1092, muted: true }] },
      video_overlays: [{ source_path: at('overlay.mov'), start: 0 }],
    };
    mkdirSync(at('work'));
    execFileSync(process.execPath, [join(root, 'do-work/render-an-edit.mjs'), '--edl', JSON.stringify(edl),
      '--output', at('cut.mp4'), '--workdir', at('work')], { encoding: 'utf8' });
    const box = execFileSync('ffmpeg', ['-v', 'error', '-i', at('cut.mp4'), '-vf', 'crop=40:40:8:8,scale=1:1,format=gray',
      '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
    const missing = [...box].map((v, n) => [n, v]).filter(([, v]) => v < 200).map(([n]) => n);
    assert.equal(box.length, 1092, 'every frame is there');
    assert.deepEqual(missing, [], 'the overlay is drawn on every frame');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('a video overlay over a spine of clips from different clocks keeps every frame', { timeout: 300_000 }, () => {
  const work = tempFolder(join(tmpdir(), 'overlay-frames-'));
  try {
    const at = name => join(work, name);
    const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
    // two sources on different rates, clocks and colour ranges, like a 30 fps limited-range clip next to a 119.88 fps full-range phone one
    ff('-f', 'lavfi', '-i', 'testsrc=duration=4:size=360x640:rate=30', '-video_track_timescale', '15360', at('a.mp4'));
    ff('-f', 'lavfi', '-i', 'testsrc2=duration=4:size=360x640:rate=120000/1001', '-vf', 'scale=out_range=pc,format=yuvj420p', '-color_range', 'pc', at('b.mp4'));
    // a transparent overlay the length of the cut, ProRes 4444 on its own clock (as a rendered graphics layer is)
    ff('-f', 'lavfi', '-i', 'color=black@0.0:s=360x640:r=30:d=4.5,format=rgba,drawbox=x=20:y=20:w=100:h=40:color=white:t=fill',
      '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', at('overlay.mov'));
    const edl = {
      encode: { width: 360, height: 640, fps: '30/1', crf: 23, preset: 'veryfast' },
      spine: { segments: [
        { id: '00', kind: 'clip', source: at('a.mp4'), in: 1, out: 3.9, frames: 87, muted: true },
        { id: '00b', kind: 'clip', source: at('b.mp4'), in: 0.6, out: 2.2333, frames: 49, muted: true },
      ] },
      video_overlays: [{ source_path: at('overlay.mov'), start: 0 }],
    };
    mkdirSync(at('work'));
    execFileSync(process.execPath, [join(root, 'do-work/render-an-edit.mjs'), '--edl', JSON.stringify(edl),
      '--output', at('cut.mp4'), '--workdir', at('work')], { encoding: 'utf8' });
    const times = frameTimes(at('cut.mp4'));
    assert.equal(times.length, 87 + 49, 'the cut has every spine frame, no more');
    const gaps = times.slice(1).map((t, i) => [times[i], t]).filter(([a, b]) => b - a > 1.5 / 30);
    assert.deepEqual(gaps, [], 'no frame time is skipped');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// A slice is sought to the millisecond at or before its first frame, so the seek never takes that frame away: at every rate whose
// frame times are not whole milliseconds (30, 30000/1001, 25, 24, 60 here) every slice start must keep its frame.
for (const [rate, count] of [['30/1', 1092], ['30000/1001', 1091], ['25/1', 910], ['24/1', 874], ['60/1', 2184]]) {
  test(`an overlay laid on in slices keeps all ${count} frames of a ${rate} cut`, { timeout: 300_000 }, () => {
    const work = tempFolder(join(tmpdir(), 'overlay-slice-seeks-'));
    try {
      const at = name => join(work, name);
      const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
      const [num, den] = rate.split('/').map(Number);
      const seconds = count * den / num;
      ff('-f', 'lavfi', '-i', `color=c=black:s=96x160:r=${rate}:d=${seconds}`, '-frames:v', String(count), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', at('base.mp4'));
      ff('-f', 'lavfi', '-i', `color=black@0.0:s=96x160:r=${rate}:d=${seconds},format=rgba,drawbox=x=8:y=8:w=40:h=40:color=white@1:t=fill:replace=1`,
        '-frames:v', String(count), '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', at('overlay.mov'));
      const edl = {
        encode: { width: 96, height: 160, fps: rate, crf: 23, preset: 'veryfast' },
        overlay_chunks: 3,
        spine: { segments: [{ id: '00', kind: 'clip', source: at('base.mp4'), in: 0, out: seconds, frames: count, muted: true }] },
        video_overlays: [{ source_path: at('overlay.mov'), start: 0 }],
      };
      mkdirSync(at('work'));
      execFileSync(process.execPath, [join(root, 'do-work/render-an-edit.mjs'), '--edl', JSON.stringify(edl),
        '--output', at('cut.mp4'), '--workdir', at('work')], { encoding: 'utf8' });
      const box = execFileSync('ffmpeg', ['-v', 'error', '-i', at('cut.mp4'), '-fps_mode', 'passthrough', '-vf', 'crop=40:40:8:8,scale=1:1,format=gray',
        '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
      assert.equal(box.length, count, 'every frame is there');
      assert.deepEqual([...box].map((v, n) => [n, v]).filter(([, v]) => v < 200).map(([n]) => n), [], 'the overlay is drawn on every frame');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
}
