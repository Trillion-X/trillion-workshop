// The ffmpeg runner: a tool runs it where it would run ffmpeg, and every file ffmpeg writes gets its made-from record, naming
// the program that ran it, with no declaration by anyone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FFMPEG, ffmpegBinding, ffmpegOutputs } from '../read-data/ffmpeg.mjs';
import { madeFromOf, readMadeFrom } from '../read-data/made-from.mjs';
import { makeHashCodeHexFromBytes } from '../read-data/identity.mjs';

// Temp folders of this test, in the system's temp folder. The tool's tests reach nothing outside the tool but the Workshop's own
// tools/workflows (tool:add-a-tool-to-a-project copies content-identity with its tests).
const tempFolder = prefix => mkdtempSync(prefix);
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const ENV = { ...process.env, WF_RUN: 'run-7', WF_ACTOR: 'whoever answers the step', XDG_CACHE_HOME: tempFolder(join(tmpdir(), 'made-from-cache-')) };

test('the outputs of an argument list are its files; a pipe, standard output and the null muxer are none', () => {
  assert.deepEqual(ffmpegOutputs(['-y', '-ss', '2', '-i', 'a.mp4', '-c:v', 'libx264', '-map', '0:v', 'b.mp4']), ['b.mp4']);
  assert.deepEqual(ffmpegOutputs(['-i', 'a.wav', '-af', 'ebur128', '-f', 'null', '-']), []);
  assert.deepEqual(ffmpegOutputs(['-i', 'a.mp4', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']), []);
  assert.deepEqual(ffmpegOutputs(['-nostdin', '-i', 'a.mp4', '-vf', 'fps=1', 'sheet-%02d.jpg', '-map', '0:a', 'b.wav']), ['sheet-%02d.jpg', 'b.wav']);
});

test('a clip cut by a program that runs FFMPEG carries its record: the program, the recipe, the input by identity, the run', { skip: !hasFfmpeg }, () => {
  const dir = tempFolder(join(tmpdir(), 'ffmpeg-runner-'));
  const take = join(dir, 'take.wav'), clip = join(dir, 'clip.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', take]);
  const args = ['-v', 'error', '-y', '-ss', '0.5', '-t', '1', '-i', take, clip];
  execFileSync(FFMPEG, args, { env: ENV });
  const record = readMadeFrom(clip);
  assert.equal(record.tool, 'tools/content-identity/test/ffmpeg.test.mjs', 'the program that ran ffmpeg, read from its command line');
  assert.equal(record.recipe, ffmpegBinding(args, () => record.inputs[0].identity).identity);
  assert.deepEqual([record.inputs.map(i => i.path), record.run, record.made_by], [[take], 'run-7', 'whoever answers the step']);
});

test('a run that writes to a pipe records nothing, and a failed run leaves no record of a file it was making', { skip: !hasFfmpeg }, () => {
  const dir = tempFolder(join(tmpdir(), 'ffmpeg-runner-'));
  const take = join(dir, 'take.wav'), out = join(dir, 'out.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', take]);
  const raw = execFileSync(FFMPEG, ['-v', 'error', '-i', take, '-f', 's16le', '-'], { env: ENV });
  assert.ok(raw.length > 1000, 'standard output passes through');
  writeFileSync(out, 'old bytes');
  writeFileSync(madeFromOf(out), '{"stale": true}');
  const failed = spawnSync(FFMPEG, ['-v', 'error', '-y', '-i', join(dir, 'missing.wav'), out], { env: ENV });
  assert.notEqual(failed.status, 0, 'the exit code is ffmpeg\'s');
  assert.equal(existsSync(madeFromOf(out)), false, 'a stale record is taken away before ffmpeg runs');
});

test('a binding handed by the caller is used only when it is the binding of these exact arguments', { skip: !hasFfmpeg }, () => {
  const dir = tempFolder(join(tmpdir(), 'ffmpeg-runner-'));
  const take = join(dir, 'take.wav'), clip = join(dir, 'clip.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', take]);
  const args = ['-v', 'error', '-y', '-i', take, clip];
  const forged = { identity: makeHashCodeHexFromBytes(Buffer.from('another recipe')), inputs: [] };
  execFileSync(FFMPEG, args, { env: { ...ENV, MADE_FROM_BINDING: JSON.stringify(forged) } });
  assert.equal(readMadeFrom(clip).inputs.length, 1, 'a binding of other arguments is not taken; the runner binds them itself');
});

test('FFMPEG is this runner, and the Python twin names the same program', () => {
  assert.equal(FFMPEG, fileURLToPath(new URL('../read-data/ffmpeg', import.meta.url)));
  const named = execFileSync('python3', ['-I', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); from made_from import FFMPEG; print(FFMPEG)',
    fileURLToPath(new URL('../read-data', import.meta.url))], { encoding: 'utf8' }).trim();
  assert.equal(named, FFMPEG);
});

test('a program given a run path without node still runs ffmpeg through FFMPEG, with the node that loaded its caller', { skip: !hasFfmpeg }, () => {
  const dir = tempFolder(join(tmpdir(), 'ffmpeg-runner-'));
  const take = join(dir, 'take.wav'), clip = join(dir, 'clip.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', take]);
  const only = tempFolder(join(tmpdir(), 'only-ffmpeg-'));
  // the ffmpeg build itself (the first one on PATH that is a program, not a script standing in front of it)
  const build = execFileSync('sh', ['-c', 'which -a ffmpeg'], { encoding: 'utf8' }).split('\n').filter(Boolean)
    .find(path => !readFileSync(path).subarray(0, 2).equals(Buffer.from('#!')));
  symlinkSync(build, join(only, 'ffmpeg'));
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-i', take, clip], { env: { ...ENV, PATH: only } });
  assert.equal(readMadeFrom(clip).inputs[0].path, take);
});
