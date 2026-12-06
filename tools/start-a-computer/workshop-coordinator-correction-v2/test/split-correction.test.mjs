import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TESTS, SCAFFOLD, blob, digest, gitRead, candidatePaths, packageProof } from '../correction-state.mjs';
import { checkRetainedCandidate } from '../check-retained-candidate.mjs';
import { finalizeCandidate } from '../finalize-retained-candidate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)), PACKAGE = dirname(HERE);
const FIXED = JSON.parse(readFileSync(join(PACKAGE, 'coordinator-correction.json'), 'utf8'));
const OWNER = 'tools/start-a-computer/do-work/contained-row-owner.mjs';
const OWNER_TEST = 'tools/start-a-computer/test/contained-owner.test.mjs';
const CLIENT = 'tools/start-a-computer/do-work/contained-row-client.mjs';
const CLIENT_TEST = 'tools/start-a-computer/test/contained-row-client.test.mjs';
const CARD_TEST = 'tools/start-a-computer/test/contained-cards.test.mjs';
const roots = [];
function writable(at) {
  const stat = lstatSync(at); if (stat.isSymbolicLink()) return;
  chmodSync(at, stat.mode | (stat.isDirectory() ? 0o700 : 0o600));
  if (stat.isDirectory()) for (const name of readdirSync(at)) writable(join(at, name));
}
after(() => { for (const root of roots) { writable(root); rmSync(root, { recursive: true, force: true }); } });

function suite(count) {
  return "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
    + Array.from({ length: count }, (_, i) => "test('case " + i + "', () => assert.equal(1, 1));\n").join('');
}

function fixture({ fail = false, mutate = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'split-coordinator-test-'))); roots.push(root);
  const home = join(root, 'person'), project = join(home, 'dev', 'trillion-workshop');
  const state = join(home, 'Library', 'Application Support', 'Trillion', 'computer', 'persons', 'fixture-owner');
  let source = join(home, '.trillion', 'places', 'starting', 'source');
  const entries = join(state, 'tool-places'), target = join(project, '.trillion-coordinator-repair-20261205',
    'tools', 'workshop-coordinator-correction', 'candidate-parent');
  for (const at of [source, entries, target]) mkdirSync(at, { recursive: true });
  writeFileSync(join(target, 'README.md'), SCAFFOLD);
  const put = (path, bytes) => { mkdirSync(dirname(join(source, path)), { recursive: true }); writeFileSync(join(source, path), bytes); };
  for (const file of FIXED.preserved_files) put(file.path, '// Kept fixture ' + file.path + '\n');
  for (const path of TESTS.filter(path => path !== CLIENT_TEST)) put(path, suite(path === CARD_TEST ? 94 : 1));
  put(OWNER, 'export const owner = "before";\n');
  put('package-lock.json', '{"name":"split-fixture","lockfileVersion":3}\n');
  put('source.mjs', 'export const kept = 42;\n'); chmodSync(join(source, 'source.mjs'), 0o755);
  gitRead(source, ['init']); gitRead(source, ['add', '--', '.']);
  gitRead(source, ['-c', 'user.name=Split fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixed original fixture']);
  const parent = gitRead(source, ['rev-parse', 'HEAD']), tree = gitRead(source, ['rev-parse', 'HEAD^{tree}']);
  const ordinary = join(home, '.trillion', 'places', 'workshop-relocated-' + parent);
  renameSync(dirname(source), ordinary); source = join(ordinary, 'source');
  const count = gitRead(source, ['ls-files', '-z']).split('\0').filter(Boolean).length;
  const modules = join(source, 'node_modules', 'fixture'); mkdirSync(modules, { recursive: true });
  writeFileSync(join(modules, 'runtime.mjs'), 'export const runtime = true;\n');
  mkdirSync(join(source, 'node_modules', '.bin')); symlinkSync('../fixture/runtime.mjs', join(source, 'node_modules', '.bin', 'fixture'));
  const entry = JSON.stringify({ label: 'workshop', packages: 'tools', commit: parent, place: { at: source }, digests_blake3: 'fixture' });
  writeFileSync(join(entries, 'workshop.json'), entry);
  const policy = structuredClone(FIXED);
  Object.assign(policy, { commit: parent, tree, entry_sha256: digest(entry), source_files: count,
    candidate_files: count + 2, runtime_roots: ['node_modules'] });
  for (const guard of policy.preserved_files) guard.blob = blob(readFileSync(join(source, guard.path)));
  let ownerTests = suite(1) + "import { spawnSync } from 'node:child_process';\n"
    + "test('the child uses the same admitted interpreter', () => { const child = spawnSync('node', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }); assert.equal(child.status, 0); assert.equal(child.stdout, process.execPath); });\n";
  if (fail) ownerTests = ownerTests.replace('assert.equal(1, 1)', 'assert.equal(1, 2)');
  if (mutate) ownerTests += "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('../../../source.mjs', import.meta.url), 'unapproved\\n');\n";
  const afterBytes = { [OWNER]: 'export const owner = "after";\n', [CLIENT]: 'export const client = true;\n',
    [OWNER_TEST]: ownerTests, [CLIENT_TEST]: suite(8) };
  for (const file of policy.files) {
    file.before_blob = file.before_blob === null ? null : blob(readFileSync(join(source, file.path)));
    file.after = afterBytes[file.path]; file.after_blob = blob(file.after);
  }
  const places = candidatePaths(target, policy); mkdirSync(places.stage);
  gitRead(places.stage, ['clone', '--local', '--no-hardlinks', '--no-checkout', '--dissociate', '--', source, places.retained]);
  gitRead(places.retained, ['remote', 'remove', 'origin']); gitRead(places.retained, ['checkout', '--detach', parent]);
  cpSync(join(source, 'node_modules'), join(places.retained, 'node_modules'), { recursive: true, verbatimSymlinks: true });
  for (const file of policy.files) writeFileSync(join(places.retained, file.path), file.after);
  gitRead(places.retained, ['add', '--', ...policy.files.map(file => file.path)]);
  gitRead(places.retained, ['-c', 'user.name=Split fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixed retained fixture']);
  policy.candidate_commit = gitRead(places.retained, ['rev-parse', 'HEAD']);
  const firstLog = '# tests 111\n# pass 102\n# fail 9\n# cancelled 0\n# skipped 0\n# todo 0\n';
  policy.first_failed_gate_sha256 = digest(firstLog);
  writeFileSync(places.firstLog, firstLog);
  writeFileSync(places.firstRefusal, JSON.stringify({ prepared: false, placed: false, source, stage: places.stage, reason: 'original fixture failure' }));
  const checkerCommit = 'a'.repeat(40), out = join(project, policy.checker_output_relative, checkerCommit.slice(0, 12) + '-fixture');
  mkdirSync(out, { recursive: true });
  const helperLog = '# tests 16\n# pass 16\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  const helperAt = join(out, 'split-helper-self-tests.log'); writeFileSync(helperAt, helperLog);
  const helperChecks = { cases: 16, passed: 16, exit_code: 0, log: helperAt, log_sha256: digest(helperLog), fixture: true };
  const check = () => checkRetainedCandidate({ home, out, checkerCommit, policy, helperChecks, checkerFiles: packageProof(PACKAGE) });
  const input = () => ({ expected_entry_sha256: policy.entry_sha256, expected_checker_commit: checkerCommit,
    expected_checker_receipt_sha256: digest(readFileSync(join(out, 'coordinator-check-receipt.json'))),
    expected_checker_log_sha256: digest(readFileSync(join(out, 'coordinator-check.tap'))),
    computer: { 'read-a-folder': [{ folder: source }, { folder: entries }, { folder: out }], 'change-a-folder': { folder: target } } });
  const finalize = (given = input()) => finalizeCandidate(given, { targetFolder: target, policy, packaged: PACKAGE });
  return { root, home, project, state, source, entries, target, places, policy, checkerCommit, out, firstLog, check, input, finalize };
}

function changeReceipt(f, change) {
  const at = join(f.out, 'coordinator-check-receipt.json'), value = JSON.parse(readFileSync(at, 'utf8'));
  change(value); chmodSync(at, 0o600); writeFileSync(at, JSON.stringify(value, null, 2) + '\n');
}

test('the driver runs all111 cases with its recorded interpreter even when inherited PATH has a different node', () => {
  const f = fixture(), oldPath = process.env.PATH, poison = join(f.root, 'wrong-node'); mkdirSync(poison);
  writeFileSync(join(poison, 'node'), '#!/bin/sh\nprintf wrong-node\n', { mode: 0o755 });
  const index = readFileSync(join(f.source, '.git', 'index'));
  try {
    process.env.PATH = poison + ':' + oldPath;
    const answer = f.check(); assert.equal(answer.receipt.checked, true); assert.equal(answer.receipt.cases, 111);
    assert.equal(answer.receipt.passed, 111); assert.equal(answer.receipt.interpreter.executable, realpathSync(process.execPath));
    assert.match(answer.receipt.interpreter.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(readFileSync(join(f.source, '.git', 'index')), index);
    assert.equal(readFileSync(f.places.firstLog, 'utf8'), f.firstLog);
    assert.equal(existsSync(f.places.final), false);
  } finally { process.env.PATH = oldPath; }
});

test('actual test failure and a passing suite that changes candidate bytes both refuse a success receipt', () => {
  const failed = fixture({ fail: true }); assert.throws(failed.check, /candidate tests failed/);
  assert.equal(existsSync(join(failed.out, 'coordinator-check-receipt.json')), false);
  assert.equal(readFileSync(failed.places.firstLog, 'utf8'), failed.firstLog);
  const changed = fixture({ mutate: true }); assert.throws(changed.check, /actual tracked source bytes differ/);
  assert.equal(existsSync(join(changed.out, 'coordinator-check-receipt.json')), false);
  assert.equal(readFileSync(join(changed.source, 'source.mjs'), 'utf8'), 'export const kept = 42;\n');
});

test('the driver refuses a candidate HEAD other than the independently observed fixed commit', () => {
  const f = fixture(); f.policy.candidate_commit = '0'.repeat(40);
  assert.throws(f.check, /independently observed HEAD/);
});

test('account entry lookup refuses two exact matches instead of selecting an arbitrary account', () => {
  const f = fixture(), other = join(dirname(f.state), 'other-account', 'tool-places'); mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'workshop.json'), readFileSync(join(f.entries, 'workshop.json')));
  assert.throws(f.check, /exactly one native account match/);
});

test('the finalizer publishes the same verified commit and preserves original source and failed-stage evidence', () => {
  const f = fixture(); f.check(); const answer = f.finalize();
  assert.equal(answer.prepared, true); assert.equal(answer.placed, false); assert.equal(answer.commit, f.policy.candidate_commit);
  assert.equal(answer.parent, f.policy.commit); assert.equal(answer.source_files, f.policy.candidate_files);
  assert.equal(answer.checks.cases, 111); assert.equal(answer.checks.passed, 111);
  assert.equal(gitRead(f.source, ['rev-parse', 'HEAD']), f.policy.commit);
  assert.equal(gitRead(answer.source, ['rev-parse', 'HEAD']), f.policy.candidate_commit);
  assert.equal(readFileSync(f.places.firstLog, 'utf8'), f.firstLog); assert.equal(existsSync(f.places.firstRefusal), true);
  assert.equal(lstatSync(join(answer.source, OWNER)).mode & 0o222, 0);
  assert.equal(existsSync(f.places.retained), false);
});

test('a completed destination is revalidated on retry even though the retained source has moved', () => {
  const f = fixture(); f.check(); const first = f.finalize();
  const lock = join(f.target, '.workshop-coordinator-finalization-' + f.policy.candidate_commit + '.lock');
  writeFileSync(lock, 'stale writer\n');
  const again = f.finalize(); assert.equal(again.existing_destination_verified, true); assert.equal(again.commit, first.commit);
  assert.equal(readFileSync(lock, 'utf8'), 'stale writer\n');
});

test('the finalizer refuses receipt bytes that differ from the parent-observed hash', () => {
  const f = fixture(); f.check(); const input = f.input(); changeReceipt(f, receipt => { receipt.extra = true; });
  assert.throws(() => f.finalize(input), /exact bytes observed by the parent/); assert.equal(existsSync(f.places.final), false);
});

test('the finalizer refuses TAP bytes that differ even when they still claim111 passes', () => {
  const f = fixture(); f.check(); const input = f.input(), at = join(f.out, 'coordinator-check.tap');
  chmodSync(at, 0o600); writeFileSync(at, readFileSync(at, 'utf8') + '# altered\n');
  assert.throws(() => f.finalize(input), /exact bytes observed by the parent/);
});

test('a refreshed receipt hash cannot make a claimed pass count substitute for the actual full gate', () => {
  const f = fixture(); f.check(); changeReceipt(f, receipt => { receipt.passed = 110; });
  assert.throws(f.finalize, /111-case successful invocation/);
});

test('the finalizer rejects a checker proof that does not match its exact seven published package files', () => {
  const f = fixture(); f.check(); changeReceipt(f, receipt => { receipt.checker_package_files[0].blob = '0'.repeat(40); });
  assert.throws(f.finalize, /exact reviewed package/);
});

test('changed candidate bytes after a successful checker receipt refuse finalization', () => {
  const f = fixture(); f.check(); writeFileSync(join(f.places.retained, 'source.mjs'), 'changed\n');
  assert.throws(f.finalize, /actual tracked source bytes differ/); assert.equal(existsSync(f.places.final), false);
});

test('a changed current native entry after checking refuses finalization', () => {
  const f = fixture(); f.check(); writeFileSync(join(f.entries, 'workshop.json'), '{}');
  assert.throws(f.finalize, /entry changed/);
});

test('changing the original failed gate after checking is detected rather than replacing that history', () => {
  const f = fixture(); f.check(); writeFileSync(f.places.firstLog, f.firstLog + '# changed\n');
  assert.throws(f.finalize, /first_failed_gate_sha256/);
});

test('an existing partial final directory is never overwritten or claimed ready', () => {
  const f = fixture(); f.check(); mkdirSync(f.places.final); writeFileSync(join(f.places.final, 'partial.txt'), 'kept\n');
  assert.throws(f.finalize, /ENOENT/); assert.deepEqual(readdirSync(f.places.final), ['partial.txt']);
  assert.equal(existsSync(f.places.retained), true);
});

test('a write grant containing the original source is refused before any finalization', () => {
  const f = fixture(); f.check(); const input = f.input(), broad = join(f.home, '.trillion', 'places');
  input.computer['change-a-folder'].folder = broad;
  assert.throws(() => finalizeCandidate(input, { targetFolder: broad, policy: f.policy, packaged: PACKAGE }), /overlaps/);
});

test('a retained candidate hardlink back to the original source is refused before tests run', () => {
  const f = fixture(), to = join(f.places.retained, 'source.mjs');
  unlinkSync(to); linkSync(join(f.source, 'source.mjs'), to);
  assert.throws(f.check, /hardlinked/); assert.equal(existsSync(join(f.out, 'coordinator-check.tap')), false);
});
