// A complete last picture and its sound must survive the actual segment, concat, narration and final MP4 owners.
// These are synthetic clips, never a production edit or a speech/face/model inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const compose = fileURLToPath(new URL('../do-work/video-compose.mjs', import.meta.url));
const shapeOwner = fileURLToPath(new URL('../../read-a-videos-shape/do-work/read_videos_shape.py', import.meta.url));
const expectedRate = rate => {
  const [num, den = '1'] = rate.split('/').map(Number);
  return num / Number(den);
};
const kept = process.env.WS4_COMPOSITOR_CLOCK_PROOF;
const ff = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { timeout: 30000 });
const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_frames', '-show_packets',
  '-show_entries', 'stream=codec_type,avg_frame_rate,time_base,start_time,duration,nb_frames:frame=media_type,best_effort_timestamp_time:packet=codec_type,pts_time,dts_time,duration_time',
  '-of', 'json', file], { encoding: 'utf8', timeout: 30000 }));

function inspect(file, frames, rate, completeSound = false) {
  const observed = probe(file);
  const entries = observed.packets_and_frames ?? [...(observed.frames ?? []), ...(observed.packets ?? [])];
  const video = observed.streams.find(row => row.codec_type === 'video');
  const audio = observed.streams.find(row => row.codec_type === 'audio');
  const times = entries.filter(row => row.media_type === 'video').map(row => Number(row.best_effort_timestamp_time));
  const packets = entries.filter(row => row.codec_type === 'video');
  const fps = expectedRate(rate), length = frames / fps;
  const [, scale] = video.time_base.split('/').map(Number), tick = 1 / scale;
  assert.equal(times.length, frames, `${file} must decode every requested frame`);
  assert.ok(Math.abs(expectedRate(video.avg_frame_rate) - fps) < fps * 1e-6, `${file}: ${video.avg_frame_rate}, wanted ${rate}`);
  assert.ok(Math.abs(Number(video.start_time)) < tick, `${file} must keep the normalized picture start`);
  assert.ok(Math.abs(Number(video.duration) - length) <= tick, `${file} must keep the complete final frame`);
  times.forEach((time, index) => assert.ok(Math.abs(time - index / fps) <= tick + 1e-6, `${file} frame ${index}: ${time}`));
  packets.forEach(packet => assert.ok(Math.abs(Number(packet.duration_time) - 1 / fps) <= tick + 1e-6,
    `${file} packet at ${packet.pts_time} has shortened duration ${packet.duration_time}`));
  // MP4's default movie clock describes the audio edit in milliseconds. The decoded coverage and
  // actual audible tail below are the sample-level check; requiring sub-millisecond metadata is wrong.
  if (completeSound) assert.ok(audio && Number(audio.duration) >= length - .001, `${file} must keep sound through the picture's end`);
  return { video, audio, times, packets };
}

const cases = [
  { name: 'ordinary-one-frame-silence', rate: '30/1', counts: [1], sound: 'silent' },
  { name: 'graded-held-one-frame', rate: '30/1', counts: [1], sound: 'silent', still: true },
  { name: 'integral-silence', rate: '12/1', counts: [6], sound: 'silent' },
  { name: 'integral-narration', rate: '12/1', counts: [6], sound: 'narration' },
  { name: 'integral-source-sound', rate: '12/1', counts: [6], sound: 'source' },
  { name: 'fractional-silence', rate: '24000/1001', counts: [7], sound: 'silent' },
  { name: 'fractional-narration', rate: '24000/1001', counts: [7], sound: 'narration' },
  { name: 'fractional-two-clips', rate: '24000/1001', counts: [7, 5], sound: 'narration' },
  { name: 'narration-keeps-leading-gap-and-tail', rate: '12/1', counts: [6], sound: 'narration', gap: .06 },
  { name: 'reordered-h264-packets', rate: '30/1', counts: [9], sound: 'narration', preset: 'medium' },
  { name: 'fractional-reordered-join', rate: '30000/1001', counts: [9, 8], sound: 'narration', preset: 'medium' },
  { name: 'fractional-reordered-source-tail', rate: '30000/1001', counts: [8], sound: 'source', preset: 'medium' },
  { name: 'fractional-reordered-source-join', rate: '30000/1001', counts: [9, 8], sound: 'source', preset: 'medium' },
  { name: 'transition-picture-with-separate-narration', rate: '12/1', counts: [8, 8], overlap: 3, sound: 'narration' },
];

for (const scenario of cases) {
  test(`complete compositor clock: ${scenario.name}`, { timeout: 90000 }, t => {
    const folder = kept ? join(resolve(kept), scenario.name) : mkdtempSync(join(tmpdir(), 'complete-cut-clock-'));
    if (kept) mkdirSync(folder, { recursive: true });
    else t.after(() => rmSync(folder, { recursive: true, force: true }));
    const at = name => join(folder, name), fps = expectedRate(scenario.rate);
    const frames = scenario.counts.reduce((a, b) => a + b, 0) - (scenario.overlap ?? 0), length = frames / fps;
    const maxClip = Math.max(...scenario.counts) / fps;
    const source = at('source.mkv');
    // The audio begins before the video, as in the concrete mask consumer regression. Picture in/out is source-clock time.
    ff(['-copyts', '-f', 'lavfi', '-i', `sine=frequency=997:sample_rate=48000:duration=${1 + Math.max(length, maxClip)}`,
      '-itsoffset', '1', '-f', 'lavfi', '-i', `testsrc2=size=96x64:rate=${scenario.rate}:duration=${maxClip}`,
      '-map', '1:v', '-map', '0:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', source]);
    const edl = { encode: { width: 96, height: 64, fps: scenario.rate, crf: 0, preset: scenario.preset ?? 'ultrafast' },
      segments_at_once: 1,
      spine: { segments: scenario.counts.map((count, index) => ({ id: `clip-${index}`, kind: 'clip', source,
        in: 1, out: 1 + count / fps, frames: count, muted: scenario.sound !== 'source' })) } };
    if (scenario.still) {
      const cube = at('neutral.cube');
      writeFileSync(cube, 'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n');
      edl.encode.width = 64; edl.encode.height = 96;
      Object.assign(edl.spine.segments[0], { still: { at: 1 }, matrix: 'bt709',
        reframe: { fill_mode: 'blur', fill_blur: 40, fill_dim: .45 },
        grade: `format=gbrp16le,${Array(3).fill(`lut3d=file=${cube}`).join(',')}` });
    }
    if (scenario.overlap) edl.spine.transitions = [{ renderer: 'xfade', spec: 'fade', duration: scenario.overlap / fps }];
    if (scenario.sound === 'narration') edl.audio_graph = { narration: [{ artifact: source,
      in: 1, out: 1 + length - (scenario.gap ?? 0), start: scenario.gap ?? 0, role: 'voice' }] };
    const original = `${JSON.stringify(edl, null, 2)}\n`;
    writeFileSync(at('edit.json'), original);
    mkdirSync(at('stages'));
    const command = spawnSync(process.execPath, [compose, '--edl', at('edit.json'), '--out', at('cut.mp4'), '--workdir', at('stages')],
      { encoding: 'utf8', timeout: 60000, env: { ...process.env, FFMPEG_PROGRAM: 'ffmpeg' } });
    if (kept) {
      writeFileSync(at('stdout.txt'), command.stdout ?? '');
      writeFileSync(at('stderr.txt'), command.stderr ?? '');
    }
    assert.equal(command.status, 0, command.stderr);
    assert.equal(readFileSync(at('edit.json'), 'utf8'), original, 'the renderer must not change editorial data');
    const stages = {};
    scenario.counts.forEach((count, index) => { stages[`seg${String(index).padStart(3, '0')}`] = inspect(at(`stages/seg${String(index).padStart(3, '0')}.mp4`), count, scenario.rate); });
    stages.spine = inspect(at('stages/spine.mp4'), frames, scenario.rate);
    if (scenario.sound === 'narration') stages.narrated = inspect(at('stages/narrated.mp4'), frames, scenario.rate);
    stages.final = inspect(at('cut.mp4'), frames, scenario.rate, true);
    // Call the existing strict owner unchanged; this is a consumer check, not a replacement for its contract.
    const strict = JSON.parse(execFileSync('python3', ['-c',
      'import importlib.util,json,sys; s=importlib.util.spec_from_file_location("shape",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(json.dumps(m.probe_frame_grid(sys.argv[2],.001)))',
      shapeOwner, at('cut.mp4')], { encoding: 'utf8', timeout: 30000 }));
    assert.equal(strict.frames, frames);
    assert.ok(Math.abs(strict.fps - fps) < fps * 1e-6);
    const raw = ff(['-i', at('cut.mp4'), '-map', '0:a:0', '-vn', '-af', 'aresample=async=1:first_pts=0', '-ar', '48000', '-ac', '1', '-f', 'f32le', '-']);
    const sound = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    assert.ok(sound.length >= Math.round(length * 48000), 'decoded sound must cover the complete picture');
    const rms = (a, b) => {
      const selected = sound.subarray(Math.floor(a * 48000), Math.floor(b * 48000));
      assert.ok(selected.length > 0);
      return Math.sqrt(selected.reduce((sum, sample) => sum + sample * sample, 0) / selected.length);
    };
    const tailRms = rms(Math.max(0, length - .005), length);
    if (scenario.sound === 'silent') assert.ok(tailRms < 1e-6, 'intentional silence stays silent');
    else assert.ok(tailRms > .02, 'the last five milliseconds of requested source sound must remain audible');
    if (scenario.gap) assert.ok(rms(.002, scenario.gap - .01) < .001, 'the declared leading gap stays silent');
    if (kept) writeFileSync(at('proof.json'), `${JSON.stringify({ scenario, source, frames, length, stages, strict, tail_rms: tailRms,
      decoded_audio_samples: sound.length, edit_unchanged: true, production_media: false, model_inference: false }, null, 2)}\n`);
  });
}
