// A colour normalization must not darken neutral pictures or give them a colour cast.
// These small lossless inputs exercise the actual segment writer and final render.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { renderEdl } from '../do-work/render-an-edit.mjs';

const side = 64, pixels = side * side, fps = 30;
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 8 * 1024 * 1024 });
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
  '-show_entries', 'stream=codec_name,pix_fmt,avg_frame_rate,time_base,duration,nb_read_frames,color_range,color_space,color_transfer,color_primaries',
  '-of', 'json', file], { encoding: 'utf8' })).streams[0];
const rgbColours = [[20, 20, 20], [90, 90, 90], [223, 223, 223]];
const yuvColours = [[32, 128, 128], [100, 128, 128], [208, 128, 128], [100, 110, 160], [140, 150, 100], [75, 170, 120]];

function decoded(file, format, count) {
  const raw = ff('-i', file, '-map', '0:v:0', '-f', 'rawvideo', '-pix_fmt', format, '-');
  const frameBytes = format === 'rgb24' ? pixels * 3 : pixels * 3 / 2;
  assert.equal(raw.length, frameBytes * count, 'Every fixture frame must be decoded exactly once.');
  const frames = [];
  for (let i = 0; i < count; i++) {
    const frame = raw.subarray(i * frameBytes, (i + 1) * frameBytes);
    const components = format === 'rgb24'
      ? [0, 1, 2].map(channel => Array.from({ length: pixels }, (_, p) => frame[p * 3 + channel]))
      : [frame.subarray(0, pixels), frame.subarray(pixels, pixels * 5 / 4), frame.subarray(pixels * 5 / 4)];
    frames.push(components.map(values => ({
      mean: values.reduce((sum, value) => sum + value, 0) / values.length,
      minimum: Math.min(...values), maximum: Math.max(...values),
    })));
  }
  return { sha256: createHash('sha256').update(raw).digest('hex'), frames };
}

for (const input of ['rgb-full', 'yuv-tv', 'yuv-pc']) test(`segment colour keeps ${input} ${input === 'rgb-full' ? 'neutral' : 'neutral and chromatic'} code values`, { timeout: 60_000 }, () => {
  const kept = process.env.SEGMENT_COLOUR_EVIDENCE_DIR;
  const folder = kept ? join(resolve(kept), input) : tempFolder(join(tmpdir(), 'segment-colour-precision-'));
  if (kept) mkdirSync(folder, { recursive: true });
  const at = name => join(folder, name), source = at('source.mkv'), output = at('render.mp4');
  assert.equal(existsSync(source), false, 'A retained source must not be overwritten.');
  const isRgb = input === 'rgb-full', colours = isRgb ? rgbColours : yuvColours;
  const format = isRgb ? 'rgb24' : 'yuv420p';
  const frameBytes = isRgb ? pixels * 3 : pixels * 3 / 2;
  const raw = Buffer.alloc(frameBytes * colours.length);
  for (let i = 0; i < colours.length; i++) {
    const frame = raw.subarray(i * frameBytes, (i + 1) * frameBytes), [a, b, c] = colours[i];
    if (isRgb) for (let p = 0; p < pixels; p++) { frame[p * 3] = a; frame[p * 3 + 1] = b; frame[p * 3 + 2] = c; }
    else { frame.fill(a, 0, pixels); frame.fill(b, pixels, pixels * 5 / 4); frame.fill(c, pixels * 5 / 4); }
  }
  writeFileSync(at('source.raw'), raw);
  const sourceRange = input === 'yuv-tv' ? 'tv' : 'pc';
  const fixtureCommand = ['-f', 'rawvideo', '-pix_fmt', format, '-s', `${side}x${side}`, '-r', String(fps),
    '-color_range', sourceRange, ...(!isRgb ? ['-colorspace', 'bt709'] : []), '-i', at('source.raw'),
    '-an', '-c:v', 'ffv1', '-color_range', sourceRange, ...(!isRgb ? ['-colorspace', 'bt709'] : []), source];
  ff(...fixtureCommand);
  const sourceHash = hash(source), sourceFacts = probe(source);
  assert.equal(sourceFacts.color_range, sourceRange);
  if (!isRgb) assert.equal(sourceFacts.color_space, 'bt709');
  const edl = { encode: { fps: '30/1', crf: 0, deterministic: true },
    spine: { segments: [{ kind: 'clip', id: input, source, in: 0, out: colours.length / fps, muted: true }] } };
  const result = renderEdl(edl, output), outputFacts = probe(output);
  assert.equal(outputFacts.avg_frame_rate, '30/1');
  assert.equal(Number(outputFacts.nb_read_frames), colours.length);
  assert.ok(Math.abs(Number(outputFacts.duration) - colours.length / fps) < .0000011);
  assert.equal(outputFacts.pix_fmt, 'yuv420p');
  assert.equal(outputFacts.color_range, 'tv');
  for (const key of ['color_space', 'color_transfer', 'color_primaries']) assert.equal(outputFacts[key], 'bt709');
  const before = decoded(source, isRgb ? 'rgb24' : 'yuv420p', colours.length);
  const after = decoded(output, isRgb ? 'rgb24' : 'yuv420p', colours.length);
  const outputYuv = isRgb ? decoded(output, 'yuv420p', colours.length) : after;
  for (let frame = 0; frame < colours.length; frame++) {
    for (let channel = 0; channel < 3; channel++) {
      const original = before.frames[frame][channel].mean;
      // This is the declared full-range to limited-range code conversion, independent of the renderer's filters.
      const expected = input !== 'yuv-pc' ? original : channel === 0
        ? 16 + original * 219 / 255 : 128 + (original - 128) * 224 / 255;
      const tolerance = isRgb ? 3 : 1;
      assert.ok(Math.abs(after.frames[frame][channel].mean - expected) < tolerance,
        `${input} frame ${frame} channel ${channel} changed code value: ${after.frames[frame][channel].mean} vs ${expected}`);
    }
    if (frame < 3) for (const channel of [1, 2]) {
      assert.equal(outputYuv.frames[frame][channel].minimum, 128, 'A neutral frame must not acquire chroma.');
      assert.equal(outputYuv.frames[frame][channel].maximum, 128, 'A neutral frame must not acquire chroma.');
    }
  }
  assert.equal(hash(source), sourceHash);
  writeFileSync(at('receipt.json'), JSON.stringify({ fixtureCommand: ['ffmpeg', '-v', 'error', '-y', ...fixtureCommand],
    edl, result, sourceFacts, outputFacts, before, after, outputYuv, source_sha256: sourceHash,
    output_sha256: hash(output), source_unchanged: true }, null, 2) + '\n');
});
