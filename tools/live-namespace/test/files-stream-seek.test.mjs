// A seek into a small group of pictures reads the group's own bytes from Files, not the 2 MiB blocks it lies in.
// The Files road is a fake over one generated file (ffmpeg, a key frame every 4 frames, like a 540p copy); no account, network or
// real recording is reached. Skipped where ffmpeg or ffprobe is missing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { streamServer } from '../do-work/files-stream.mjs';
import { released } from '../tests/released-callers.mjs';

const have = tool => { try { execFileSync(tool, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const identity = '1f:' + 'ab'.repeat(32);
const block = 2 * 1024 * 1024;

test('a seek to a key frame whose group is under a block reads about the group, not whole blocks', { skip: !(have('ffmpeg') && have('ffprobe')) }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'stream-seek-'));
  released(['test'], { folder });
  const file = join(folder, 'copy.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=60', '-t', '12', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-crf', '12', '-g', '4', '-keyint_min', '4', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file]);
  const bytes = readFileSync(file);
  assert.ok(bytes.length > 6 * block, 'the generated file is a few blocks long (' + bytes.length + ' bytes)');
  const packets = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pos,flags', '-of', 'json', file]))
    .packets.map(packet => ({ at: Number(packet.pos), key: packet.flags.startsWith('K') })).filter(packet => packet.key);
  // Two key frames well inside the file whose group crosses a block's end.
  const seeks = [];
  for (let at = 0; at + 1 < packets.length && seeks.length < 2; at++) {
    const first = packets[at].at, next = packets[at + 1].at;
    if (first > 2 * block && next - first < block / 2 && Math.floor(first / block) !== Math.floor((next - 1) / block)) seeks.push({ first, next });
  }
  assert.equal(seeks.length, 2, 'two groups cross a block boundary');
  const reads = [];
  const read = async (id, offset, length) => {
    reads.push({ offset, length });
    return { total: bytes.length, bytes: bytes.subarray(offset, Math.min(bytes.length, offset + length)) };
  };
  const { server, route } = streamServer({ identities: [identity], read, caller: 'test', proxy_folder: folder, backfill: () => {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + route + identity;
  const seek = async ({ first, next }) => {
    const controller = new AbortController();
    const response = await fetch(url, { headers: { range: 'bytes=' + first + '-' }, signal: controller.signal });
    let got = 0;
    for await (const part of response.body) { got += part.length; if (got >= next - first) break; }
    controller.abort();
    return got;
  };
  try {
    await seek(seeks[0]);   // the index (the header) is read once for the recording
    const before = reads.length;
    const served = await seek(seeks[1]);
    await new Promise(resolve => setTimeout(resolve, 200));
    const asked = reads.slice(before);
    const group = seeks[1].next - seeks[1].first;
    assert.ok(served >= group, 'the whole group was served');
    // The first read of the seek is the group's own bytes. What follows is the open range earning read-ahead by what it takes past
    // the group (pieces that double, never whole blocks while it stays small).
    assert.deepEqual(asked[0], { offset: seeks[1].first, length: group });
    assert.ok(!asked.some(one => one.length === block && one.offset % block === 0), 'no whole block was read: ' + JSON.stringify(asked));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
