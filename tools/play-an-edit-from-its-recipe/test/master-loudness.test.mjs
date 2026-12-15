// The preview's master reaches the edit's loudness on a mix whose peaks stand far above its body (Dec 15 2026, a tennis
// lesson short: one gain to -16 under the -2.8 dBTP limiter came out at -17.1 LUFS and failed the cut's loudness check).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';
import { MASTER_CLOSE_LU, integratedLoudnessOf, masterToLoudness } from '../do-work/preview-segments.mjs';

/** 12 s of quiet noise with a click every quarter second: loudness far below its peaks. */
function peakyMix(folder) {
  const file = join(folder, 'sum.flac');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=12:c=pink:a=0.08:r=48000',
    '-f', 'lavfi', '-i', "aevalsrc=exprs='if(lt(mod(t\\,0.25)\\,0.004)\\,0.3\\,0)':d=12:s=48000",
    '-filter_complex', 'amix=inputs=2:normalize=0,pan=stereo|c0=c0|c1=c0', '-c:a', 'flac', file]);
  return file;
}

test('the preview master measures its encode again and raises the gain until it reaches the target loudness', () => {
  const folder = mkdtempSync(join(tmpdir(), 'master-loudness-'));
  try {
    const summed = peakyMix(folder);
    const master = { master_loudnorm: -16, master_true_peak_dbfs: -2.8 };
    const one = join(folder, 'one-pass.m4a');
    // what a single gain of the measured shortfall delivers under the limiter: short of the target
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', summed, '-af',
      `volume=${(-16 - integratedLoudnessOf(summed)).toFixed(2)}dB,alimiter=limit=${(10 ** (-2.8 / 20)).toFixed(4)}:level=false`,
      '-ar', '48000', '-ac', '2', '-c:a', 'aac', '-b:a', '96k', one]);
    assert.ok(integratedLoudnessOf(one) < -16 - MASTER_CLOSE_LU, `one pass reads ${integratedLoudnessOf(one)} LUFS`);
    const out = join(folder, 'mastered.m4a');
    const done = masterToLoudness(summed, out, master);
    assert.ok(done.passes > 1, JSON.stringify(done));
    assert.ok(Math.abs(integratedLoudnessOf(out) + 16) <= MASTER_CLOSE_LU, JSON.stringify(done));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('an edit with no loudness target is encoded once, unchanged in level', () => {
  const folder = mkdtempSync(join(tmpdir(), 'master-loudness-'));
  try {
    const summed = peakyMix(folder);
    const done = masterToLoudness(summed, join(folder, 'plain.m4a'), {});
    assert.deepEqual({ passes: done.passes, gain_db: done.gain_db }, { passes: 1, gain_db: null });
    assert.ok(Math.abs(integratedLoudnessOf(join(folder, 'plain.m4a')) - integratedLoudnessOf(summed)) < 0.5);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
