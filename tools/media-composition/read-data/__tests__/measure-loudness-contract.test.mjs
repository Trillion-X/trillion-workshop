import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { tempFolder } from '../../../../test-helpers/temp-folder.mjs';
import { runRow, select } from '../../../../test-helpers/run-a-row.mjs';
import { readLoudnessSummary, measureLoudnessAsync } from '../../do-work/measure-loudness.mjs';

const cli = fileURLToPath(new URL('../../do-work/measure-loudness.mjs', import.meta.url));
const row = JSON.parse(readFileSync(new URL('../../records.json', import.meta.url), 'utf8')).things
  .find(item => item.payload?.id === 'tool:measure-loudness').payload;
const summary = (i = '-14.0', lra = '0.0', peak = '-3.0') => `[Parsed_ebur128_0 @ sample] Summary:

  Integrated loudness:
    I: ${i} LUFS
  Loudness range:
    LRA: ${lra} LU
  True peak:
    Peak: ${peak} dBFS
`;

// The real CLI, with only FFmpeg's output and exit replaced. A private PATH also lets the test prove a start failure.
function runCli(stderr, status = 0) {
  const folder = tempFolder(join(tmpdir(), 'loudness-cli-'));
  if (stderr !== undefined) {
    const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
    writeFileSync(join(folder, 'ffmpeg'), `#!/bin/sh\nprintf '%s' ${quote(stderr)} >&2\nexit ${status}\n`, { mode: 0o755 });
  }
  return spawnSync(process.execPath, [cli, 'made-up-input.wav'], {
    encoding: 'utf8', env: { ...process.env, PATH: folder }, timeout: 10_000,
  });
}

test('the declared and shipped package contain only the loudness entrypoint, without unrelated libraries', () => {
  const needed = [{ package: 'media-composition', paths: ['do-work/measure-loudness.mjs'], at: '/opt/media-composition' }];
  const shipped = JSON.parse(readFileSync(new URL('../../../../package-files.json', import.meta.url), 'utf8'))[row.id];
  assert.deepEqual(row.invoke.files.package_files, needed);
  assert.deepEqual(shipped, needed, 'the generated layout must not reintroduce unrelated React, NumPy or Pillow dependencies');
});

test('the packed CLI and its declared selector return the existing result envelope', async () => {
  const sample = row.verify.find(check => check.kind === 'sample-run');
  const run = await runRow(row, sample.input, sample);
  assert.equal(run.cannot, undefined);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.unanswered, []);
  const answer = select(run.last, row.result_selector);
  assert.deepEqual(answer, { result: { integrated_lufs: -14, lra_lu: 0, true_peak_dbfs: -3, ok: true, reasons: [] } });
  const valid = new Ajv({ strict: false }).compile(row.output_schema);
  assert.equal(valid(answer), true, JSON.stringify(valid.errors));
});

test('reported zeros remain measured zeros in the actual CLI answer', () => {
  const run = runCli(summary('0.0', '0.0', '0.0'));
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    result: { integrated_lufs: 0, lra_lu: 0, true_peak_dbfs: 0, ok: false, reasons: ['too-loud', 'true-peak-clipping'] },
  });
});

test('only the final Summary supplies metrics; missing final fields cannot borrow earlier ones', () => {
  assert.deepEqual(readLoudnessSummary(summary('-30', '5', '-12') + summary()), {
    integrated_lufs: -14, lra_lu: 0, true_peak_dbfs: -3,
  });
  assert.throws(() => readLoudnessSummary(summary() + summary().replace('    Peak: -3.0 dBFS\n', '')), /missing Peak/);
});

test('missing or malformed metrics and progress-only output refuse instead of becoming zero', () => {
  for (const label of ['I', 'LRA', 'Peak']) {
    const incomplete = summary().replace(new RegExp(`^    ${label}:.*\\n`, 'm'), '');
    assert.throws(() => readLoudnessSummary(incomplete), new RegExp(`missing ${label}`));
  }
  for (const invalid of ['NaN', '0x0', '1.2.3', '+inf', '1e999']) {
    assert.throws(() => readLoudnessSummary(summary('-14', '0', invalid)), /invalid Peak/);
  }
  assert.throws(() => readLoudnessSummary(''), /no final ebur128 Summary/);
  assert.throws(() => readLoudnessSummary('I: -14.0 LUFS LRA: 0.0 LU Peak: -3.0 dBFS'), /no final ebur128 Summary/);
});

test('an explicitly reported negative-infinity peak is JSON null, without a silence classification', () => {
  const run = runCli(summary('-70.0', '0.0', '-inf'));
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    result: { integrated_lufs: -70, lra_lu: 0, true_peak_dbfs: null, ok: false, reasons: ['too-quiet'] },
  });
  assert.deepEqual(readLoudnessSummary(summary('-inf', '0', '-inf')), {
    integrated_lufs: null, lra_lu: 0, true_peak_dbfs: null,
  });
});

test('a failed FFmpeg child cannot publish even plausible metrics', () => {
  const run = runCli(summary(), 7);
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /ffmpeg exited 7 measuring loudness/);
});

test('successful exit with no metrics and an unavailable FFmpeg both refuse without an answer', () => {
  for (const [output, error] of [['decoded no audio', /no final ebur128 Summary/], [undefined, /could not measure loudness.*ENOENT/]]) {
    const run = runCli(output);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, error);
  }
});

test('the async API rejects incomplete metrics instead of throwing from its close listener', async () => {
  const folder = tempFolder(join(tmpdir(), 'loudness-async-'));
  const standIn = join(folder, 'ffmpeg.mjs');
  writeFileSync(standIn, `process.stderr.write(${JSON.stringify(summary().replace('    Peak: -3.0 dBFS\n', ''))});\n`);
  await assert.rejects(measureLoudnessAsync('made-up-input.wav', { command: [process.execPath, standIn] }), /missing Peak/);
});
