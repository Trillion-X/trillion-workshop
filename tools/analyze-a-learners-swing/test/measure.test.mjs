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
import { MeasureRefusal, callReadBytes, costOf, measureSettingsOf, probeAnUpload, runStage, strongestStroke, withoutPaths } from '../do-work/measure.mjs';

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

// An upload-shaped call: the probe reads the recording through the call's own local Files stream, then says what the stream
// holds for it, so the test sees the label the call read under and the allowance its release gave.
const schoolSettings = readBytesMost => ({ measure: { stream_limits: { max_width: 1920, max_height: 1080, max_frames: 100, max_fps: 60, max_seconds: 60, probe_timeout_seconds: 30 },
  stage_cpu_seconds_most: 20, stage_wall_seconds_most: 60, stage_memory_bytes_most: 2_000_000_000, read_bytes_most: readBytesMost,
  pose_model: { identity: '1f:' + 'cd'.repeat(32), name: 'pose.onnx' }, pose_conf: 0.3, pose_iou: 0.5, stroke_min_speed: 1, stroke_min_arc: 1 } });
const uploadIdentity = '1f:' + 'ab'.repeat(32);
const readOf = size => async (identity, offset, length) => ({ total: size, bytes: Buffer.alloc(Math.max(0, Math.min(length, size - offset)), 1) });
const probeThatReads = (wanted) => script('probe-reads-' + wanted + '.py', `import json, sys, urllib.request
url = sys.argv[sys.argv.index('--media-url') + 1]
base = url[:url.rindex('/') + 1]
got = 0
try:
    while got < ${wanted}:
        request = urllib.request.Request(url, headers={'Range': 'bytes=%d-%d' % (got, got + 65535)})
        got += len(urllib.request.urlopen(request).read())
except Exception as failure:
    print(json.dumps({'error': 'read stopped: ' + str(failure)}))
    sys.exit(1)
callers = json.load(urllib.request.urlopen(base + 'status'))['callers']
print(json.dumps({'result': {'read': got, 'callers': callers}}))
`);

test('a call is allowed what one analysis can need: each recording through twice at most, under the school\'s ceiling', () => {
  const m = { read_bytes_most: 400_000_000 };
  assert.equal(callReadBytes([100_000_000], m), 200_000_000);
  assert.equal(callReadBytes([100_000_000, 150_000_000], m), 400_000_000, 'the school\'s ceiling holds');
  assert.equal(callReadBytes([1_000, 2_000], m), 6_000);
});

test('an upload-shaped call reads under a release of its own sized to its recording, and the next call gets another', { skip: !python && 'python3 is missing' }, async () => {
  const places = { probe: probeThatReads(300_000), limiter };
  const seen = [];
  for (let call = 0; call < 2; call += 1) {
    const answer = await probeAnUpload(uploadIdentity, { read: readOf(1_000_000), settings: schoolSettings(400_000_000), places, python });
    assert.equal(answer.byte_length, 1_000_000);
    assert.ok(answer.read >= 300_000);
    const labels = Object.keys(answer.callers);
    assert.deepEqual(labels, ['swing-upload']);
    assert.equal(answer.callers['swing-upload'].read_cap_bytes, 2_000_000, 'twice the recording\'s length');
    seen.push(answer.callers['swing-upload'].read_budget);
  }
  // Each call's allowance starts whole: the second call's book never held the first one's reads.
  assert.ok(seen.every(budget => budget.direct < 2_000_000));
});

test('a call whose reads pass its allowance stops by name and the learner is told in plain words', { skip: !python && 'python3 is missing' }, async () => {
  const places = { probe: probeThatReads(900_000), limiter };
  await assert.rejects(probeAnUpload(uploadIdentity, { read: readOf(1_000_000), settings: schoolSettings(200_000), places, python }),
    error => error instanceof MeasureRefusal && /could not be read within this school's limits/.test(error.message));
});
