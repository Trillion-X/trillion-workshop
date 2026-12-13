// Qualify the original document owner, then explicitly stage two previously reviewed private inputs.
// No recipe, accepted workflow answer, installed tool, or existing input is changed by this source-bound job.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPreparedHashResolution } from '../../workflows/test/verify-prepared-hash-resolution.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

// These are this native test's bounded evidence files, not another document/input writer.
export function createPrivateEvidence(out, mode) {
  const folder = join(out, 'private-document-evidence');
  if (mode === 'qualify') mkdirSync(folder, { mode: 0o700 });
  const directory = lstatSync(folder);
  assert.ok(directory.isDirectory() && !directory.isSymbolicLink());
  assert.equal(directory.uid, process.getuid()); assert.equal(directory.mode & 0o777, 0o700);
  const path = join(folder, mode === 'qualify' ? 'private-document-owner-qualification.json' : 'private-document-staging.json');
  const reservation = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { fchmodSync(reservation, 0o600); } finally { closeSync(reservation); }
  return { folder, path,
    save(report) {
      const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
      const staged = join(folder, '.' + basename(path) + '.' + randomUUID());
      let fd;
      try {
        fd = openSync(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        fchmodSync(fd, 0o600);
        for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset, offset);
        fsyncSync(fd); closeSync(fd); fd = undefined;
        renameSync(staged, path);
      } finally {
        if (fd !== undefined) closeSync(fd);
        try { unlinkSync(staged); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    },
  };
}

export function readPrivateQualification(folder) {
  const fd = openSync(join(folder, 'private-document-owner-qualification.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const facts = fstatSync(fd);
    assert.ok(facts.isFile()); assert.equal(facts.uid, process.getuid()); assert.equal(facts.mode & 0o777, 0o600);
    assert.ok(facts.size > 0 && facts.size <= (1 << 20));
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

export function requireFreshDestinations(inputs) {
  for (const input of inputs) {
    let occupied = false;
    try { lstatSync(input.to); occupied = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    assert.equal(occupied, false, 'Fresh private destination is occupied; reconcile before another operation.');
  }
}

export function reconcileAttempt(attempt, identityOf) {
  let fd;
  try {
    fd = openSync(attempt.destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const facts = fstatSync(fd);
    const metadata = { uid: facts.uid, mode_octal: (facts.mode & 0o777).toString(8), observed_bytes: facts.size };
    if (!facts.isFile() || facts.size !== attempt.bytes) return { state: 'destination_differs', ...metadata };
    const bytes = Buffer.alloc(attempt.bytes + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, count);
      if (!read) break;
      count += read;
    }
    const exact = count === attempt.bytes && identityOf(bytes.subarray(0, count)) === attempt.identity;
    return { state: exact && facts.uid === process.getuid() && (facts.mode & 0o777) === 0o600 ? 'published_not_verified' : 'destination_differs',
      ...metadata, exact_requested_bytes: exact };
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'absent' : 'inspection_unavailable' };
  } finally { if (fd !== undefined) closeSync(fd); }
}

const attemptCounts = (attempts = []) => ({ attempted_count: attempts.length,
  verified_count: attempts.filter(row => row.state === 'verified').length,
  published_unverified_count: attempts.filter(row => row.state === 'published_not_verified').length,
  unresolved_count: attempts.filter(row => ['publish_attempted', 'inspection_unavailable', 'destination_differs'].includes(row.state)).length });

export const SOURCE_FILES = [
  'tools/documents-as-list-rows/read-data/folder-files.mjs',
  'tools/documents-as-list-rows/read-data/document-properties.mjs',
  'tools/documents-as-list-rows/read-data/rows.mjs',
  'tools/documents-as-list-rows/read-data/document-properties.json',
  'tools/documents-as-list-rows/read-data/namespace-files.mjs',
  'tools/documents-as-list-rows/read-data/split.mjs',
  'tools/documents-as-list-rows/read-data/content-rows.mjs',
  'tools/documents-as-list-rows/read-data/atoms.mjs',
  'test-helpers/temp-folder.mjs',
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

export function verifyNativeSource(root, commit) {
  const git = args => execFileSync('git', ['--no-replace-objects', '-C', root, ...args], { encoding: 'utf8', maxBuffer: 4 << 20 }).trim();
  assert.equal(git(['rev-parse', 'HEAD']), commit);
  assert.equal(git(['status', '--porcelain', '--untracked-files=no', '--', ...SOURCE_FILES]), '');
  return SOURCE_FILES.map(path => {
    const entry = git(['ls-tree', commit, '--', path]).split(/\s+/);
    assert.ok(['100644', '100755'].includes(entry[0]) && entry[1] === 'blob');
    const blob = entry[2];
    const expected = execFileSync('git', ['--no-replace-objects', '-C', root, 'cat-file', 'blob', blob], { maxBuffer: 4 << 20 });
    const actual = readFileSync(join(root, path));
    assert.ok(lstatSync(join(root, path)).isFile() && expected.equals(actual), 'Committed native source differs from its working bytes.');
    return { path, git_blob: blob, bytes: actual.length, sha256: createHash('sha256').update(actual).digest('hex') };
  });
}

export async function runNative(args = process.argv.slice(2)) {
  const [commit, out, mode, ...extra] = args;
  assert.match(commit ?? '', /^[a-f0-9]{40}$/);
  assert.ok(isAbsolute(out ?? '') && !extra.length && ['qualify', 'stage-reviewed-inputs'].includes(mode));
  const source = verifyNativeSource(ROOT, commit);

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
    canonical_workflow_changes: false, original_input_mutation_requested: false, installed_writer_changed: false,
    permission_scope: 'Fresh owner-read/write POSIX files only; no inherited ACL removal or arbitrary-writer atomic/confined claim.',
    started_at: new Date().toISOString(), state: 'started' };
  const evidence = createPrivateEvidence(out, mode);
  const reportPath = evidence.path;
  const save = () => evidence.save(report);

  try {
    if (mode === 'qualify') {
      const args = ['--test', '--test-reporter=tap', 'tools/documents-as-list-rows/test/documents-as-list-rows.test.mjs',
        'tools/documents-as-list-rows/test/private-file-creation.test.mjs'];
      const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 4 << 20, timeout: 90000 });
      writeFileSync(join(evidence.folder, 'private-document-owner-tests.tap'), String(run.stdout ?? '') + String(run.stderr ?? ''), { mode: 0o600, flag: 'wx' });
      report.tests = { status: run.status, signal: run.signal ?? null, timed_out: run.error?.code === 'ETIMEDOUT',
        count: Number(run.stdout?.match(/^# tests (\d+)$/m)?.[1] ?? 0),
        passed: Number(run.stdout?.match(/^# pass (\d+)$/m)?.[1] ?? 0),
        failed: Number(run.stdout?.match(/^# fail (\d+)$/m)?.[1] ?? -1) };
      assert.equal(run.status, 0); assert.equal(run.signal, null); assert.equal(run.error, undefined);
      assert.equal(report.tests.count, 58); assert.equal(report.tests.passed, 58); assert.equal(report.tests.failed, 0);
      report.state = 'qualified';
    } else {
      const qualification = readPrivateQualification(evidence.folder);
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
      report.attempts = []; report.state = 'qualified_inputs'; save();
      for (const { input, text, bytes, original } of ready) {
        const attempt = { source: input.from, destination: input.to, identity: input.identity, bytes: input.bytes, state: 'publish_attempted', owner_returned: false };
        report.attempts.push(attempt); save();
        const id = '/' + basename(input.to);
        const changed = await changeDocumentRows({ root: dirname(input.to), paths: [id], text_extensions: ['json'],
          rows: [{ id, text, if_identity: null, private_file: true }] });
        attempt.owner_returned = true;
        const fresh = lstatSync(input.to); const readback = readFileSync(input.to);
        assert.ok(fresh.isFile() && !fresh.isSymbolicLink()); assert.equal(fresh.uid, process.getuid());
        assert.equal(fresh.mode & 0o777, 0o600); assert.ok(readback.equals(bytes), 'Fresh private bytes differ.');
        assert.equal(changed.kept.length, 1); assert.equal(changed.kept[0].identity, input.identity);
        const oldAfter = lstatSync(input.from);
        assert.equal(oldAfter.ino, original.ino); assert.equal(oldAfter.uid, original.uid);
        assert.equal((oldAfter.mode & 0o777).toString(8), original.mode_octal);
        assert.equal(makeHashCodeHexFromBytes(readFileSync(input.from)), input.identity);
        Object.assign(attempt, { state: 'verified', uid: fresh.uid, mode_octal: (fresh.mode & 0o777).toString(8), original, original_unchanged: true });
        save();
      }
      report.state = 'staged';
    }
    report.finished_at = new Date().toISOString(); save();
    process.stdout.write(JSON.stringify({ state: report.state, source_commit: commit, report: reportPath,
      tests: report.tests ?? null, ...attemptCounts(report.attempts) }) + '\n');
  } catch {
    for (const attempt of report.attempts ?? []) if (attempt.state !== 'verified') Object.assign(attempt, reconcileAttempt(attempt, makeHashCodeHexFromBytes));
    report.state = 'refused'; report.failure = 'private_document_owner_qualification_or_staging_refused';
    report.finished_at = new Date().toISOString(); save();
    process.stderr.write(JSON.stringify({ state: report.state, source_commit: commit, report: reportPath, ...attemptCounts(report.attempts) }) + '\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runNative();
