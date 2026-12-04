// A seek that lands on a key frame of the picture reads its group of pictures at once (files-stream.mjs `groupEnd`,
// audio-only.mjs `keyframesOf`): a one-frame grab gets the same frame as ffmpeg on the file, its group is asked at once as runs,
// and it reads no more than that group past what it needs to open the recording.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { streamServer } from '../do-work/files-stream.mjs';
import { indexOf, keyframesOf } from '../do-work/audio-only.mjs';
import { released } from './released-callers.mjs';
released(['unnamed']);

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

const frameOf = (input, at) => new Promise(resolve => {
  const run = spawn('ffmpeg', ['-v', 'error', '-ss', at, '-i', input, '-frames:v', '1', '-f', 'md5', '-']);
  let out = '';
  run.stdout.on('data', part => { out += part; });
  run.on('close', () => resolve(out.trim()));
});

test('the key frames are where ffprobe finds the key frame packets', { skip: !ffmpeg && 'ffmpeg is not here' }, async () => {
  const file = recording();
  const source = readFileSync(file);
  const { moov } = await indexOf(async (at, length) => source.subarray(at, at + length), source.length);
  const probed = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pos,flags', '-of', 'csv=p=0', file])
    .stdout.toString().trim().split('\n').map(line => line.split(',')).filter(([, flags]) => flags?.startsWith('K')).map(([pos]) => Number(pos));
  assert.deepEqual(keyframesOf(moov), probed.sort((a, b) => a - b));
  assert.equal(probed.length, 4);
});

test('a one-frame grab seeked into a long group reads that group at once, in a call or two, and the same frame',
  { skip: !ffmpeg && 'ffmpeg is not here' }, async () => {
    const file = recording();
    const source = readFileSync(file);
    const identity = '1f:' + createHash('sha256').update(source).digest('hex');
    const { moov } = await indexOf(async (at, length) => source.subarray(at, at + length), source.length);
    const keys = keyframesOf(moov);
    let bytes = 0, inFlight = 0, most = 0;
    const calls = [];
    const read = async (id, offset, length) => {
      bytes += length;
      calls.push(offset);
      inFlight++;
      most = Math.max(most, inFlight);
      // Files waits before its first byte; each call then moves at its own pace.
      await new Promise(resolve => setTimeout(resolve, 100 + length / 30000));
      inFlight--;
      return { total: source.length, bytes: Buffer.from(source.subarray(offset, offset + length)) };
    };
    const { server, route } = streamServer({ identities: [identity], read, waitSeconds: 30 });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = 'http://127.0.0.1:' + server.address().port + route + identity;
      // 12.5 s is in the group from the key frame at 10 s to the one at 15 s.
      assert.equal(await frameOf(url, '12.5'), await frameOf(file, '12.5'));
      const group = keys[3] - keys[2];
      // The group is asked at once, as runs of up to 32 MiB (one call for these 19 MB), not earned a call at a time.
      const inGroup = calls.filter(offset => offset >= keys[2] - 4 * 1024 * 1024 && offset < keys[3]);
      assert.ok(inGroup.length <= 2, `the group took ${inGroup.length} calls: ${inGroup}`);
      assert.ok(most >= 1);
      // The recording's opening (its first bytes and index) and the group, block-aligned: never a second group.
      assert.ok(bytes <= group + 8 * 1024 * 1024, `read ${bytes} for a group of ${group}`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
