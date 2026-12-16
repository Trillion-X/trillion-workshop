// Exercise the real whole-cut transition owner with distinguishable source tones. A successful
// render with an AAC stream is insufficient: its overlap must contain both requested sounds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const compose = fileURLToPath(new URL('../do-work/video-compose.mjs', import.meta.url));
const kept = process.env.WS4_TRANSITION_SOUND_PROOF;
const ff = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { timeout: 30000 });
const cases = [
  { name: 'linear-two-audible-sources', renderer: 'xfade', rate: '12/1', count: 8 },
  { name: 'custom-picture-two-audible-sources', renderer: 'expr', rate: '12/1', count: 8 },
  { name: 'fractional-two-audible-sources', renderer: 'xfade', rate: '24000/1001', count: 7 },
  { name: 'silent-incoming-source', renderer: 'xfade', rate: '12/1', count: 8, muted: [false, true] },
  { name: 'silent-outgoing-source', renderer: 'xfade', rate: '12/1', count: 8, muted: [true, false] },
  { name: 'two-intentionally-silent-sources', renderer: 'xfade', rate: '12/1', count: 8, muted: [true, true] },
];

for (const scenario of cases) {
  test(`transition keeps the requested source sound: ${scenario.name}`, { timeout: 90000 }, t => {
    const folder = kept ? join(resolve(kept), scenario.name) : mkdtempSync(join(tmpdir(), 'transition-source-sound-'));
    if (kept) mkdirSync(folder, { recursive: true });
    else t.after(() => rmSync(folder, { recursive: true, force: true }));
    const at = name => join(folder, name);
    const [num, den] = scenario.rate.split('/').map(Number), fps = num / den;
    const overlap = 3, duration = overlap / fps, transitionStart = (scenario.count - overlap) / fps;
    const frames = scenario.count * 2 - overlap, length = frames / fps;
    const muted = scenario.muted ?? [false, false];
    const sources = [440, 880].map((frequency, index) => {
      const file = at(`source-${index}.mkv`);
      ff(['-f', 'lavfi', '-i', `testsrc2=size=96x64:rate=${scenario.rate}:duration=${scenario.count / fps}`,
        '-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=48000:duration=${scenario.count / fps}`,
        '-c:v', 'ffv1', '-c:a', 'pcm_s16le', file]);
      return file;
    });
    const edl = { encode: { width: 96, height: 64, fps: scenario.rate, crf: 0, preset: 'ultrafast' }, segments_at_once: 1,
      spine: { segments: sources.map((source, index) => ({ id: `clip-${index}`, kind: 'clip', source,
        in: 0, out: scenario.count / fps, frames: scenario.count, muted: muted[index] })),
      transitions: [{ renderer: scenario.renderer, spec: 'fade', expr: 'A*P+B*(1-P)', duration }] } };
    const original = `${JSON.stringify(edl, null, 2)}\n`;
    writeFileSync(at('edit.json'), original); mkdirSync(at('stages'));
    const run = spawnSync(process.execPath, [compose, '--edl', at('edit.json'), '--out', at('cut.mp4'), '--workdir', at('stages')],
      { encoding: 'utf8', timeout: 60000, env: { ...process.env, FFMPEG_PROGRAM: 'ffmpeg' } });
    if (kept) { writeFileSync(at('stdout.txt'), run.stdout ?? ''); writeFileSync(at('stderr.txt'), run.stderr ?? ''); }
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(at('edit.json'), 'utf8'), original, 'rendering must preserve the editorial data');
    const facts = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries',
      'stream=codec_type,avg_frame_rate,start_time,duration,nb_read_frames', '-of', 'json', at('cut.mp4')], { encoding: 'utf8' }));
    const video = facts.streams.find(row => row.codec_type === 'video');
    assert.equal(Number(video.nb_read_frames), frames); assert.equal(video.avg_frame_rate, scenario.rate);
    assert.ok(Math.abs(Number(video.start_time)) < 1e-6); assert.ok(Math.abs(Number(video.duration) - length) < 1e-5);
    // Copy-concatenated AAC pieces carry overlapping encoder padding. Decode on their presentation
    // timestamps, including sub-100ms trim/fill, instead of flattening padded packets into a later clock.
    // This changes only the measurement. The original broken overlap still measures digital silence.
    const raw = ff(['-i', at('cut.mp4'), '-vn', '-af', 'aresample=async=1:min_hard_comp=0:first_pts=0', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
    const samples = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    assert.ok(samples.length >= Math.round(length * 48000), 'sound must cover the full output clock');
    const amplitude = (frequency, centre) => {
      const start = Math.round((centre - .0125) * 48000), size = 1200;
      let sine = 0, cosine = 0;
      for (let i = 0; i < size; i++) {
        const phase = 2 * Math.PI * frequency * i / 48000, sample = samples[start + i] ?? 0;
        sine += sample * Math.sin(phase); cosine += sample * Math.cos(phase);
      }
      return 2 * Math.hypot(sine, cosine) / size;
    };
    const measured = [0.2, 0.5, 0.8].map(fraction => ({ fraction, centre: transitionStart + duration * fraction,
      outgoing: amplitude(440, transitionStart + duration * fraction), incoming: amplitude(880, transitionStart + duration * fraction) }));
    for (const [index, field] of [[0, 'outgoing'], [1, 'incoming']]) {
      if (muted[index]) measured.forEach(row => assert.ok(row[field] < .006, `the explicitly muted ${field} source remains silent`));
      else {
        assert.ok(measured[1][field] > .025, `the requested ${field} source must be audible at the actual transition midpoint`);
        assert.ok(measured[1][field] < .10, 'the transition must fade, not double or normalize away its declared gains');
      }
    }
    if (!muted[0]) assert.ok(measured[0].outgoing > measured[2].outgoing * 1.8, 'the outgoing source fades down');
    if (!muted[1]) assert.ok(measured[2].incoming > measured[0].incoming * 1.8, 'the incoming source fades up');
    const before = amplitude(440, transitionStart / 2), after = amplitude(880, transitionStart + duration + transitionStart / 2);
    assert.ok(muted[0] ? before < .006 : before > .10, 'the source before the overlap remains as requested');
    assert.ok(muted[1] ? after < .006 : after > .10, 'the source after the overlap remains as requested');
    const tail = samples.subarray(Math.round((length - .005) * 48000), Math.round(length * 48000));
    const tailRms = Math.sqrt(tail.reduce((sum, sample) => sum + sample * sample, 0) / tail.length);
    assert.equal(tail.length, 240);
    assert.ok(muted[1] ? tailRms < .001 : tailRms > .02, 'the requested source sound survives the final five milliseconds');
    if (kept) writeFileSync(at('proof.json'), `${JSON.stringify({ scenario, frames, length, duration, transitionStart, facts,
      measured, before, after, tailRms, decoded_audio_samples: samples.length, edit_unchanged: true, production_media: false }, null, 2)}\n`);
  });
}
