// Qualify the original document owner, then explicitly stage two previously reviewed private inputs.
// No recipe, accepted workflow answer, installed tool, or existing input is changed by this source-bound job.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPreparedHashResolution } from '../../workflows/test/verify-prepared-hash-resolution.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [commit, out, mode, ...extra] = process.argv.slice(2);
assert.match(commit ?? '', /^[a-f0-9]{40}$/);
assert.ok(isAbsolute(out ?? '') && !extra.length && ['qualify', 'stage-reviewed-inputs'].includes(mode));
const git = args => execFileSync('git', ['--no-replace-objects', '-C', ROOT, ...args], { encoding: 'utf8', maxBuffer: 4 << 20 }).trim();
assert.equal(git(['rev-parse', 'HEAD']), commit);
const sourceFiles = [
  'tools/documents-as-list-rows/read-data/folder-files.mjs',
  'tools/documents-as-list-rows/read-data/document-properties.mjs',
  'tools/documents-as-list-rows/read-data/rows.mjs',
  'tools/documents-as-list-rows/do-work/documents.mjs',
  'tools/documents-as-list-rows/what-this-tool-does-and-how-to-run-it.json',
  'tools/documents-as-list-rows/test/documents-as-list-rows.test.mjs',
  'tools/documents-as-list-rows/test/private-file-creation.test.mjs',
  'tools/documents-as-list-rows/test/private-file-staging.native.mjs',
  'tools/workflows/test/prepare-reviewed-hash-dependency.mjs',
  'tools/workflows/test/verify-prepared-hash-resolution.mjs',
  'tools/content-identity/read-data/identity.mjs',
  'tools/content-identity/read-data/blake3.mjs',
  'checks/ws3-private-document-owner.json',
  'package-lock.json',
];
assert.equal(git(['status', '--porcelain', '--untracked-files=no', '--', ...sourceFiles]), '');
const source = sourceFiles.map(path => {
  const entry = git(['ls-tree', commit, '--', path]).split(/\s+/);
  assert.ok(['100644', '100755'].includes(entry[0]) && entry[1] === 'blob');
  const blob = entry[2];
  const expected = execFileSync('git', ['--no-replace-objects', '-C', ROOT, 'cat-file', 'blob', blob], { maxBuffer: 4 << 20 });
  const actual = readFileSync(join(ROOT, path));
  assert.ok(lstatSync(join(ROOT, path)).isFile() && expected.equals(actual), 'Committed native source differs from its working bytes.');
  return { path, git_blob: blob, bytes: actual.length, sha256: createHash('sha256').update(actual).digest('hex') };
});

const dependency = JSON.parse(readFileSync(join(out, 'dependencies/dependency-verification.json'), 'utf8'));
assert.equal(dependency.source_commit, commit);
assert.equal(dependency.installed_lock_matches_reviewed_entry, true);
const dependencyRoot = join(out, 'dependencies/node_modules');
if (!existsSync(join(ROOT, 'node_modules'))) symlinkSync(dependencyRoot, join(ROOT, 'node_modules'), 'dir');
const resolution = verifyPreparedHashResolution(ROOT, dependencyRoot);
const { makeHashCodeHexFromBytes } = await import('../../content-identity/read-data/identity.mjs');
const { changeDocumentRows } = await import('../read-data/rows.mjs');

const report = { mode, source_commit: commit, source, dependency, resolution,
  process: { uid: process.getuid(), euid: process.geteuid(), node: process.version, executable: process.execPath, platform: process.platform },
  canonical_workflow_changes: false, original_inputs_changed: false, installed_writer_changed: false,
  permission_scope: 'Fresh owner-read/write POSIX files only; no inherited ACL removal or arbitrary-writer atomic/confined claim.',
  started_at: new Date().toISOString(), state: 'started' };
mkdirSync(out, { recursive: true });
const reportPath = join(out, mode === 'qualify' ? 'private-document-owner-qualification.json' : 'private-document-staging.json');
const save = () => writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });

try {
  if (mode === 'qualify') {
    const args = ['--test', '--test-reporter=tap', 'tools/documents-as-list-rows/test/documents-as-list-rows.test.mjs',
      'tools/documents-as-list-rows/test/private-file-creation.test.mjs'];
    const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 4 << 20, timeout: 90000 });
    writeFileSync(join(out, 'private-document-owner-tests.tap'), String(run.stdout ?? '') + String(run.stderr ?? ''), { mode: 0o600, flag: 'wx' });
    report.tests = { status: run.status, signal: run.signal ?? null, timed_out: run.error?.code === 'ETIMEDOUT',
      count: Number(run.stdout?.match(/^# tests (\d+)$/m)?.[1] ?? 0),
      passed: Number(run.stdout?.match(/^# pass (\d+)$/m)?.[1] ?? 0),
      failed: Number(run.stdout?.match(/^# fail (\d+)$/m)?.[1] ?? -1) };
    assert.equal(run.status, 0); assert.equal(run.signal, null); assert.equal(run.error, undefined);
    assert.equal(report.tests.count, 52); assert.equal(report.tests.passed, 52); assert.equal(report.tests.failed, 0);
    report.state = 'qualified';
  } else {
    const qualification = JSON.parse(readFileSync(join(out, 'private-document-owner-qualification.json'), 'utf8'));
    assert.equal(qualification.source_commit, commit); assert.equal(qualification.state, 'qualified');
    assert.deepEqual(qualification.source, source);
    const inputs = [
      { from: '/tmp/ws3-private-correction-1a6bafa4cf011fd8.json', to: '/tmp/ws3-private-correction-owner-only-1a6bafa4cf011fd8.json',
        identity: '1f:1a6bafa4cf011fd8c4d82b1a2d43c02381c3f51b935262adbaf02c60181389cf', bytes: 198991 },
      { from: '/tmp/ws3-private-composed-adoption-b5a173c1552e9089.json', to: '/tmp/ws3-private-composed-adoption-owner-only-b5a173c1552e9089.json',
        identity: '1f:b5a173c1552e9089a13231cf9ce74d7b338e40b5c082470547e08ff3cbb9df67', bytes: 288355 },
    ];
    const ready = [];
    for (const input of inputs) {
      assert.ok(!existsSync(input.to), 'Fresh private destination already exists; reconcile before another operation.');
      const handle = await open(input.from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let bytes, facts;
      try {
        facts = await handle.stat();
        assert.ok(facts.isFile()); assert.equal(facts.uid, process.getuid()); assert.equal(facts.size, input.bytes);
        bytes = await handle.readFile();
      } finally { await handle.close(); }
      assert.equal(bytes.length, input.bytes); assert.equal(makeHashCodeHexFromBytes(bytes), input.identity);
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      assert.ok(Buffer.from(text, 'utf8').equals(bytes), 'Source must preserve exact UTF-8 bytes.');
      ready.push({ input, text, bytes, original: { uid: facts.uid, mode_octal: (facts.mode & 0o777).toString(8), ino: facts.ino } });
    }
    report.staged = []; report.state = 'qualified_inputs'; save();
    for (const { input, text, bytes, original } of ready) {
      const id = '/' + basename(input.to);
      const changed = await changeDocumentRows({ root: dirname(input.to), paths: [id], text_extensions: ['json'],
        rows: [{ id, text, if_identity: null, private_file: true }] });
      const fresh = lstatSync(input.to); const readback = readFileSync(input.to);
      assert.ok(fresh.isFile() && !fresh.isSymbolicLink()); assert.equal(fresh.uid, process.getuid());
      assert.equal(fresh.mode & 0o777, 0o600); assert.ok(readback.equals(bytes), 'Fresh private bytes differ.');
      assert.equal(changed.kept.length, 1); assert.equal(changed.kept[0].identity, input.identity);
      const oldAfter = lstatSync(input.from);
      assert.equal(oldAfter.ino, original.ino); assert.equal(oldAfter.uid, original.uid);
      assert.equal((oldAfter.mode & 0o777).toString(8), original.mode_octal);
      assert.equal(makeHashCodeHexFromBytes(readFileSync(input.from)), input.identity);
      report.staged.push({ source: input.from, destination: input.to, identity: input.identity, bytes: readback.length,
        uid: fresh.uid, mode_octal: (fresh.mode & 0o777).toString(8), original, original_unchanged: true });
      save();
    }
    report.state = 'staged';
  }
  report.finished_at = new Date().toISOString(); save();
  process.stdout.write(JSON.stringify({ state: report.state, source_commit: commit, report: reportPath,
    tests: report.tests ?? null, staged: report.staged?.length ?? 0 }) + '\n');
} catch {
  report.state = 'refused'; report.failure = 'private_document_owner_qualification_or_staging_refused';
  report.finished_at = new Date().toISOString(); save();
  process.stderr.write(JSON.stringify({ state: report.state, source_commit: commit, report: reportPath, staged: report.staged?.length ?? 0 }) + '\n');
  process.exitCode = 1;
}
