// A made-up video (a test picture and a tone) in QuickTime big- and little-endian LPCM and in MP4 AAC: the sound read by
// ranges equals ffmpeg's own decode of the whole file, and only the sound's ranges (plus moov) are read. Needs ffmpeg.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, openSync, readSync, fstatSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { soundOfAVideo, alignedWav, audioSpecificConfig } from '../read-data/sound-of-a-video.mjs';

let ffmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpeg = false; }
const pcm = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-f', 's16le', '-ac', '2', '-ar', '48000', '-'], { maxBuffer: 1 << 26 });
// The sound from `from` for `seconds` as ffmpeg -ss sees it on the timeline: what a sound consumer reads from the video.
const stretch = (file, from, seconds) => execFileSync('ffmpeg', ['-v', 'error', '-ss', String(from), '-t', String(seconds), '-i', file, '-map', 'a:0', '-f', 's16le', '-ac', '1', '-ar', '48000', '-'], { maxBuffer: 1 << 26 });
const loudest = buf => { let at = 0, best = 0; for (let i = 0; i + 2 <= buf.length; i += 2) { const v = Math.abs(buf.readInt16LE(i)); if (v > best) { best = v; at = i / 2; } } return at / 48000; };

for (const [name, codec] of [['big.mov', 'pcm_s16be'], ['little.mov', 'pcm_s16le'], ['in24.mov', 'pcm_s24le'], ['in24be.mov', 'pcm_s24be'], ['aac.mp4', 'aac']]) {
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

// A click every 1.37 s over a quiet tone; the sound starts on time, late (an empty edit), and with an AAC encoder delay.
for (const [name, codec, late] of [['aac.mp4', 'aac', 0], ['aac-late.mp4', 'aac', 0.3], ['in24.mov', 'pcm_s24le', 0], ['late.mov', 'pcm_s16le', 0.25]]) {
  test(`${name}: the aligned WAV keeps every sound at the video's time`, { skip: !ffmpeg && 'ffmpeg is not on this computer' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sound-of-a-video-'));
    try {
      const file = join(dir, name);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=120', ...(late ? ['-itsoffset', String(late)] : []),
        '-f', 'lavfi', '-i', 'aevalsrc=exprs=if(lt(mod(t\\,1.37)\\,0.002)\\,0.9\\,0)+0.01*sin(2*PI*300*t):s=48000:d=8', '-t', '6',
        '-c:v', 'libx264', '-bf', '2', '-c:a', codec, '-ac', '2', file]);
      const fd = openSync(file, 'r');
      const sound = await soundOfAVideo({ size: fstatSync(fd).size, readSpan: async (offset, length) => { const b = Buffer.alloc(length); return b.subarray(0, readSync(fd, b, 0, length, offset)); } });
      if (codec === 'aac') assert.ok(sound.start_s < 0 + late, 'the AAC encoder delay puts the first sample before its time');
      const wav = await alignedWav(sound, join(dir, 'aligned.wav'));
      for (const from of [1.0, 2.5, 3.9]) {
        assert.ok(Math.abs(loudest(stretch(file, from, 0.8)) - loudest(stretch(wav, from, 0.8))) <= 0.001, `the click near ${from} s is at the same time`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('the AAC config is found by walking the esds descriptors, not by the first 0x05 byte', () => {
  // ES_Descriptor (3) with ES id 0x0005, DecoderConfigDescriptor (4) whose bit rates hold 0x05 bytes, DecoderSpecificInfo (5)
  const config = [0x12, 0x10];
  const decoderSpecific = [0x05, config.length, ...config];
  const decoderConfig = [0x04, 13 + decoderSpecific.length, 0x40, 0x15, 0x00, 0x05, 0x05, 0x00, 0x05, 0x05, 0x05, 0x00, 0x05, 0x05, 0x05, ...decoderSpecific];
  const sl = [0x06, 1, 0x02];
  const es = [0x03, 3 + decoderConfig.length + sl.length, 0x00, 0x05, 0x00, ...decoderConfig, ...sl];
  const body = Buffer.from([0, 0, 0, 0, ...es]);
  const box = Buffer.concat([Buffer.from([0, 0, 0, 8 + body.length]), Buffer.from('esds'), body]);
  assert.deepEqual([...audioSpecificConfig(box, { body: 8, end: box.length })], config);
});

test('a file that is not MP4 or QuickTime is refused by name', async () => {
  const bytes = Buffer.from('not a video at all, just words');
  await assert.rejects(soundOfAVideo({ size: bytes.length, readSpan: async (o, l) => bytes.subarray(o, o + l) }), /not an MP4|no moov/);
});
