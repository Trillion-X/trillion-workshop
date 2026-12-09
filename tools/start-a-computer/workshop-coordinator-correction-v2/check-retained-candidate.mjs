// Tests only. The existing committed-steps checker owns this invocation.
// This driver never clones, patches, commits, freezes, moves or places source.
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHA, TESTS, STEPS_FILE, CHECKER_STEP, blob, digest, refuse, hashes, realFolder, gitRead,
  checkedPolicy, taskPaths, candidatePaths, findCurrentEntries, checkOutputFolder,
  readState, unchangedState, stateProof, requirePassingTap } from './correction-state.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const HELPER_CASES = 16;
const PACKAGE_FILES = ['check-retained-candidate.steps.json', 'check-retained-candidate.mjs',
  'correction-state.mjs', 'coordinator-correction.json', 'finalize-retained-candidate.mjs',
  'test/split-correction.test.mjs', 'what-this-tool-does-and-how-to-run-it.json'];

export function interpreterIdentity() {
  if (Number(process.versions.node.split('.')[0]) < 22 || typeof process.getBuiltinModule !== 'function') {
    throw refuse('The existing checker Node must be version22 or newer and provide process.getBuiltinModule.');
  }
  const executable = realpathSync(process.execPath), stat = lstatSync(executable);
  if (!stat.isFile() || !(stat.mode & 0o111)) throw refuse('The checker interpreter is not a regular executable.');
  return { executable, version: process.version, sha256: hashes(executable, stat.size).sha256 };
}

function checkoutProof(commit) {
  const checkout = realFolder(resolve(process.env.WF_WORK_PLACE ?? '.'));
  if (!SHA.test(commit ?? '') || gitRead(checkout, ['rev-parse', 'HEAD']) !== commit
      || realpathSync(join(checkout, 'tools/start-a-computer/workshop-coordinator-correction-v2')) !== HERE) {
    throw refuse('The tests-only driver is not running from the exact committed checker checkout.');
  }
  const files = PACKAGE_FILES.map(name => {
    const path = 'tools/start-a-computer/workshop-coordinator-correction-v2/' + name;
    const at = join(checkout, path), stat = lstatSync(at);
    if (!stat.isFile() || stat.isSymbolicLink()) throw refuse('A committed checker file is not a regular file.');
    const row = gitRead(checkout, ['ls-tree', commit, '--', path]);
    const [mode, type, identity] = row.split('\t')[0].split(' '), actual = blob(readFileSync(at));
    if (row.split('\t')[1] !== path || mode !== '100644' || type !== 'blob' || identity !== actual) {
      throw refuse('A checker package file differs from its requested commit: ' + name);
    }
    return { path, blob: actual };
  });
  return { checkout, files };
}

export function runSplitSelfTests(out) {
  const fixtures = mkdtempSync(join(out, 'split-helper-fixtures-'));
  const env = { ...process.env, TMPDIR: fixtures, TMP: fixtures, TEMP: fixtures };
  delete env.NODE_TEST_CONTEXT; delete env.NODE_OPTIONS;
  const done = spawnSync(process.execPath, ['--test', '--test-reporter=tap', join(HERE, 'test/split-correction.test.mjs')], {
    cwd: HERE, env, timeout: 240000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  });
  const log = (done.stdout || '') + (done.stderr || ''), at = join(out, 'split-helper-self-tests.log');
  writeFileSync(at, log, { flag: 'wx', mode: 0o400 });
  let fixturesRemoved = false; try { rmdirSync(fixtures); fixturesRemoved = true; } catch {}
  if (done.error || done.status !== 0) throw refuse('The split helper tests failed; their complete log is ' + at + '.');
  return { ...requirePassingTap(log, HELPER_CASES, 'split helper tests'), exit_code: 0,
    log: at, log_sha256: digest(log), fixtures_removed: fixturesRemoved };
}

/** Fixture entry point; native CLI accepts only the checker's out and commit placeholders. */
export function checkRetainedCandidate({ home, out, checkerCommit, policy, helperChecks, checkerFiles = [] }) {
  checkedPolicy(policy); checkOutputFolder(out, home, checkerCommit, policy);
  const paths = taskPaths(home, policy), candidate = candidatePaths(paths.target, policy).retained;
  const entries = findCurrentEntries(home, paths.source, policy);
  const input = { source: paths.source, entries, target: paths.target, candidate };
  const before = readState(input, policy), node = interpreterIdentity();
  const fixtures = mkdtempSync(join(out, 'candidate-test-fixtures-'));
  const env = { ...process.env, PATH: dirname(node.executable) + ':' + (process.env.PATH || ''),
    TMPDIR: fixtures, TMP: fixtures, TEMP: fixtures };
  delete env.NODE_TEST_CONTEXT; delete env.NODE_OPTIONS;
  const done = spawnSync(node.executable, ['--test', '--test-reporter=tap', ...TESTS], {
    cwd: candidate, env, encoding: 'utf8', timeout: 240000,
    maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  });
  const tap = (done.stdout || '') + (done.stderr || ''), tapAt = join(out, 'coordinator-check.tap');
  writeFileSync(tapAt, tap, { flag: 'wx', mode: 0o400 });
  let fixturesRemoved = false; try { rmdirSync(fixtures); fixturesRemoved = true; } catch {}
  if (done.error || done.status !== 0) throw refuse('The unchanged111 candidate tests failed; the actual TAP is ' + tapAt + '.');
  const counts = requirePassingTap(tap, 111, 'retained candidate tests');
  const after = readState(input, policy); unchangedState(before, after);
  const nodeAfter = interpreterIdentity();
  if (JSON.stringify(node) !== JSON.stringify(nodeAfter)) throw refuse('The checker interpreter changed during the tests.');
  const manifestAt = join(out, 'coordinator-inventories.json');
  writeFileSync(manifestAt, before.manifest, { flag: 'wx', mode: 0o400 });
  writeFileSync(join(out, 'original-failed-gate.log'), before.firstLog, { flag: 'wx', mode: 0o400 });
  const receipt = { checked: true, prepared: false, placed: false,
    checker_commit: checkerCommit, steps_file: STEPS_FILE, checker_step: CHECKER_STEP,
    checker_package_files: checkerFiles, output: out, interpreter: node,
    ...stateProof(before, policy), test_files: TESTS, ...counts,
    failed: 0, skipped: 0, cancelled: 0, todo: 0, test_exit_code: 0,
    tap: tapAt, tap_sha256: digest(tap), manifest: manifestAt,
    original_failed_log: join(out, 'original-failed-gate.log'), source_and_candidate_unchanged: true,
    original_source_unchanged: true, candidate_unchanged: true,
    helper_checks: helperChecks, fixtures_removed: fixturesRemoved,
    authority: 'The existing committed-steps checker supplied execution authority. The parent must verify its authenticated outer ok/commit/step result and retain these exact receipt/TAP bytes before finalization.' };
  const receiptAt = join(out, 'coordinator-check-receipt.json');
  writeFileSync(receiptAt, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o400 });
  return { receipt, receipt_file: receiptAt, receipt_sha256: digest(readFileSync(receiptAt)) };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let safeOut;
  try {
    const [out, checkerCommit, ...extra] = process.argv.slice(2);
    if (extra.length || !out || !checkerCommit) throw refuse('The committed driver accepts only its checker output and commit placeholders.');
    const policy = checkedPolicy(JSON.parse(readFileSync(join(HERE, 'coordinator-correction.json'), 'utf8')));
    const home = realFolder(homedir()); safeOut = checkOutputFolder(out, home, checkerCommit, policy);
    const checkout = checkoutProof(checkerCommit);
    interpreterIdentity();
    const helperChecks = runSplitSelfTests(safeOut);
    const result = checkRetainedCandidate({ home, out: safeOut, checkerCommit, policy, helperChecks, checkerFiles: checkout.files });
    console.log(JSON.stringify({ checked: true, candidate_commit: result.receipt.candidate_commit,
      cases: result.receipt.cases, passed: result.receipt.passed, receipt: result.receipt_file,
      receipt_sha256: result.receipt_sha256, tap_sha256: result.receipt.tap_sha256 }));
  } catch (error) {
    if (safeOut) {
      try { writeFileSync(join(safeOut, 'checker-refusal.json'), JSON.stringify({ checked: false, prepared: false, placed: false, reason: error.message }), { flag: 'wx' }); } catch {}
    }
    console.log(JSON.stringify({ checked: false, prepared: false, placed: false, error: error.message })); process.exitCode = 1;
  }
}
