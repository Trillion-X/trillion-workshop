import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { selectedFrames } from '../do-work/selected-frames.mjs';

test('selected frames match individual seeks, with one input per bounded window', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'selected-picture-'));
  const media = join(folder, 'timestamps.mp4');
  const invocations = join(folder, 'seeks.jsonl');
  const recordingFfmpeg = join(folder, 'record-synthetic-seeks.mjs');
  try {
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=30000/1001',
      '-vf', 'select=not(eq(mod(n\\,9)\\,7))', '-t', '6', '-fps_mode', 'passthrough',
      '-c:v', 'libx264', '-g', '36', '-threads', '1', media,
    ]);
    writeFileSync(recordingFfmpeg, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const pipes = args.filter(s => /^pipe:\\d+$/.test(s));
appendFileSync(${JSON.stringify(invocations)}, JSON.stringify({ seek: args[args.indexOf('-ss') + 1],
  inputs: args.filter(s => s === '-i').length }) + '\\n');
const result = spawnSync('ffmpeg', args, { stdio: Array(3 + pipes.length).fill('inherit').map((value, i) => i < 3 ? value : i) });
process.exitCode = result.status ?? 1;
`, { mode: 0o700 });
    const requests = [
      { at: 3.21, filters: ['scale=64:48'] },
      { at: 0.69181, filters: ['scale=64:48'] },
      { at: 0.9, filters: ['scale=64:48'] },
      { at: 0.69181, filters: ['crop=64:48:24:24'], pixelFormat: 'rgb48le' },
      { at: 0.906, filters: ['scale=64:48'] },
      { at: 1.0, filters: ['scale=64:48'] },
    ];
    const actual = await selectedFrames(media, requests, { executable: recordingFfmpeg, maxWindowsAtOnce: 2 });
    for (const [{ at, filters, pixelFormat = 'rgb24' }, picture] of requests.map((request, index) => [request, actual[index]])) {
      const expected = execFileSync('ffmpeg', [
        '-nostdin', '-v', 'error', '-ss', at.toFixed(3), '-i', media, '-frames:v', '1',
        '-vf', filters.join(','), '-pix_fmt', pixelFormat, '-threads', '1', '-f', 'rawvideo', 'pipe:1',
      ]);
      assert.ok(picture.equals(expected), `byte equality at ${at} (${pixelFormat})`);
    }
    assert.deepEqual(readFileSync(invocations, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .sort((a, b) => Number(a.seek) - Number(b.seek)), [
      { seek: '0.692', inputs: 1 }, { seek: '3.210', inputs: 1 },
    ]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
