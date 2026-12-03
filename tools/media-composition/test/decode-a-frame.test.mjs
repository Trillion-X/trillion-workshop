// tools/media-composition/test/decode-a-frame.test.mjs
//
// decode-a-frame.mjs: a log recording's still is decoded by its colour fact (match-shots decoded(), exposed to the median luma
// target), a display recording's still is written as it was read, and a fact that names no transfer is judged by the frame's
// own code values. The frames are made here with ffmpeg: a flat low-contrast picture (log-like: codes 0.26-0.64, almost no
// colour) and a display picture (full range, colour).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decodeAFrame } from '../do-work/decode-a-frame.mjs';

const folder = mkdtempSync(path.join(os.tmpdir(), 'decode-a-frame-'));
test.after(() => rmSync(folder, { recursive: true, force: true }));
const make = (name, filter) => {
  const file = path.join(folder, name);
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=192x108:rate=1', '-vf', filter, '-frames:v', '1', file]);
  return file;
};
const logLike = make('log.png', 'format=gray,format=rgb24,eq=contrast=0.35:brightness=0.02,curves=all=0/0.26 1/0.64');
const display = make('display.png', 'format=rgb24');
const mean = file => Number(execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 20 })[0]) / 255;

test('a log recording\'s frame is decoded by its fact and exposed to the target', async () => {
  const out = path.join(folder, 'out-log.png');
  const fact = { transfer: 's-log3', gamut: 's-gamut3.cine', matrix: 'bt709', range: 'pc', from: 'camera metadata' };
  const result = await decodeAFrame({ source: logLike, out, fact });
  assert.equal(result.decoded.transfer, 's-log3');
  assert.equal(result.decoded.range, 'pc');
  assert.equal(result.decoded.from, 'camera metadata');
  assert.ok(Math.abs(result.decoded.median_after - 0.45) < 0.02, `median ${result.decoded.median_after}`);
  assert.deepEqual([result.width, result.height], [192, 108]);
});

test('a display recording is written as it was read, and says it was not decoded', async () => {
  const out = path.join(folder, 'out-display.png');
  const result = await decodeAFrame({ source: display, out, fact: { transfer: 'display', matrix: 'bt709', range: 'tv', from: 'stream tags' } });
  assert.equal(result.decoded, null);
  assert.equal(result.transfer, 'display');
  assert.ok(Math.abs(mean(out) - mean(display)) < 0.01);
});

test('a fact that names no transfer is judged by the frame\'s own code values', async () => {
  const flat = await decodeAFrame({ source: logLike, out: path.join(folder, 'a.png'), fact: { transfer: null, from: 'none' } });
  assert.match(flat.decoded?.from ?? '', /own code values/);
  const shown = await decodeAFrame({ source: display, out: path.join(folder, 'b.png'), fact: { transfer: null, from: 'none' } });
  assert.equal(shown.decoded, null);
  assert.match(shown.from, /own code values/);
});
