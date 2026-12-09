// The key frames of a recording's picture are read from its index (audio-only.mjs `keyframesOf`) where ffprobe finds them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexOf, keyframesOf } from '../do-work/audio-only.mjs';

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const folder = ffmpeg ? mkdtempSync(join(tmpdir(), 'keyframe-reads-')) : null;

/** 20 s of 720p at 30 Mbit/s with a key frame every 5 s (groups of about 19 MB), and a sound track, its index at the end. */
function recording() {
  const file = join(folder, 'long-groups.mp4');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=20', '-f', 'lavfi', '-i',
    'sine=frequency=330:sample_rate=48000:duration=20', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '30M', '-maxrate', '30M',
    '-bufsize', '60M', '-g', '150', '-c:a', 'aac', '-b:a', '128k', file]);
  assert.equal(made.status, 0, String(made.stderr));
  return file;
}

test('the key frames are where ffprobe finds the key frame packets', { skip: !ffmpeg && 'ffmpeg is not here' }, async () => {
  const file = recording();
  const source = readFileSync(file);
  const { moov } = await indexOf(async (at, length) => source.subarray(at, at + length), source.length);
  const probed = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pos,flags', '-of', 'csv=p=0', file])
    .stdout.toString().trim().split('\n').map(line => line.split(',')).filter(([, flags]) => flags?.startsWith('K')).map(([pos]) => Number(pos));
  assert.deepEqual(keyframesOf(moov), probed.sort((a, b) => a - b));
  assert.equal(probed.length, 4);
});

// "a one-frame grab seeked into a long group reads that group at once, in a call or two" went with that behaviour: 2c8e20c
// (Dec 3 2026) made a seek read its first bytes and earn more by what the decoder takes, not its whole group (test
// files-stream-ramp.test.mjs holds the new rule; dec8-g10 lead's rule b).
