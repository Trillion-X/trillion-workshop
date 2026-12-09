// Read-ahead follows what the caller consumes: a single-frame seek or a header probe reads about what it takes, and a sequential
// decode still reads the whole recording. A 10-bit H.265 file made here (ffmpeg, long group of pictures) is served through a fake
// Files road; every request's bytes handed on and bytes read from Files are in the stream's range log. Skipped without libx265.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { streamServer } from '../do-work/files-stream.mjs';

const run = promisify(execFile);
const have = (() => { try { return execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).includes('libx265'); } catch { return false; } })();
const identity = '1f:' + 'cd'.repeat(32);
const MiB = 1024 * 1024;

test('seeks and probes read about what they take; a sequential decode reads the whole recording', { skip: !have, timeout: 240000 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'stream-ramp-'));
  const file = join(folder, 'long-group.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24,noise=alls=40:allf=t', '-t', '24', '-c:v', 'libx265',
    '-pix_fmt', 'yuv420p10le', '-preset', 'ultrafast', '-x265-params', 'keyint=96:min-keyint=96:bitrate=40000:vbv-maxrate=40000:vbv-bufsize=80000:log-level=error',
    '-tag:v', 'hvc1', '-movflags', '+faststart', file]);
  const bytes = readFileSync(file);
  assert.ok(bytes.length > 64 * MiB, 'the file is longer than a whole read-ahead window (' + bytes.length + ' bytes)');
  const read = async (id, offset, length) => ({ total: bytes.length, bytes: bytes.subarray(offset, Math.min(bytes.length, offset + length)) });
  const log = join(folder, 'ranges.jsonl');
  // The test starts the stream, so it releases its own caller as the lead of its own work (files-stream.mjs `release`, since
  // Files stream version 7 refuses a caller no lead released).
  const { server, route } = streamServer({ identities: [identity], read, caller: 'test', proxy_folder: folder, backfill: () => {}, range_log: log,
    release: { lane: 'files-stream-ramp-test', lead: 'the test' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + route + identity;
  try {
    for (const t of [4.1, 12.1, 20.1]) await run('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(t), '-i', url, '-frames:v', '1', '-f', 'null', '-']);
    const seeks = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.ok(seeks.length >= 6, 'each seek opened the recording and then seeked');
    for (const one of seeks) {
      assert.ok(one.files_bytes <= one.handed_bytes + 8 * MiB,
        'a request read ' + one.files_bytes + ' bytes from Files for the ' + one.handed_bytes + ' it handed on (' + one.range + ')');
    }
    const before = seeks.length;
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-i', url, '-f', 'null', '-'], { maxBuffer: 1 << 24 });
    await new Promise(resolve => setTimeout(resolve, 300));
    const all = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).slice(before);
    assert.equal(all.reduce((sum, one) => sum + one.handed_bytes, 0) >= bytes.length, true, 'the sequential decode was handed the whole recording');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
