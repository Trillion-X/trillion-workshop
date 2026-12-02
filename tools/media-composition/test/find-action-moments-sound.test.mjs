// find-action-moments with the sound kept apart: reading the sound from an aligned copy finds the same moments as
// reading the video, and --motion 0 reads no pictures (motion null, ranked by sound). Needs ffmpeg.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findActionMoments } from '../do-work/find-action-moments.mjs';

let ffmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpeg = false; }

test('the sound read from a kept copy finds the moments the video gives', { skip: !ffmpeg && 'ffmpeg is not on this computer' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'find-action-sound-'));
  try {
    const video = join(dir, 'v.mov'), sound = join(dir, 's.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=30', '-f', 'lavfi', '-i',
      'aevalsrc=exprs=if(lt(mod(t\\,1.1)\\,0.002)\\,0.9\\,0)+0.01*sin(2*PI*300*t):s=48000:d=5', '-t', '4', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', video]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', video, '-vn', '-c:a', 'pcm_s16le', sound]);
    const options = { from: 0.5, to: 3.5, count: 50, minGap: 0.05 };
    const fromVideo = findActionMoments(video, options);
    const fromSound = findActionMoments(video, { ...options, sound, duration: fromVideo.duration });
    assert.deepEqual(fromSound.moments, fromVideo.moments);
    const soundOnly = findActionMoments(video, { ...options, sound, duration: fromVideo.duration, motion: false });
    assert.ok(soundOnly.moments.every(moment => moment.motion === null));
    assert.deepEqual(soundOnly.moments.map(m => m.sound), [...soundOnly.moments.map(m => m.sound)].sort((a, b) => b - a));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
