import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { addReviewedPackageClosures, prepareWorkshopPackageCorrection } from '../prepare-workshop-package-correction.mjs';

const reviewed = JSON.parse(readFileSync(new URL('../package-closure-correction.json', import.meta.url), 'utf8'));
const paths = reviewed.files.map(file => file.path);
const mapRule = reviewed.files.find(file => file.kind === 'add-package-closures');
const digest = value => createHash('sha256').update(value).digest('hex');
const blob = value => { const b = Buffer.from(value); return createHash('sha1').update('blob ' + b.length + '\0').update(b).digest('hex'); };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const testSource = (name, fail = false) => "import test from 'node:test'; import assert from 'node:assert/strict'; test(" + JSON.stringify(name) + ', () => assert.equal(' + (!fail) + ', true));\n';
const canonical = value => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), null, 1) + '\n';

function thaw(folder) {
  if (lstatSync(folder).isSymbolicLink()) return;
  chmodSync(folder, lstatSync(folder).mode | 0o700);
  if (lstatSync(folder).isDirectory()) for (const name of readdirSync(folder)) thaw(join(folder, name));
}

function fixture(t, { failingTest = false, hook = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'workshop-package-correction-'));
  t.after(() => { thaw(root); rmSync(root, { recursive: true, force: true }); });
  const sourceFolder = join(root, 'original'), entryFolder = join(root, 'entries'), keptFolder = join(root, 'kept');
  for (const folder of [sourceFolder, entryFolder, keptFolder]) mkdirSync(folder);
  const write = (path, value) => { mkdirSync(dirname(join(sourceFolder, path)), { recursive: true }); writeFileSync(join(sourceFolder, path), value); };
  git(sourceFolder, 'init', '-q');
  git(sourceFolder, 'config', 'user.name', 'Source fixture');
  git(sourceFolder, 'config', 'user.email', 'fixture@example.invalid');
  const files = reviewed.files.map((file, index) => {
    if (file.kind === 'add-package-closures') {
      const before = canonical({ 'fixture:existing': [{ keep: ['unchanged', { nested: true }] }] });
      const after = addReviewedPackageClosures(before, file.insert_entries);
      write(file.path, before);
      return { ...file, before_blob: blob(before), before_sha256: digest(before), after_blob: blob(after), after_sha256: digest(after) };
    }
    const before = 'Original ' + index + '\n';
    const after = file.path.endsWith('.test.mjs') ? testSource('reviewed fixture ' + index, failingTest) : 'Reviewed ' + index + '\n';
    write(file.path, before);
    return { path: file.path, kind: 'replace', before_blob: blob(before), after_blob: blob(after), after_mode: '100644', after };
  });
  const preserved_files = reviewed.preserved_files.map((file, index) => {
    const content = file.path.endsWith('.test.mjs') ? testSource('preserved correction ' + index) : 'Preserved correction ' + index + '\n';
    write(file.path, content);
    return { path: file.path, blob: blob(content) };
  });
  write('tools/administer-a-rented-host/test/administration-arguments.test.mjs', testSource('retained SSH argument test'));
  write('tools/unrelated/program.mjs', 'export const keep = "unchanged";\n');
  chmodSync(join(sourceFolder, 'tools/unrelated/program.mjs'), 0o755);
  write('package-lock.json', '{"name":"fixture","lockfileVersion":3,"packages":{}}\n');
  write('.gitignore', 'node_modules/\n');
  git(sourceFolder, 'add', '.'); git(sourceFolder, 'commit', '-qm', 'Original source');
  git(sourceFolder, 'checkout', '--detach');
  const parent = git(sourceFolder, 'rev-parse', 'HEAD');
  const entry = { commit: parent, digests_blake3: 'source-fixture-digest', label: 'workshop', packages: 'tools', place: { at: sourceFolder } };
  const entryBytes = JSON.stringify(entry); writeFileSync(join(entryFolder, 'workshop.json'), entryBytes);
  write('node_modules/existing/dependency.txt', 'same installed bytes\n');
  const outside = join(root, 'dependency-cache'); mkdirSync(outside); writeFileSync(join(outside, 'value.txt'), 'retained dependency\n');
  symlinkSync(outside, join(sourceFolder, 'node_modules/absolute-cache'));
  symlinkSync('../../dependency-cache', join(sourceFolder, 'node_modules/relative-cache'));
  if (hook) {
    const at = join(sourceFolder, '.git/hooks/pre-commit');
    writeFileSync(at, '#!/bin/sh\nprintf "Existing source gate refused\\n" >&2\nexit 7\n'); chmodSync(at, 0o755);
  }
  return { root, sourceFolder, entryFolder, keptFolder, parent,
    originalRefs: git(sourceFolder, 'show-ref'), originalIndex: digest(readFileSync(join(sourceFolder, '.git/index'))),
    input: { expected_entry_sha256: digest(entryBytes) },
    correction: { id: 'contained-deployment-package-closure', parent_commit: parent, files, preserved_files } };
}

test('derive exactly three reviewed paths while preserving all prior source, refs, index and runtime entries', t => {
  const f = fixture(t), result = prepareWorkshopPackageCorrection(f.input, f);
  assert.equal(result.prepared, true); assert.equal(result.placed, false); assert.equal(result.parent, f.parent);
  assert.equal(result.changed_paths.length, 3);
  assert.equal(git(f.sourceFolder, 'rev-parse', 'HEAD'), f.parent);
  assert.equal(git(f.sourceFolder, 'show-ref'), f.originalRefs);
  assert.equal(digest(readFileSync(join(f.sourceFolder, '.git/index'))), f.originalIndex);
  assert.equal(git(f.sourceFolder, 'status', '--porcelain'), '');
  assert.deepEqual(result.changed_paths, [...paths].sort());
  assert.equal(git(result.source, 'rev-parse', 'HEAD^'), f.parent);
  for (const file of f.correction.files) assert.equal(git(result.source, 'rev-parse', 'HEAD:' + file.path), file.after_blob);
  for (const file of f.correction.preserved_files) {
    assert.equal(git(result.source, 'rev-parse', 'HEAD:' + file.path), file.blob);
    assert.equal(digest(readFileSync(join(result.source, file.path))), digest(readFileSync(join(f.sourceFolder, file.path))));
  }
  assert.equal(readFileSync(join(result.source, 'tools/unrelated/program.mjs'), 'utf8'), 'export const keep = "unchanged";\n');
  assert.equal(Boolean(lstatSync(join(result.source, 'tools/unrelated/program.mjs')).mode & 0o111), true);
  assert.equal(readFileSync(join(result.source, 'node_modules/existing/dependency.txt'), 'utf8'), 'same installed bytes\n');
  assert.equal(readlinkSync(join(result.source, 'node_modules/absolute-cache')), join(f.root, 'dependency-cache'));
  assert.equal(readlinkSync(join(result.source, 'node_modules/relative-cache')), join(f.root, 'dependency-cache'));
  assert.equal(readFileSync(join(result.source, 'node_modules/relative-cache/value.txt'), 'utf8'), 'retained dependency\n');
  assert.equal(result.checks.exit_code, 0); assert.match(readFileSync(result.checks.log, 'utf8'), /# pass 9/);
  assert.equal(lstatSync(join(result.source, '.git/HEAD')).mode & 0o222, 0);
  assert.equal(lstatSync(join(result.source, paths[0])).mode & 0o222, 0);
  assert.equal(existsSync(join(result.source, '.git/objects/info/alternates')), false);
});

test('the map transform adds exactly the five reviewed keys and retains all existing values and canonical bytes', () => {
  const before = canonical({ 'a:existing': [{ text: 'retain\nthese bytes', nested: ['one', 'two'] }], 'z:existing': [] });
  const after = addReviewedPackageClosures(before, mapRule.insert_entries);
  const original = JSON.parse(before), actual = JSON.parse(after);
  assert.deepEqual(Object.keys(actual).filter(key => !Object.hasOwn(original, key)).sort(), Object.keys(mapRule.insert_entries).sort());
  for (const key of Object.keys(original)) assert.deepEqual(actual[key], original[key]);
  for (const key of Object.keys(mapRule.insert_entries)) delete actual[key];
  assert.equal(canonical(actual), before);
});

test('the map transform refuses every occupied reviewed destination', () => {
  for (const key of Object.keys(mapRule.insert_entries)) {
    assert.throws(() => addReviewedPackageClosures(canonical({ [key]: [] }), mapRule.insert_entries), /destination already exists/);
  }
});

test('the map transform refuses unreviewed keys and noncanonical formatting', () => {
  assert.throws(() => addReviewedPackageClosures('{"existing":[]}\n', mapRule.insert_entries), /canonical formatting/);
  assert.throws(() => addReviewedPackageClosures('{}\n', { ...mapRule.insert_entries, 'tool:unreviewed': [] }), /only the five fixed/i);
});

test('a map transform with a wrong literal after hash refuses before creating a candidate', t => {
  const f = fixture(t); f.correction.files.find(file => file.kind === 'add-package-closures').after_sha256 = '0'.repeat(64);
  assert.throws(() => prepareWorkshopPackageCorrection(f.input, f), /exact reviewed after hash/);
  assert.deepEqual(readdirSync(f.keptFolder), []);
});

test('all prior planner, deployment and native dependency corrections are required before derivation', t => {
  const f = fixture(t); f.correction.preserved_files[0].blob = '0'.repeat(40);
  assert.throws(() => prepareWorkshopPackageCorrection(f.input, f), /required existing correction changed/);
  assert.deepEqual(readdirSync(f.keptFolder), []);
});

test('a changed kept entry refuses before any candidate is created', t => {
  const f = fixture(t);
  assert.throws(() => prepareWorkshopPackageCorrection({ expected_entry_sha256: '0'.repeat(64) }, f), /kept entry changed/);
  assert.deepEqual(readdirSync(f.keptFolder), []);
});

test('actual source drift is refused even when the kept commit has not changed', t => {
  const f = fixture(t); writeFileSync(join(f.sourceFolder, paths[0]), 'Another owner changed this\n');
  assert.throws(() => prepareWorkshopPackageCorrection(f.input, f), /actual source does not match/);
  assert.deepEqual(readdirSync(f.keptFolder), []);
});

test('unknown untracked files are refused before reading their bytes', t => {
  const f = fixture(t); writeFileSync(join(f.sourceFolder, 'unexpected-local-data'), 'private fixture\n');
  assert.throws(() => prepareWorkshopPackageCorrection(f.input, f), /outside the source owner's declared/);
  assert.deepEqual(readdirSync(f.keptFolder), []);
});

test('the original source Git hook remains an effective gate in the derived clone', t => {
  const f = fixture(t, { hook: true });
  assert.throws(() => prepareWorkshopPackageCorrection(f.input, f), /Existing source gate refused/);
  assert.equal(git(f.sourceFolder, 'rev-parse', 'HEAD'), f.parent);
  const work = join(f.keptFolder, readdirSync(f.keptFolder)[0]);
  const refusal = JSON.parse(readFileSync(join(work, 'refusal.json'), 'utf8'));
  assert.equal(refusal.prepared, false); assert.equal(refusal.placed, false);
});

test('a failing fixed candidate regression never produces a prepared receipt', t => {
  const f = fixture(t, { failingTest: true });
  assert.throws(() => prepareWorkshopPackageCorrection(f.input, f), /fixed deployment\/source regressions did not pass/);
  const work = join(f.keptFolder, readdirSync(f.keptFolder)[0]);
  assert.equal(existsSync(join(work, 'preparation.json')), false);
});

test('a concurrent kept-entry change during checking is detected before reporting preparation', t => {
  const f = fixture(t);
  const checks = () => { writeFileSync(join(f.entryFolder, 'workshop.json'), '{}'); return { exit_code: 0 }; };
  assert.throws(() => prepareWorkshopPackageCorrection(f.input, { ...f, checks }), /kept entry changed/);
});

test('a candidate directory overlapping the original source is refused', t => {
  const f = fixture(t);
  assert.throws(() => prepareWorkshopPackageCorrection(f.input, { ...f, keptFolder: f.root }), /overlaps the source/);
});

test('native input cannot supply a patch or command', t => {
  const f = fixture(t);
  assert.throws(() => prepareWorkshopPackageCorrection({ ...f.input, command: 'not permitted' }, f), /Input names only/);
  assert.deepEqual(readdirSync(f.keptFolder), []);
});
