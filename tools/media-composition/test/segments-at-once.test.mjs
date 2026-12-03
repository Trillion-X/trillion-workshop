// The spine's clip pieces rendered segments_at_once at a time give the cut the one-at-a-time render gives, frame for frame and
// sample for sample, and every step the render ran is in the workdir's stages.jsonl with its seconds; a level's stretch measured
// at once gives the mix the level the one-at-a-time measure gives.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const md5 = (file, what) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', what, '-f', 'md5', '-'], { encoding: 'utf8' }).trim();

test('clip pieces at once make the same cut, and each step is timed', { timeout: 600_000 }, () => {
  const work = tempFolder(join(tmpdir(), 'segments-at-once-'));
  try {
    const at = (name) => join(work, name);
    const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
    ff('-f', 'lavfi', '-i', 'testsrc2=duration=8:size=160x288:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
      '-c:v', 'libx264', '-c:a', 'aac', '-shortest', at('a.mp4'));
    ff('-f', 'lavfi', '-i', 'sine=frequency=220:duration=8', '-c:a', 'pcm_s16le', at('voice.wav'));
    const cut = (atOnce, name) => {
      const edl = {
        encode: { width: 160, height: 288, fps: '30/1', crf: 18, preset: 'veryfast' },
        spine: { segments: [0, 2, 4].map((s, k) => ({ id: `c${k}`, kind: 'clip', source: at('a.mp4'), in: s, out: s + 1.5, frames: 45, muted: true })) },
        audio_graph: { narration: [0, 1.5, 3].map((t, k) => ({ artifact: at('voice.wav'), start: t, in: 1 + k, out: 2.5 + k,
          level: { lufs: -20, gain_db: [-30, 30] } })) },
        segments_at_once: atOnce,
        measures_at_once: atOnce,
      };
      mkdirSync(at(`work-${name}`));
      execFileSync(process.execPath, [join(root, 'do-work/render-an-edit.mjs'), '--edl', JSON.stringify(edl),
        '--output', at(`${name}.mp4`), '--workdir', at(`work-${name}`)], { encoding: 'utf8' });
      return at(`${name}.mp4`);
    };
    const one = cut(1, 'one');
    const many = cut(3, 'many');
    assert.equal(md5(many, '0:v'), md5(one, '0:v'), 'the same picture');
    assert.equal(md5(many, '0:a'), md5(one, '0:a'), 'the same sound, so the same levels');
    const steps = readFileSync(at('work-many/stages.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    for (const k of [0, 1, 2]) assert.ok(steps.some((s) => s.stage === `clip c${k}` && s.seconds >= 0 && s.start > 1e9), `clip c${k} is timed`);
    assert.equal(steps.filter((s) => s.stage === 'measure lufs at once').length, 3, 'three stretches measured at once');
    assert.ok(!steps.some((s) => s.stage === 'measure lufs one'), 'none measured again one at a time');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
