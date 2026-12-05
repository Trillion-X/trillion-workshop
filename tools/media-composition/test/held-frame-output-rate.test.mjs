// The real full-fit/blur/LUT graph must emit decodable held pictures, including
// one frame. Container nb_frames=1 can hide a zero-duration, nondecodable packet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const compose = fileURLToPath(new URL('../do-work/video-compose.mjs', import.meta.url));
const rates = ['30/1', '30000/1001', '60000/1001', '24000/1001', '120000/1001'];
const neutral = 'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n';

for (const [index, rate] of rates.entries()) {
  test(`a graded full-fit still decodes exactly at the declared rate from source ${rate}`, { timeout: 120000 }, t => {
    const folder = mkdtempSync(join(tmpdir(), 'held-frame-rate-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const source = join(folder, 'source.mp4'), cube = join(folder, 'neutral.cube');
    writeFileSync(cube, neutral);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=96x64:rate=${rate}:duration=116`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-pix_fmt', 'yuv420p', source]);
    for (const count of [1, 12]) {
      const output = join(folder, `held-${count}.mp4`), work = join(folder, `pieces-${count}`);
      mkdirSync(work);
      const edl = { encode: { width: 108, height: 192, fps: '30/1', crf: 12, preset: 'ultrafast' },
        spine: { segments: [{ id: 'held', kind: 'clip', source, frames: count, still: { at: 114.567 }, muted: true,
          matrix: 'bt709', reframe: { fill_mode: 'blur', fill_blur: 40, fill_dim: 0.45 },
          grade: 'format=gbrp16le,' + Array(3).fill(`lut3d=file=${cube}`).join(',') }] } };
      const original = JSON.stringify(edl);
      const result = spawnSync(process.execPath, [compose, '--edl', original, '--out', output, '--workdir', work], { encoding: 'utf8', timeout: 90000 });
      assert.equal(result.status, 0, result.stderr);
      for (const file of [join(work, 'seg000.mp4'), output]) {
        const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries',
          'stream=codec_type,duration,nb_read_frames,avg_frame_rate', '-of', 'json', file], { encoding: 'utf8' }));
        const video = probe.streams.find(stream => stream.codec_type === 'video');
        assert.equal(Number(video?.nb_read_frames), count, `${file} must decode the requested pictures, not merely contain a packet`);
        if (file !== output) {
          // The piece is the held-frame contract. A whole one-frame movie's
          // final AAC mux may have its separate priming/trim metadata.
          assert.equal(video.avg_frame_rate, '30/1');
          assert.ok(Math.abs(Number(video.duration) - count / 30) < 1e-5);
        }
        assert.ok(probe.streams.some(stream => stream.codec_type === 'audio' && Number(stream.duration) > 0), 'the silent track survives');
      }
      assert.equal(JSON.stringify(edl), original, 'source time, filters and editorial settings are unchanged');
    }
  });
}

test('the shared hold clock preserves a two-source split for its full declared duration', { timeout: 120000 }, t => {
  const folder = mkdtempSync(join(tmpdir(), 'held-split-rate-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const source = join(folder, 'source.mp4'), cube = join(folder, 'neutral.cube'), output = join(folder, 'split.mp4'), work = join(folder, 'pieces');
  mkdirSync(work);
  writeFileSync(cube, neutral);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=120000/1001:duration=3',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-pix_fmt', 'yuv420p', source]);
  const edl = { encode: { width: 128, height: 72, fps: '30/1', crf: 0, preset: 'ultrafast' },
    spine: { segments: [{ id: 'held-pair', kind: 'split', layout: 'h', still: { duration: 0.4 },
      sources: [0.567, 1.567].map(at => ({ source, in: at, matrix: 'bt709', grade: `lut3d=file=${cube}` })) }] } };
  const result = spawnSync(process.execPath, [compose, '--edl', JSON.stringify(edl), '--out', output, '--workdir', work], { encoding: 'utf8', timeout: 90000 });
  assert.equal(result.status, 0, result.stderr);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=duration,nb_read_frames,avg_frame_rate', '-of', 'json', join(work, 'seg000.mp4')], { encoding: 'utf8' })).streams[0];
  assert.equal(Number(probe.nb_read_frames), 12);
  assert.equal(probe.avg_frame_rate, '30/1');
  assert.ok(Math.abs(Number(probe.duration) - 0.4) < 1e-5);
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', output, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const bytes = 128 * 72 * 3;
  assert.equal(pixels.length, bytes * 12);
  for (let i = 1; i < 12; i++) assert.deepEqual(pixels.subarray(i * bytes, (i + 1) * bytes), pixels.subarray(0, bytes), 'both source pictures remain held');
});
