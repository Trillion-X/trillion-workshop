import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TESTS, SCAFFOLD, HELPER_CASES, blob, digest, gitRead, gitState, taskPaths,
  candidatePaths, packageProof, readState } from '../adoption-state.mjs';
import { prepareCorrection } from '../prepare-inspection-correction.mjs';
import { checkRetainedCandidate } from '../check-inspection-candidate.mjs';
import { finalizeCandidate } from '../finalize-inspection-candidate.mjs';

const PACKAGE = dirname(dirname(fileURLToPath(import.meta.url)));
const FIXED = JSON.parse(readFileSync(join(PACKAGE, 'inspection-correction.json'), 'utf8'));
const OWNER = 'tools/start-a-computer/do-work/contained-row-owner.mjs';
const OWNER_TEST = 'tools/start-a-computer/test/contained-owner.test.mjs';
const CALL = 'tools/start-a-computer/do-work/contained-inspection-call.mjs';
const CALL_TEST = 'tools/start-a-computer/test/contained-inspection-call.test.mjs';
const roots = [];
function writable(at) {
  const stat = lstatSync(at); if (stat.isSymbolicLink()) return;
  chmodSync(at, stat.mode | (stat.isDirectory() ? 0o700 : 0o600));
  if (stat.isDirectory()) for (const name of readdirSync(at)) writable(join(at, name));
}
after(() => { for (const root of roots) { writable(root); rmSync(root, { recursive: true, force: true }); } });

const suite = () => "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fixed fixture', () => assert.equal(2 + 3, 5));\n";
function fixture({ stage = true, fail = false, mutate = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inspection-adoption-test-'))); roots.push(root);
  const home = join(root, 'person'); mkdirSync(home);
  const policy = structuredClone(FIXED);
  policy.reviewed_commit = 'b'.repeat(40); policy.regression_cases = TESTS.length + 1;
  const paths = taskPaths(home, policy), source = paths.source, target = paths.target;
  const state = join(home, 'Library', 'Application Support', 'Trillion', 'computer', 'persons', 'fixture-owner');
  const entries = join(state, 'tool-places');
  for (const path of [source, target, entries]) mkdirSync(path, { recursive: true });
  writeFileSync(join(target, 'README.md'), SCAFFOLD);
  const put = (path, bytes) => { mkdirSync(dirname(join(source, path)), { recursive: true }); writeFileSync(join(source, path), bytes); };
  for (const guard of policy.preserved_files) put(guard.path, '// Preserved fixture ' + guard.path + '\n');
  for (const path of TESTS.filter(path => path !== CALL_TEST)) put(path, suite());
  put(OWNER, 'export const owner = "before";\n');
  put('package-lock.json', '{"name":"inspection-fixture","lockfileVersion":3}\n');
  put('source.mjs', 'export const kept = 42;\n'); chmodSync(join(source, 'source.mjs'), 0o755);
  gitRead(source, ['init']); gitRead(source, ['add', '--', '.']);
  gitRead(source, ['-c', 'user.name=Inspection fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixed original fixture']);
  policy.commit = gitRead(source, ['rev-parse', 'HEAD']); policy.tree = gitRead(source, ['rev-parse', 'HEAD^{tree}']);
  policy.source_files = gitRead(source, ['ls-files', '-z']).split('\0').filter(Boolean).length;
  policy.candidate_files = policy.source_files + 2; policy.runtime_roots = ['node_modules'];
  const modules = join(source, 'node_modules', 'fixture'); mkdirSync(modules, { recursive: true });
  writeFileSync(join(modules, 'runtime.mjs'), 'export const runtime = true;\n');
  mkdirSync(join(source, 'node_modules', '.bin'));
  symlinkSync('../fixture/runtime.mjs', join(source, 'node_modules', '.bin', 'fixture'));
  writeFileSync(join(source, '.git', 'workshop-pages.json'), '[]\n');
  policy.entry_seal = 'e'.repeat(64);
  const entry = JSON.stringify({ label: 'workshop', packages: 'tools', commit: policy.commit,
    place: { at: source }, digests_blake3: policy.entry_seal });
  writeFileSync(join(entries, 'workshop.json'), entry); policy.entry_sha256 = digest(entry);
  for (const guard of policy.preserved_files) guard.blob = blob(readFileSync(join(source, guard.path)));
  let ownerTests = suite() + "import { spawnSync } from 'node:child_process';\n"
    + "test('a child uses the admitted interpreter', () => { const r = spawnSync('node', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }); assert.equal(r.status, 0); assert.equal(r.stdout, process.execPath); });\n";
  if (fail) ownerTests = ownerTests.replace('2 + 3, 5', '2 + 3, 6');
  if (mutate) ownerTests += "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('../../../source.mjs', import.meta.url), 'unexpected change\\n');\n";
  const afterBytes = { [OWNER]: 'export const owner = "inspection corrected";\n', [CALL]: 'export const call = true;\n',
    [OWNER_TEST]: ownerTests, [CALL_TEST]: suite() };
  for (const file of policy.files) {
    if (file.before_blob !== null) file.before_blob = blob(readFileSync(join(source, file.path)));
    file.after = afterBytes[file.path]; file.after_blob = blob(Buffer.from(file.after));
  }
  const places = candidatePaths(target, policy);
  const prepInput = { expected_entry_sha256: policy.entry_sha256,
    computer: { 'read-a-folder': [{ folder: source }, { folder: entries }], 'change-a-folder': { folder: target } } };
  const prepare = (input = prepInput, admitted = target) => prepareCorrection(input, { targetFolder: admitted, policy, packaged: PACKAGE });
  const checkerCommit = 'a'.repeat(40), out = join(paths.outputParent, checkerCommit.slice(0, 12) + '-fixture');
  mkdirSync(out, { recursive: true });
  const helperLog = `# tests ${HELPER_CASES}\n# pass ${HELPER_CASES}\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n`;
  const helperAt = join(out, 'inspection-helper-self-tests.log'); writeFileSync(helperAt, helperLog);
  const helperChecks = { cases: HELPER_CASES, passed: HELPER_CASES, exit_code: 0,
    log: helperAt, log_sha256: digest(helperLog), fixture: true };
  const check = () => checkRetainedCandidate({ home, out, checkerCommit, policy, helperChecks, checkerFiles: packageProof(PACKAGE) });
  const input = () => ({ expected_entry_sha256: policy.entry_sha256, expected_checker_commit: checkerCommit,
    expected_candidate_commit: JSON.parse(readFileSync(places.draft, 'utf8')).candidate_commit,
    expected_preparation_sha256: digest(readFileSync(places.draft)),
    expected_checker_receipt_sha256: digest(readFileSync(join(out, 'inspection-check-receipt.json'))),
    expected_checker_log_sha256: digest(readFileSync(join(out, 'inspection-check.tap'))),
    computer: { 'read-a-folder': [{ folder: source }, { folder: entries }, { folder: out }], 'change-a-folder': { folder: target } } });
  const finalize = (given = input(), admitted = target) => finalizeCandidate(given, { targetFolder: admitted, policy, packaged: PACKAGE });
  const originalGit = gitState(source), prepared = stage ? prepare() : null;
  return { root, home, paths, source, state, entries, target, policy, places, prepare, prepInput, prepared,
    checkerCommit, out, check, input, finalize, originalGit };
}

function changeJson(at, change) {
  const value = JSON.parse(readFileSync(at, 'utf8')); change(value); chmodSync(at, 0o600);
  writeFileSync(at, JSON.stringify(value, null, 2) + '\n');
}

test('preparation copies exactly the reviewed delta, runtime and Git without asserting test acceptance', () => {
  const f = fixture();
  assert.equal(f.prepared.staged, true); assert.equal(f.prepared.prepared, false); assert.equal(f.prepared.placed, false);
  assert.equal(f.prepared.parent, f.policy.commit); assert.equal(f.prepared.source_files, f.policy.candidate_files);
  assert.equal(f.prepared.guarded_corrections.length, 38); assert.equal(f.prepared.guarded_corrections.filter(x => x.superseded).length, 2);
  assert.equal(gitState(f.source), f.originalGit);
  assert.equal(readFileSync(join(f.places.retained, 'node_modules/fixture/runtime.mjs'), 'utf8'), 'export const runtime = true;\n');
  assert.equal(readFileSync(join(f.places.retained, '.git/workshop-pages.json'), 'utf8'), '[]\n');
  assert.notEqual(lstatSync(join(f.source, 'source.mjs')).ino, lstatSync(join(f.places.retained, 'source.mjs')).ino);
  assert.equal(existsSync(join(f.places.retained, '.git/objects/info/alternates')), false);
  assert.equal(existsSync(join(f.out, 'inspection-check.tap')), false);
});

test('a complete staged preparation is revalidated before a stale writer lock is considered', () => {
  const f = fixture(), lock = join(f.target, '.inspection-preparation-' + f.policy.reviewed_commit + '.lock');
  writeFileSync(lock, 'old writer\n'); const again = f.prepare();
  assert.equal(again.existing_candidate_verified, true); assert.equal(again.candidate_commit, f.prepared.candidate_commit);
  assert.equal(readFileSync(lock, 'utf8'), 'old writer\n');
  chmodSync(f.places.draftManifest, 0o600); writeFileSync(f.places.draftManifest, '{}');
  assert.throws(f.prepare, /full inventory/);
});

test('a changed native entry is refused before a candidate is created', () => {
  const f = fixture({ stage: false }); writeFileSync(join(f.entries, 'workshop.json'), '{}');
  assert.throws(f.prepare, /entry changed/); assert.equal(existsSync(f.places.stage), false);
});

test('changed source bytes and invalid reviewed after bytes are refused before copying', () => {
  const f = fixture({ stage: false }); writeFileSync(join(f.source, OWNER), 'changed\n');
  assert.throws(f.prepare, /actual tracked source bytes differ/); assert.equal(existsSync(f.places.stage), false);
  const bad = fixture({ stage: false }); bad.policy.files[0].after += '// unreviewed\n';
  assert.throws(bad.prepare, /after identities or bytes are invalid/); assert.equal(existsSync(bad.places.stage), false);
});

test('a runtime link into protected native state is rejected before copying', () => {
  const f = fixture({ stage: false }), secret = join(f.state, 'fixture.txt'); writeFileSync(secret, 'not source\n');
  symlinkSync(secret, join(f.source, 'node_modules', 'escape'));
  assert.throws(f.prepare, /protected native state/); assert.equal(existsSync(f.places.stage), false);
});

test('broad or symlinked writable targets cannot replace the dedicated candidate-parent', () => {
  const f = fixture({ stage: false }), input = structuredClone(f.prepInput);
  input.computer['change-a-folder'].folder = dirname(f.source);
  assert.throws(() => f.prepare(input, dirname(f.source)), /overlaps/);
  const alias = join(f.root, 'alias'); symlinkSync(f.target, alias); input.computer['change-a-folder'].folder = alias;
  assert.throws(() => f.prepare(input, alias), /not a linked path/);
  assert.equal(existsSync(f.places.stage), false);
});

test('source Git alternates are refused without changing the original index', () => {
  const f = fixture({ stage: false }), index = readFileSync(join(f.source, '.git/index'));
  writeFileSync(join(f.source, '.git/objects/info/alternates'), '/unapproved/objects\n');
  assert.throws(f.prepare, /self-contained/); assert.deepEqual(readFileSync(join(f.source, '.git/index')), index);
  assert.equal(existsSync(f.places.stage), false);
});

test('an incomplete staged directory is retained and never overwritten on retry', () => {
  const f = fixture({ stage: false }); mkdirSync(f.places.stage); writeFileSync(join(f.places.stage, 'partial'), 'kept\n');
  assert.throws(f.prepare); assert.deepEqual(readdirSync(f.places.stage), ['partial']);
});

test('the checker runs only the fixed focused suite with its actual admitted interpreter', () => {
  const f = fixture(), oldPath = process.env.PATH, wrong = join(f.root, 'wrong-node'); mkdirSync(wrong);
  writeFileSync(join(wrong, 'node'), '#!/bin/sh\nprintf wrong-node\n', { mode: 0o755 });
  try {
    process.env.PATH = wrong + ':' + oldPath;
    const answer = f.check(); assert.equal(answer.receipt.cases, f.policy.regression_cases);
    assert.deepEqual(answer.receipt.test_files, TESTS); assert.equal(answer.receipt.interpreter.executable, realpathSync(process.execPath));
    assert.equal(answer.receipt.preparation_sha256, f.prepared.preparation_sha256);
    assert.equal(gitState(f.source), f.originalGit); assert.equal(existsSync(f.places.final), false);
  } finally { process.env.PATH = oldPath; }
});

test('a failed test or passing tests that modify candidate bytes cannot yield a success receipt', () => {
  const failed = fixture({ fail: true }); assert.throws(failed.check, /candidate tests failed/);
  assert.equal(existsSync(join(failed.out, 'inspection-check-receipt.json')), false);
  const changed = fixture({ mutate: true }); assert.throws(changed.check, /actual tracked source bytes differ/);
  assert.equal(existsSync(join(changed.out, 'inspection-check-receipt.json')), false);
  assert.equal(gitState(changed.source), changed.originalGit);
});

test('a candidate hardlink to source is refused before tests run', () => {
  const f = fixture(), to = join(f.places.retained, 'source.mjs'); unlinkSync(to); linkSync(join(f.source, 'source.mjs'), to);
  assert.throws(f.check, /hardlinked/); assert.equal(existsSync(join(f.out, 'inspection-check.tap')), false);
});

test('finalization binds the parent-observed staged receipt rather than trusting the same candidate flag', () => {
  const f = fixture(); f.check(); const input = f.input();
  changeJson(f.places.draft, value => { value.extra = true; });
  assert.throws(() => f.finalize(input), /parent-observed preparation/); assert.equal(existsSync(f.places.final), false);
});

test('finalization publishes the same tested commit with read-only files and leaves source unchanged', () => {
  const f = fixture(); f.check(); const answer = f.finalize();
  assert.equal(answer.prepared, true); assert.equal(answer.placed, false); assert.equal(answer.commit, f.prepared.candidate_commit);
  assert.equal(answer.parent, f.policy.commit); assert.equal(answer.checks.cases, f.policy.regression_cases);
  assert.equal(gitState(f.source), f.originalGit); assert.equal(gitRead(answer.source, ['rev-parse', 'HEAD']), answer.commit);
  assert.equal(lstatSync(join(answer.source, OWNER)).mode & 0o222, 0); assert.equal(existsSync(f.places.retained), false);
  assert.equal(existsSync(f.places.draft), true);
});

test('completed finalization is revalidated despite a stale lock and an incomplete final directory is refused', () => {
  const f = fixture(); f.check(); const first = f.finalize();
  const lock = join(f.target, '.inspection-finalization-' + first.commit + '.lock'); writeFileSync(lock, 'old writer\n');
  assert.equal(f.finalize().existing_destination_verified, true); assert.equal(readFileSync(lock, 'utf8'), 'old writer\n');
  const partial = fixture(); partial.check(); mkdirSync(partial.places.final); writeFileSync(join(partial.places.final, 'partial'), 'kept\n');
  assert.throws(partial.finalize); assert.deepEqual(readdirSync(partial.places.final), ['partial']);
  assert.equal(existsSync(partial.places.retained), true);
});

test('parent-observed checker receipt and full TAP hashes are both enforced', () => {
  const f = fixture(); f.check(); const input = f.input();
  changeJson(join(f.out, 'inspection-check-receipt.json'), value => { value.extra = true; });
  assert.throws(() => f.finalize(input), /exact bytes observed by the parent/);
  const tap = fixture(); tap.check(); const tapInput = tap.input(), at = join(tap.out, 'inspection-check.tap');
  chmodSync(at, 0o600); writeFileSync(at, readFileSync(at, 'utf8') + '# changed\n');
  assert.throws(() => tap.finalize(tapInput), /exact bytes observed by the parent/);
});

test('refreshed hashes cannot authorize wrong pass counts or a different committed helper package', () => {
  const f = fixture(); f.check(); const at = join(f.out, 'inspection-check-receipt.json');
  changeJson(at, value => { value.passed--; }); assert.throws(f.finalize, /focused successful invocation/);
  changeJson(at, value => { value.passed++; value.checker_package_files[0].blob = '0'.repeat(40); });
  assert.throws(f.finalize, /exact reviewed package/);
});

test('changed candidate runtime or current entry after checking refuses finalization', () => {
  const f = fixture(); f.check(); writeFileSync(join(f.places.retained, 'node_modules/fixture/runtime.mjs'), 'changed\n');
  assert.throws(f.finalize, /complete tracked\/runtime inventory/); assert.equal(existsSync(f.places.final), false);
  const entry = fixture(); entry.check(); writeFileSync(join(entry.entries, 'workshop.json'), '{}');
  assert.throws(entry.finalize, /entry changed/); assert.equal(existsSync(entry.places.final), false);
});

test('a different candidate pin and a grant containing the old serving source cannot finalize', () => {
  const f = fixture(); f.check(); const input = f.input(); input.expected_candidate_commit = '0'.repeat(40);
  assert.throws(() => f.finalize(input), /parent-observed preparation/);
  const broad = f.input(), parent = dirname(f.source); broad.computer['change-a-folder'].folder = parent;
  assert.throws(() => f.finalize(broad, parent), /overlaps/); assert.equal(gitState(f.source), f.originalGit);
  assert.equal(existsSync(f.places.final), false);
});
