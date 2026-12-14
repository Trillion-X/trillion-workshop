// The public layering caller keeps a decoded source grid, or refuses before it can silently retime the video.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { renderEdl } from '../do-work/render-an-edit.mjs';
import { readFrameGrid } from '../../read-a-videos-shape/do-work/read-frame-grid.mjs';
import { pythonForTests } from '../../../test-helpers/python-environment.mjs';

const python = pythonForTests('default');
const previousPython = process.env.WORKSHOP_TEST_PYTHON;
before(() => { process.env.WORKSHOP_TEST_PYTHON = python; });
after(() => {
  if (previousPython === undefined) delete process.env.WORKSHOP_TEST_PYTHON;
  else process.env.WORKSHOP_TEST_PYTHON = previousPython;
});

const here = dirname(fileURLToPath(import.meta.url));
const caller = resolve(here, '../do-work/layer-over-video.mjs');
const side = 64, frames = 30, rate = 48000;
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], {maxBuffer: 8 * 1024 * 1024});
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const probe = path => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries',
  'format=duration,start_time:stream=index,codec_type,codec_name,avg_frame_rate,r_frame_rate,time_base,start_pts,duration_ts,duration,nb_read_frames,sample_rate,channels',
  '-of', 'json', path], {encoding: 'utf8'}));
const secondsAt = fps => frames / (Number(fps.split('/')[0]) / Number(fps.split('/')[1]));

// `phone` is a constant-rate H.264/AAC MP4 as a phone writes it: its sound may run a little past its last picture.
function fixture(name, {fps = '30/1', variable = false, phone = false, audioStart = 0, audioTail = 0, videoStart = 0} = {}) {
  const kept = process.env.MIXER_GRID_EVIDENCE_DIR;
  const folder = kept ? join(resolve(kept), name) : tempFolder(join(tmpdir(), 'layer-source-grid-'));
  if (kept) mkdirSync(folder, {recursive: true});
  const at = name => join(folder, name), source = at(variable || phone ? 'source.mp4' : 'source.mkv');
  assert.equal(existsSync(source), false, 'A retained fixture is never overwritten.');
  const raw = Buffer.alloc(frames * side * side * 3);
  for (let i = 0; i < frames; i++) raw.fill(20 + i * 7, i * side * side * 3, (i + 1) * side * side * 3);
  writeFileSync(at('pictures.rgb'), raw);
  const seconds = secondsAt(fps);
  const audioSeconds = seconds + videoStart + audioTail - audioStart;
  const audio = Buffer.alloc(Math.round(audioSeconds * rate) * 2);
  for (let i = 0; i < audio.length / 2; i++) {
    const t = i / rate;
    const quiet = [[.08, .12], [.21, .26], [.4, .47]].some(([a, b]) => t >= a && t < b);
    audio.writeInt16LE(quiet ? 0 : Math.round(Math.sin(2 * Math.PI * 997 * t) * .125 * 32767), i * 2);
  }
  writeFileSync(at('original.s16'), audio);
  const command = ['-copyts', '-itsoffset', String(videoStart), '-f', 'rawvideo', '-pix_fmt', 'rgb24',
    '-s', `${side}x${side}`, '-r', fps, '-i', at('pictures.rgb'), '-itsoffset', String(audioStart),
    '-f', 's16le', '-ar', String(rate), '-ac', '1', '-i', at('original.s16'),
    '-map', '0:v', '-map', '1:a', ...(variable ? ['-vf', 'settb=1/30000,setpts=PTS+if(between(N\\,10\\,19)\\,500\\,0)'] : []),
    '-fps_mode', 'passthrough', ...(variable ? ['-enc_time_base', '1:30000', '-c:v', 'libx264', '-bf', '0', '-c:a', 'aac']
      : phone ? ['-c:v', 'libx264', '-bf', '0', '-c:a', 'aac'] : ['-c:v', 'ffv1', '-c:a', 'pcm_s16le']), source];
  ff(...command);
  ff('-f', 'lavfi', '-i', `sine=frequency=3119:sample_rate=${rate}:duration=2`, '-c:a', 'pcm_s16le', at('layer.wav'));
  const result = {folder, at, source, fps, seconds, audioStart, fixtureCommand: ['ffmpeg', '-v', 'error', '-y', ...command], originalHash: hash(source)};
  return result;
}

function mix(f) {
  const command = [caller, '--video', f.source, '--sounds', JSON.stringify([{file: f.at('layer.wav'), start: 0, volume: 0}]),
    '--output', f.at('mixed.mp4')];
  const done = spawnSync(process.execPath, command, {encoding: 'utf8', timeout: 60000,
    env: {...process.env, XDG_CACHE_HOME: f.at('cache')}});
  return {command: [process.execPath, ...command], exit: done.status, stdout: done.stdout, stderr: done.stderr};
}

function pictureLevels(path) {
  const raw = ff('-i', path, '-map', '0:v:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-');
  assert.equal(raw.length % (side * side * 3), 0);
  const values = [];
  for (let offset = 0; offset < raw.length; offset += side * side * 3)
    values.push(raw.subarray(offset, offset + side * side * 3).reduce((sum, value) => sum + value, 0) / (side * side * 3));
  return values;
}

function sound(path, seconds) {
  const bytes = ff('-copyts', '-i', path, '-map', '0:a:0', '-af', `aresample=${rate}:async=1:first_pts=0`,
    '-ac', '1', '-t', String(seconds), '-f', 'f32le', '-');
  return Array.from({length: bytes.length / 4}, (_, i) => bytes.readFloatLE(i * 4));
}

const rms = values => Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length);
function assertSound(f, output) {
  const before = sound(f.source, f.seconds), after = sound(output, f.seconds);
  assert.equal(after.length, before.length);
  const start = Math.ceil((f.audioStart + .03) * rate), end = Math.floor((f.seconds - .02) * rate);
  const a = before.slice(start, end), b = after.slice(start, end);
  const cross = a.reduce((sum, value, i) => sum + value * b[i], 0) / a.length / rms(a) / rms(b);
  const gain = rms(b) / rms(a), tail = rms(after.slice(-480));
  // AAC can change a carrier's phase. Distinct voiced/silent spans establish timing without treating a lossy
  // encoder as a sample-identical path. Keep the raw waveform correlation in the receipt for comparison.
  const envelope = values => Array.from({length: Math.floor(values.length / 480)}, (_, i) => rms(values.slice(i * 480, (i + 1) * 480)));
  const ea = envelope(before), eb = envelope(after);
  const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
  const ma = mean(ea), mb = mean(eb), da = ea.map(v => v - ma), db = eb.map(v => v - mb);
  const aligned = da.reduce((sum, value, i) => sum + value * db[i], 0) / da.length / rms(da) / rms(db);
  assert.ok(aligned > .98, `Original source sound lost its voiced/silent timing: ${aligned}`);
  assert.ok(gain > .94 && gain < 1.06, `Original source sound changed gain: ${gain}`);
  assert.ok(tail > .05, `The original sound tail was lost: ${tail}`);
  if (f.audioStart > .05) assert.ok(rms(after.slice(0, Math.floor((f.audioStart - .03) * rate))) < .0001,
    'A delayed original source voice must not move before its original start.');
  return {samples: after.length, same_time_waveform_correlation: cross, same_time_envelope_correlation: aligned,
    gain_ratio: gain, final_10ms_rms: tail, envelope_10ms: {before: ea, after: eb}};
}

for (const fps of ['30/1', '30000/1001']) test(`whole-video layers retain the actual ${fps} frame grid and original sound`, {timeout: 60000}, () => {
  const f = fixture(`cfr-${fps.replace('/', '-')}`, {fps});
  let invalidSelectedInterpreter;
  if (fps === '30/1') {
    try {
      process.env.WORKSHOP_TEST_PYTHON = f.at('missing-explicit-python');
      invalidSelectedInterpreter = mix(f);
      assert.notEqual(invalidSelectedInterpreter.exit, 0);
      assert.match(invalidSelectedInterpreter.stderr, /decoded-frame reader.*ENOENT/);
      assert.equal(existsSync(f.at('mixed.mp4')), false);
      assert.equal(hash(f.source), f.originalHash);
    } finally { process.env.WORKSHOP_TEST_PYTHON = python; }
  }
  const done = mix(f);
  assert.equal(done.exit, 0, done.stderr);
  const output = f.at('mixed.mp4'), facts = probe(output), picture = facts.streams.find(row => row.codec_type === 'video');
  assert.equal(picture.avg_frame_rate, fps);
  assert.equal(Number(picture.nb_read_frames), frames);
  assert.ok(Math.abs(Number(picture.duration) - f.seconds) < .0000011);
  const before = pictureLevels(f.source), after = pictureLevels(output);
  assert.equal(after.length, before.length);
  after.forEach((value, index) => assert.ok(Math.abs(value - before[index]) < 3, `Frame ${index} was moved or replaced: ${value} vs ${before[index]}`));
  const audio = assertSound(f, output);
  assert.equal(hash(f.source), f.originalHash);
  writeFileSync(f.at('receipt.json'), JSON.stringify({fixtureCommand: f.fixtureCommand, done,
    python_profile: 'default', selected_test_python: python, invalidSelectedInterpreter,
    sourceGrid: readFrameGrid(f.source), input: probe(f.source), output: facts, pictureLevels: {before, after},
    audio, source_sha256: f.originalHash, output_sha256: hash(output)}, null, 2) + '\n');
});

test('whole-video layers keep a delayed original source voice at its original time', {timeout: 60000}, () => {
  const f = fixture('delayed-source-sound', {audioStart: .25}), done = mix(f);
  assert.equal(done.exit, 0, done.stderr);
  const audio = assertSound(f, f.at('mixed.mp4'));
  writeFileSync(f.at('receipt.json'), JSON.stringify({fixtureCommand: f.fixtureCommand, done,
    input: probe(f.source), output: probe(f.at('mixed.mp4')), audio}, null, 2) + '\n');
});

for (const [name, options, message] of [
  ['variable-grid', {variable: true}, /constant-rate frame grid/],
  ['picture-starts-after-sound', {videoStart: .25}, /complete container clock/],
  ['sound-outlasts-picture', {audioTail: .2}, /complete container clock/],
]) test(`whole-video layers refuse ${name} before publishing`, {timeout: 60000}, () => {
  const f = fixture(name, options);
  if (options.variable) {
    const picture = probe(f.source).streams.find(row => row.codec_type === 'video');
    assert.notEqual(picture.avg_frame_rate, '0/0', 'This fixture must test actual variable timestamps, not a missing rate.');
    assert.equal(Number(picture.nb_read_frames), frames);
  }
  const done = mix(f);
  assert.notEqual(done.exit, 0);
  assert.match(done.stderr, message);
  assert.equal(existsSync(f.at('mixed.mp4')), false);
  assert.equal(hash(f.source), f.originalHash);
  writeFileSync(f.at('receipt.json'), JSON.stringify({fixtureCommand: f.fixtureCommand, done,
    source: probe(f.source), source_unchanged: true, output_absent: true}, null, 2) + '\n');
});

test('whole-video layers accept a phone video whose sound runs one audio packet past its last picture', {timeout: 60000}, () => {
  // AAC pads its last packet: 1024 samples is 21.3 ms at 48 kHz, the tail a phone MOV or MP4 normally carries.
  const f = fixture('phone-sound-tail', {phone: true, audioTail: 1024 / rate}), done = mix(f);
  assert.equal(done.exit, 0, done.stderr);
  const facts = probe(f.at('mixed.mp4')), picture = facts.streams.find(row => row.codec_type === 'video');
  assert.equal(Number(picture.nb_read_frames), frames);
  assert.ok(Math.abs(Number(picture.duration) - f.seconds) < .0000011);
  const audio = facts.streams.find(row => row.codec_type === 'audio');
  assert.ok(Number(audio.duration) - f.seconds < 2048 / rate, 'The sound past the last picture is trimmed to the picture.');
  assert.equal(hash(f.source), f.originalHash);
});

test('the existing renderer still honours an explicit requested frame-rate conversion', {timeout: 60000}, () => {
  const f = fixture('explicit-25fps-conversion');
  const edl = {encode: {fps: '25/1'}, spine: {segments: [{kind: 'clip', id: 'source', source: f.source, in: 0, out: f.seconds}]}};
  const result = renderEdl(edl, f.at('converted.mp4'));
  const facts = probe(f.at('converted.mp4')), picture = facts.streams.find(row => row.codec_type === 'video');
  assert.equal(picture.avg_frame_rate, '25/1');
  assert.equal(Number(picture.nb_read_frames), 25);
  assert.ok(Math.abs(Number(picture.duration) - f.seconds) < .0000011);
  const audio = assertSound(f, f.at('converted.mp4'));
  writeFileSync(f.at('receipt.json'), JSON.stringify({fixtureCommand: f.fixtureCommand, edl, result, output: facts, audio}, null, 2) + '\n');
});
