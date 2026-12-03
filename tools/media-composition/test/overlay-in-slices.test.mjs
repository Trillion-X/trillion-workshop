// An overlay laid over the whole picture is composited in slices at once (edl.overlay_chunks) and the slices joined: the cut has
// every frame, its sound whole, and each frame is the frame the one-pass composite makes (a moving overlay lands on the same
// frame on either side of every slice's edge).
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;

const frameCount = (file) => Number(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v', '-show_entries',
  'stream=nb_read_frames', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim());
const psnr = (a, b) => spawnSync('ffmpeg', ['-hide_banner', '-i', a, '-i', b, '-lavfi', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;

test('a whole-picture overlay composited in slices gives the one-pass frames', { timeout: 600_000 }, () => {
  const work = tempFolder(join(tmpdir(), 'overlay-slices-'));
  try {
    const at = (name) => join(work, name);
    const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
    ff('-f', 'lavfi', '-i', 'testsrc2=duration=31:size=180x320:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=31',
      '-c:v', 'libx264', '-c:a', 'aac', '-shortest', at('a.mp4'));
    // a box that moves one pixel a frame, so a slice laid one frame off shows
    ff('-f', 'lavfi', '-i', 'color=black@0.0:s=180x320:r=30:d=30,format=rgba,drawbox=x=t*5:y=20:w=20:h=20:color=white:t=fill',
      '-c:v', 'qtrle', '-pix_fmt', 'argb', at('overlay.mov'));
    const cut = (chunks, name) => {
      const edl = {
        encode: { width: 180, height: 320, fps: '30/1', crf: 18, preset: 'veryfast' },
        spine: { segments: [{ id: '00', kind: 'clip', source: at('a.mp4'), in: 0, out: 30, frames: 900 }] },
        video_overlays: [{ source_path: at('overlay.mov'), start: 0 }],
        overlay_chunks: chunks,
      };
      mkdirSync(at(`work-${name}`));
      execFileSync(process.execPath, [join(root, 'do-work/render-an-edit.mjs'), '--edl', JSON.stringify(edl),
        '--output', at(`${name}.mp4`), '--workdir', at(`work-${name}`)], { encoding: 'utf8' });
      return at(`${name}.mp4`);
    };
    const whole = cut(1, 'whole');
    const sliced = cut(3, 'sliced');
    assert.equal(frameCount(sliced), frameCount(whole), 'the sliced cut has every frame');
    assert.equal(frameCount(sliced), 900);
    const said = psnr(whole, sliced);
    const average = Number(/average:([\d.]+|inf)/.exec(said)?.[1].replace('inf', '99'));
    assert.ok(average > 35, `each frame matches the one-pass composite (PSNR ${average})`);
    const sound = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=duration', '-of', 'csv=p=0', sliced], { encoding: 'utf8' });
    assert.ok(Math.abs(Number(sound) - 30) < 0.1, `the sound is whole (${sound.trim()} s)`);
    const files = readdirSync(at('work-sliced'), { recursive: true }).map(String);
    assert.ok(files.some((f) => /vided-0-part2\.mp4$/.test(f)), 'three slices were rendered');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
