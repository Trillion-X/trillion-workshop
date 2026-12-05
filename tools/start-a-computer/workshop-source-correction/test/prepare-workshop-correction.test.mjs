import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { prepareWorkshopCorrection } from '../prepare-workshop-correction.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const blob = value => { const b = Buffer.from(value); return createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex'); };
const paths = ['README.md', 'kits/give-a-task.json', 'task-moves.mjs', 'test/run-a-task-move.test.mjs',
  'test/task-moves.test.mjs', 'what-this-tool-does-and-how-to-run-it.json'].map(path => `tools/plan-tasks-and-todo-lists/${path}`);
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function thaw(folder) {
  if (lstatSync(folder).isSymbolicLink()) return;
  chmodSync(folder, lstatSync(folder).mode | 0o700);
  if (lstatSync(folder).isDirectory()) for (const name of readdirSync(folder)) thaw(join(folder, name));
}

function fixture(t, { failingTest = false, hook = false, detached = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'workshop-source-correction-'));
  t.after(() => { thaw(root); rmSync(root, { recursive: true, force: true }); });
  const sourceFolder = join(root, 'original'), entryFolder = join(root, 'entries'), keptFolder = join(root, 'kept');
  for (const folder of [sourceFolder, entryFolder, keptFolder]) mkdirSync(folder);
  git(sourceFolder, 'init', '-q');
  git(sourceFolder, 'config', 'user.name', 'Source fixture');
  git(sourceFolder, 'config', 'user.email', 'fixture@example.invalid');
  const files = paths.map((path, index) => {
    const before = `Original ${index}\n`;
    const after = path.endsWith('.test.mjs')
      ? `import test from 'node:test'; import assert from 'node:assert/strict'; test('reviewed fixture ${index}', () => assert.equal(${failingTest ? 'false' : 'true'}, true));\n`
      : `Reviewed ${index}\n`;
    mkdirSync(dirname(join(sourceFolder, path)), { recursive: true });
    writeFileSync(join(sourceFolder, path), before);
    return { path, before_blob: blob(before), after_blob: blob(after), after };
  });
  mkdirSync(join(sourceFolder, 'tools', 'unrelated'), { recursive: true });
  writeFileSync(join(sourceFolder, 'tools', 'unrelated', 'program.mjs'), 'export const keep = "unchanged";\n');
  chmodSync(join(sourceFolder, 'tools', 'unrelated', 'program.mjs'), 0o755);
  writeFileSync(join(sourceFolder, 'package-lock.json'), '{"name":"fixture","lockfileVersion":3,"packages":{}}\n');
  writeFileSync(join(sourceFolder, '.gitignore'), 'node_modules/\n');
  git(sourceFolder, 'add', '.'); git(sourceFolder, 'commit', '-qm', 'Original source');
  if (detached) git(sourceFolder, 'checkout', '--detach');
  const parent = git(sourceFolder, 'rev-parse', 'HEAD');
  const entry = { commit: parent, digests_blake3: 'source-fixture-digest', label: 'workshop', packages: 'tools', place: { at: sourceFolder } };
  const entryBytes = JSON.stringify(entry); writeFileSync(join(entryFolder, 'workshop.json'), entryBytes);
  mkdirSync(join(sourceFolder, 'node_modules', 'existing'), { recursive: true });
  writeFileSync(join(sourceFolder, 'node_modules', 'existing', 'dependency.txt'), 'same installed bytes\n');
  const outside = join(root, 'dependency-cache'); mkdirSync(outside); writeFileSync(join(outside, 'value.txt'), 'retained dependency\n');
  symlinkSync(outside, join(sourceFolder, 'node_modules', 'absolute-cache'));
  symlinkSync('../../dependency-cache', join(sourceFolder, 'node_modules', 'relative-cache'));
  if (hook) {
    const at = join(sourceFolder, '.git', 'hooks', 'pre-commit');
    writeFileSync(at, '#!/bin/sh\nprintf "Existing source gate refused\\n" >&2\nexit 7\n'); chmodSync(at, 0o755);
  }
  return { root, sourceFolder, entryFolder, keptFolder, parent,
    input: { expected_entry_sha256: digest(entryBytes) },
    correction: { id: 'pr515-task-preparation-evidence', parent_commit: parent, files } };
}

test('a real detached source is derived with exactly six changed blobs, fixed tests, and every unrelated runtime byte retained', t => {
  const f = fixture(t), result = prepareWorkshopCorrection(f.input, f);
  assert.equal(result.prepared, true); assert.equal(result.placed, false); assert.equal(result.parent, f.parent);
  assert.equal(git(f.sourceFolder, 'rev-parse', 'HEAD'), f.parent);
  assert.equal(git(f.sourceFolder, 'status', '--porcelain'), '');
  assert.deepEqual(result.changed_paths, [...paths].sort());
  assert.equal(git(result.source, 'rev-parse', 'HEAD^'), f.parent);
  for (const file of f.correction.files) {
    assert.equal(readFileSync(join(result.source, file.path), 'utf8'), file.after);
    assert.equal(git(result.source, 'rev-parse', `HEAD:${file.path}`), file.after_blob);
  }
  assert.equal(readFileSync(join(result.source, 'tools/unrelated/program.mjs'), 'utf8'), 'export const keep = "unchanged";\n');
  assert.equal(Boolean(lstatSync(join(result.source, 'tools/unrelated/program.mjs')).mode & 0o111), true);
  assert.equal(readFileSync(join(result.source, 'node_modules/existing/dependency.txt'), 'utf8'), 'same installed bytes\n');
  assert.equal(readlinkSync(join(result.source, 'node_modules/absolute-cache')), join(f.root, 'dependency-cache'));
  assert.equal(readlinkSync(join(result.source, 'node_modules/relative-cache')), join(f.root, 'dependency-cache'));
  assert.equal(readFileSync(join(result.source, 'node_modules/relative-cache/value.txt'), 'utf8'), 'retained dependency\n');
  assert.equal(result.checks.exit_code, 0); assert.match(readFileSync(result.checks.log, 'utf8'), /# pass 2/);
  assert.equal(lstatSync(join(result.source, '.git/HEAD')).mode & 0o222, 0);
  assert.equal(lstatSync(join(result.source, paths[0])).mode & 0o222, 0);
  assert.equal(existsSync(join(result.source, '.git/objects/info/alternates')), false);
});

test('a changed kept entry refuses before any candidate is created', t => {
  const f = fixture(t);
  assert.throws(() => prepareWorkshopCorrection({ expected_entry_sha256: '0'.repeat(64) }, f), /kept entry changed/);
  assert.deepEqual(readdirSync(f.keptFolder), []);
  assert.equal(git(f.sourceFolder, 'rev-parse', 'HEAD'), f.parent);
});

test('actual source drift is refused even when the kept commit has not changed', t => {
  const f = fixture(t); writeFileSync(join(f.sourceFolder, paths[0]), 'Another owner changed this\n');
  assert.throws(() => prepareWorkshopCorrection(f.input, f), /actual source does not match/);
  assert.deepEqual(readdirSync(f.keptFolder), []);
  assert.equal(readFileSync(join(f.sourceFolder, paths[0]), 'utf8'), 'Another owner changed this\n');
});

test('unknown untracked files are refused rather than copied or silently lost', t => {
  const f = fixture(t); writeFileSync(join(f.sourceFolder, 'unexpected-local-data'), 'private fixture\n');
  assert.throws(() => prepareWorkshopCorrection(f.input, f), /outside the source owner's declared/);
  assert.deepEqual(readdirSync(f.keptFolder), []);
});

test('the original source Git hook remains an effective gate in the derived clone', t => {
  const f = fixture(t, { hook: true });
  assert.throws(() => prepareWorkshopCorrection(f.input, f), /Existing source gate refused/);
  assert.equal(git(f.sourceFolder, 'rev-parse', 'HEAD'), f.parent);
  const work = join(f.keptFolder, readdirSync(f.keptFolder)[0]);
  const refusal = JSON.parse(readFileSync(join(work, 'refusal.json'), 'utf8'));
  assert.equal(refusal.prepared, false); assert.equal(refusal.placed, false);
});

test('a failing fixed regression never produces a prepared receipt', t => {
  const f = fixture(t, { failingTest: true });
  assert.throws(() => prepareWorkshopCorrection(f.input, f), /fixed planner regressions did not pass/);
  assert.equal(git(f.sourceFolder, 'rev-parse', 'HEAD'), f.parent);
  const work = join(f.keptFolder, readdirSync(f.keptFolder)[0]);
  assert.equal(existsSync(join(work, 'preparation.json')), false);
  assert.equal(JSON.parse(readFileSync(join(work, 'refusal.json'), 'utf8')).placed, false);
});

test('a concurrent kept-entry change during checking is detected before reporting preparation', t => {
  const f = fixture(t);
  const checks = () => { writeFileSync(join(f.entryFolder, 'workshop.json'), '{}'); return { exit_code: 0 }; };
  assert.throws(() => prepareWorkshopCorrection(f.input, { ...f, checks }), /kept entry changed/);
  assert.equal(git(f.sourceFolder, 'rev-parse', 'HEAD'), f.parent);
});

test('a candidate directory overlapping the original source is refused', t => {
  const f = fixture(t);
  assert.throws(() => prepareWorkshopCorrection(f.input, { ...f, keptFolder: f.root }), /overlaps the source/);
});
