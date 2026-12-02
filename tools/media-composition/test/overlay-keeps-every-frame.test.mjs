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
