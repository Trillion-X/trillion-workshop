import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../detect-scenes.mjs', import.meta.url));

test('missing input fails instead of reporting no cuts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scene-contract-'));
  try {
    const actual = spawnSync(process.execPath, [script, join(dir, 'absent.mp4'), '0.3'], { encoding: 'utf8' });
    assert.equal(actual.status, 1);
    assert.equal(actual.stdout.trim(), '');
    assert.match(actual.stderr, /ffmpeg failed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('known cut is returned both in the tool result and legacy CLI fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scene-contract-'));
  try {
    const clip = join(dir, 'two-shots.mp4');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=320x240:r=30:d=1', '-f', 'lavfi', '-i', 'color=blue:s=320x240:r=30:d=1', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-c:v', 'mpeg4', '-y', clip], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr || made.error?.message);
    const actual = spawnSync(process.execPath, [script, clip, '0.3'], { encoding: 'utf8' });
    assert.equal(actual.status, 0, actual.stderr);
    const parsed = JSON.parse(actual.stdout);
    assert.equal(parsed.result.count, 1);
    assert.ok(Math.abs(parsed.result.cuts[0] - 1) < 0.05);
    assert.deepEqual(parsed.result, { cuts: parsed.cuts, threshold: parsed.threshold, count: parsed.count });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('audio-only media fails rather than passing with no cuts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scene-contract-'));
  try {
    const clip = join(dir, 'tone.mp3');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-y', clip], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr || made.error?.message);
    const actual = spawnSync(process.execPath, [script, clip, '0.3'], { encoding: 'utf8' });
    assert.equal(actual.status, 1);
    assert.equal(actual.stdout.trim(), '');
    assert.match(actual.stderr, /ffmpeg failed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('valid single-shot video really does return zero cuts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scene-contract-'));
  try {
    const clip = join(dir, 'one-shot.mp4');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=320x240:r=30:d=1', '-c:v', 'mpeg4', '-y', clip], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr || made.error?.message);
    const actual = spawnSync(process.execPath, [script, clip, '0.3'], { encoding: 'utf8' });
    assert.equal(actual.status, 0, actual.stderr);
    assert.deepEqual(JSON.parse(actual.stdout).result, {cuts: [], threshold: 0.3, count: 0});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
