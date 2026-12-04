// do-work/aligned-sound-of-a-video.mjs given a Files stream address reads the sound through the stream's sound-only file
// (live-namespace do-work/audio-only.mjs, `<identity>/audio`), and writes the same WAV, with the same start_s, as ffmpeg
// reading the recording itself (the local-file road): sound on time, late (an empty edit), and with AAC's encoder delay; LPCM
// late. A recording with no sound track is refused with the stream's reason, never read whole. Needs ffmpeg.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alignedSoundOfAVideo } from '../do-work/aligned-sound-of-a-video.mjs';
import { streamServer } from '../../live-namespace/do-work/files-stream.mjs';
import { released } from '../../live-namespace/tests/released-callers.mjs';

released(['unnamed', 't']);

let ffmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpeg = false; }
const pcm = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 's16le', '-'], { maxBuffer: 1 << 28 });

for (const [name, codec, late] of [['aac.mp4', 'aac', 0], ['aac-late.mp4', 'aac', 0.04], ['late.mov', 'pcm_s16le', 0.25]]) {
  test(`${name}: through the stream's sound-only file, the same aligned WAV and start_s as ffmpeg reading the recording itself`,
    { skip: !ffmpeg && 'ffmpeg is not on this computer' }, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'aligned-sound-stream-'));
      try {
        const file = join(dir, name);
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=60', ...(late ? ['-itsoffset', String(late)] : []),
          '-f', 'lavfi', '-i', 'aevalsrc=exprs=if(lt(mod(t\\,1.37)\\,0.002)\\,0.9\\,0)+0.01*sin(2*PI*300*t):s=48000:d=8', '-t', '6',
          '-c:v', 'libx264', '-bf', '2', '-b:v', '20M', '-c:a', codec, '-ac', '2', file]);
        const local = await alignedSoundOfAVideo(file, join(dir, 'local.wav'));
        assert.equal(local.road, 'local-file');
        // A made-up Files over the recording's bytes, read through the stream.
        const source = readFileSync(file);
        const identity = '1f:' + createHash('sha256').update(source).digest('hex');
        const read = async (id, offset, length) => {
          if (id !== identity || offset + length > source.length) throw Object.assign(new Error('refused'), { permanent: true });
          return { total: source.length, bytes: Buffer.from(source.subarray(offset, offset + length)) };
        };
        const { server, route } = streamServer({ identities: [identity], read });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
          const streamed = await alignedSoundOfAVideo('http://127.0.0.1:' + server.address().port + route + identity + '?caller=t',
            join(dir, 'stream.wav'));
          assert.equal(streamed.road, 'stream-audio');
          assert.ok(Math.abs(streamed.start_s - local.start_s) < 1e-6, `start_s ${streamed.start_s} against ${local.start_s}`);
          assert.ok(Math.abs(streamed.start_s - late) < 0.03, `start_s ${streamed.start_s} where the sound began ${late} s in`);
          assert.ok(pcm(join(dir, 'stream.wav')).equals(pcm(join(dir, 'local.wav'))), 'the same samples at the same times');
          assert.ok(streamed.read_bytes < source.length, 'the picture is not all read');
        } finally { server.closeAllConnections(); server.close(); }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
}

test('a recording with no sound track is refused with the stream\'s reason, and an address that is not a stream is refused',
  { skip: !ffmpeg && 'ffmpeg is not on this computer' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aligned-sound-stream-'));
    try {
      const file = join(dir, 'silent.mp4');
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=30', '-t', '1', '-c:v', 'libx264', file]);
      const source = readFileSync(file);
      const identity = '1f:' + createHash('sha256').update(source).digest('hex');
      const read = async (id, offset, length) => ({ total: source.length, bytes: Buffer.from(source.subarray(offset, offset + length)) });
      const { server, route } = streamServer({ identities: [identity], read });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        await assert.rejects(alignedSoundOfAVideo('http://127.0.0.1:' + server.address().port + route + identity, join(dir, 'x.wav')), /no sound track/);
      } finally { server.closeAllConnections(); server.close(); }
      await assert.rejects(alignedSoundOfAVideo('https://video.example/watch?v=1', join(dir, 'y.wav')), /Files stream address/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
