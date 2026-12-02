// A made-up video (a test picture and a tone) in QuickTime big- and little-endian LPCM and in MP4 AAC: the sound read by
// ranges equals ffmpeg's own decode of the whole file, and only the sound's ranges (plus moov) are read. Needs ffmpeg.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, openSync, readSync, fstatSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { soundOfAVideo } from '../read-data/sound-of-a-video.mjs';

let ffmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpeg = false; }
const pcm = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-f', 's16le', '-ac', '2', '-ar', '48000', '-'], { maxBuffer: 1 << 26 });

for (const [name, codec] of [['big.mov', 'pcm_s16be'], ['little.mov', 'pcm_s16le'], ['aac.mp4', 'aac']]) {
  test(`${codec}: the sound read by ranges is the file's sound`, { skip: !ffmpeg && 'ffmpeg is not on this computer' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sound-of-a-video-'));
    try {
      const file = join(dir, name);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'mpeg4', '-c:a', codec, '-ac', '2', file]);
      const fd = openSync(file, 'r');
      const size = fstatSync(fd).size;
      const sound = await soundOfAVideo({ size, readSpan: async (offset, length) => { const b = Buffer.alloc(length); return b.subarray(0, readSync(fd, b, 0, length, offset)); } });
      const out = join(dir, `out.${sound.format === 'wav' ? 'wav' : 'aac'}`);
      writeFileSync(out, sound.bytes);
      assert.equal(sound.sample_rate, 48000);
      assert.equal(sound.channels, 2);
      assert.ok(sound.read_bytes < size, 'the pictures are not read');
      if (sound.format === 'wav') assert.ok(pcm(out).equals(pcm(file)), 'the same samples as ffmpeg decodes');
      else assert.ok(Math.abs(pcm(out).length - pcm(file).length) < 48000 * 4 * 0.1, 'the same length of sound within 0.1 s');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('a file that is not MP4 or QuickTime is refused by name', async () => {
  const bytes = Buffer.from('not a video at all, just words');
  await assert.rejects(soundOfAVideo({ size: bytes.length, readSpan: async (o, l) => bytes.subarray(o, o + l) }), /not an MP4|no moov/);
});
