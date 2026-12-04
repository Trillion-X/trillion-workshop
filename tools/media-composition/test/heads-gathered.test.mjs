// A fit's heads read their two full-size pictures from gathered reads (the 16-bit one in the same read as the fit's frames and
// kept in memory, the shown one in one more), and the shown picture is the very pixels a grab of its own makes: two reads of
// the original a time instead of three.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { headsAt, matchShots } from '../do-work/match-shots.mjs';

const pixels = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb48le', '-'], { maxBuffer: 1 << 26 });

test('the heads of a fit are read with its frames and are the pixels of their own grabs', { timeout: 600_000 }, async () => {
  const made = tempFolder(join(tmpdir(), 'heads-gathered-'));
  const log = join(made, 'log-like.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=3,eq=contrast=0.38:brightness=-0.05:saturation=0.1',
    '-pix_fmt', 'yuv420p', log]);
  const reader = join(made, 'reader.sh');
  writeFileSync(reader, '#!/bin/sh\necho "head 10 6 18 20"\necho "head 60 10 12 14"\n');
  chmodSync(reader, 0o755);
  const look = 'eq=contrast=1.22:brightness=0.01:saturation=1.45:gamma=0.97,curves=preset=medium_contrast';
  const edl = { encode: { width: 320, height: 180, fps: '24/1' }, spine: { segments: [{ id: 'a', kind: 'clip', source: log, in: 0, out: 3, grade: look, shot_match: { group: 'cut' } }] } };
  const rules = { samples: 3, edge_s: 0.25, target: { median_L: 58, cast: [0, 0], skin_hue: 55 }, tolerance: { median_L: 4, cast: 3, skin_hue: 8 }, person_reader: { argv: [reader] } };
  const folder = join(made, 'fit');
  const out = await matchShots(edl, folder, rules);
  assert.ok(out.moves.a.before_look, 'the clip is fitted before its look');
  const times = [0.25, 1.5, 2.75];
  for (const [k, t] of times.entries()) {
    const own = join(made, 'own');
    await headsAt(log, t, ['format=yuv420p', look], { argv: [reader] }, own, `a-head-${k}`, ['format=rgb48le']);
    assert.deepEqual(pixels(join(folder, `a-head-${k}.png`)), pixels(join(own, `a-head-${k}.png`)), `the shown picture at ${t} s`);
    assert.ok(!existsSync(join(folder, `a-head-${k}.raw.png`)), `the 16-bit picture at ${t} s stays in memory`);
  }
  assert.ok(readFileSync(join(folder, 'a-head-0.png')).length > 0);
});
