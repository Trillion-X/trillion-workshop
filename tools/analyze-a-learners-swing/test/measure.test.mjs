// The measurement's own rules, without a model or a recording: an unset school is refused, a stage is stopped by its CPU
// ceiling (the kernel's RLIMIT_CPU) and by its wall ceiling and refused as the school's limit, a stage's cost is measured, the
// strongest stroke is chosen, and no answer carries the run's folder. The movement tools' own programs are tested in
// track-and-compare-movement; the operations around this one in swing.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { MeasureRefusal, costOf, measureSettingsOf, runStage, strongestStroke, withoutPaths } from '../do-work/measure.mjs';

const limiter = fileURLToPath(new URL('../do-work/stage-limits.py', import.meta.url));
const python = spawnSync('python3', ['--version']).status === 0 ? 'python3' : null;
const folder = mkdtempSync(join(tmpdir(), 'swing-test-'));
const script = (name, body) => { const path = join(folder, name); writeFileSync(path, body); return path; };
const ceilings = (cpu, wall) => ({ stage_cpu_seconds_most: cpu, stage_wall_seconds_most: wall, stage_memory_bytes_most: 2_000_000_000 });

test('a school without measurement settings is refused in plain words', () => {
  assert.throws(() => measureSettingsOf({}), MeasureRefusal);
  assert.throws(() => measureSettingsOf({ measure: { stream_limits: { max_width: 1 } } }), /not set up swing measurement/);
});

test('a stage answers its last JSON line and its measured cost', { skip: !python && 'python3 is missing' }, async () => {
  const ok = script('ok.py', 'import json\nprint("progress")\nprint(json.dumps({"result": {"n": 3}}))\n');
  const ran = await runStage('ok', [ok], ceilings(10, 30), { cwd: folder, env: process.env, python, limiter });
  assert.deepEqual(ran.answer, { result: { n: 3 } });
  assert.equal(ran.exit, 0);
  assert.ok(ran.spent.cpu_seconds >= 0 && ran.spent.wall_seconds > 0 && ran.spent.peak_memory_bytes > 0);
});

test('a stage past its CPU ceiling is stopped by the kernel and refused as the school\'s limit', { skip: !python && 'python3 is missing' }, async () => {
  const spin = script('spin.py', 'while True:\n    pass\n');
  await assert.rejects(runStage('spin', [spin], ceilings(1, 30), { cwd: folder, env: process.env, python, limiter }),
    error => error instanceof MeasureRefusal && /CPU limit/.test(error.message) && error.spent.cpu_seconds >= 1);
});

test('a stage past its wall ceiling is stopped and refused as the school\'s limit', { skip: !python && 'python3 is missing' }, async () => {
  const sleep = script('sleep.py', 'import time\ntime.sleep(30)\n');
  await assert.rejects(runStage('sleep', [sleep], ceilings(10, 1), { cwd: folder, env: process.env, python, limiter }),
    error => error instanceof MeasureRefusal && /time limit/.test(error.message));
});

test('a stage that fails without an answer is a failure, not a refusal', { skip: !python && 'python3 is missing' }, async () => {
  const fail = script('fail.py', 'raise SystemExit(3)\n');
  await assert.rejects(runStage('fail', [fail], ceilings(10, 30), { cwd: folder, env: process.env, python, limiter }),
    error => !(error instanceof MeasureRefusal) && /exit 3/.test(error.message));
});

test('the strongest stroke is the one whose wrist peaks fastest; none is a plain refusal', () => {
  assert.equal(strongestStroke([{ contact_s: 1, peak_speed: 0.4 }, { contact_s: 3, peak_speed: 0.7 }]).contact_s, 3);
  assert.throws(() => strongestStroke([]), /No full swing/);
});

test('no answer carries the run\'s folder; the cost adds the stages', () => {
  const run = '/run/folder/swing-abc';
  assert.deepEqual(withoutPaths({ kp: `${run}/target.kp.json`, sides: [`${run}/reference.kp.json`], n: 2 }, run),
    { kp: 'target', sides: ['reference'], n: 2 });
  assert.deepEqual(costOf([{ cpu_seconds: 1.5, wall_seconds: 2, peak_memory_bytes: 10 }, { cpu_seconds: 0.25, wall_seconds: 1, peak_memory_bytes: 30 }]),
    { stages: [{ cpu_seconds: 1.5, wall_seconds: 2, peak_memory_bytes: 10 }, { cpu_seconds: 0.25, wall_seconds: 1, peak_memory_bytes: 30 }],
      cpu_seconds: 1.75, wall_seconds: 3, peak_memory_bytes: 30, gpu_seconds: 0 });
});
