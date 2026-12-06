import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCorrection, digest, gitRead, requirePassingTap, TESTS } from '../prepare-workshop-coordinator-correction.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXED = JSON.parse(readFileSync(join(HERE, '..', 'coordinator-correction.json'), 'utf8'));
const SCAFFOLD = readFileSync(join(HERE, '..', 'candidate-parent', 'README.md'), 'utf8');
const OWNER = 'tools/start-a-computer/do-work/contained-row-owner.mjs';
const OWNER_TEST = 'tools/start-a-computer/test/contained-owner.test.mjs';
const CLIENT = 'tools/start-a-computer/do-work/contained-row-client.mjs';
const CLIENT_TEST = 'tools/start-a-computer/test/contained-row-client.test.mjs';
const CARD_TEST = 'tools/start-a-computer/test/contained-cards.test.mjs';
const roots = [];
const blob = text => { const b = Buffer.from(text); return createHash('sha1').update('blob ' + b.length + '\0').update(b).digest('hex'); };

function writable(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  chmodSync(path, stat.mode | (stat.isDirectory() ? 0o700 : 0o600));
  if (stat.isDirectory()) for (const name of readdirSync(path)) writable(join(path, name));
}
after(() => { for (const path of roots) { writable(path); rmSync(path, { recursive: true, force: true }); } });

function suite(cases, suffix = '') {
  return "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
    + Array.from({ length: cases }, (_, n) => "test('fixed fixture case " + n + "', () => assert.equal(1, 1));\n").join('') + suffix;
}

function fixture({ pages = false, failRegression = false, mutateCandidate = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'coordinator-correction-test-'))); roots.push(root);
  const home = join(root, 'person');
  const state = join(home, 'Library', 'Application Support', 'Trillion', 'computer', 'persons', 'fixture-owner');
  let source = join(home, '.trillion', 'places', 'preparing-fixture', 'source');
  const entries = join(state, 'tool-places');
  const target = join(home, 'dev', 'fixture-project', '.trillion-coordinator-repair-20261205',
    'tools', 'workshop-coordinator-correction', 'candidate-parent');
  for (const folder of [source, entries, target]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(target, 'README.md'), SCAFFOLD);
  const put = (path, text) => { mkdirSync(dirname(join(source, path)), { recursive: true }); writeFileSync(join(source, path), text); };
  for (const guard of FIXED.preserved_files) put(guard.path, '// Kept fixture bytes for ' + guard.path + '\n');
  for (const path of TESTS.filter(path => path !== CLIENT_TEST)) put(path, suite(path === CARD_TEST ? 94 : 1));
  put(OWNER, 'export const owner = "before";\n');
  put('package-lock.json', '{"name":"coordinator-fixture","lockfileVersion":3}\n');
  put('source.mjs', 'export const kept = 42;\n'); chmodSync(join(source, 'source.mjs'), 0o755);
  gitRead(source, ['init']); gitRead(source, ['add', '--', '.']);
  gitRead(source, ['-c', 'user.name=Coordinator fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixed local fixture']);
  const commit = gitRead(source, ['rev-parse', 'HEAD']), tree = gitRead(source, ['rev-parse', 'HEAD^{tree}']);
  const placed = join(home, '.trillion', 'places', 'workshop-relocated-' + commit);
  renameSync(dirname(source), placed); source = join(placed, 'source');
  const trackedCount = gitRead(source, ['ls-files', '-z']).split('\0').filter(Boolean).length;
  const runtime = join(source, 'node_modules', 'fixture-package');
  mkdirSync(runtime, { recursive: true }); writeFileSync(join(runtime, 'runtime.mjs'), 'export const runtime = true;\n');
  mkdirSync(join(source, 'node_modules', '.bin'));
  symlinkSync('../fixture-package/runtime.mjs', join(source, 'node_modules', '.bin', 'fixture'));
  const outside = join(home, 'outside-runtime'); mkdirSync(outside);
  writeFileSync(join(outside, 'owned.mjs'), 'export const owner = true;\n');
  symlinkSync(join(outside, 'owned.mjs'), join(source, 'node_modules', 'owned.mjs'));
  if (pages) {
    writeFileSync(join(source, '.git', 'workshop-pages.json'), '["fixture-page"]\n');
    const built = join(source, 'tools', 'fixture-page', 'show', 'built');
    mkdirSync(built, { recursive: true }); writeFileSync(join(built, 'index.html'), '<p>kept page</p>\n');
  }
  const entry = JSON.stringify({ label: 'workshop', packages: 'tools', commit, place: { at: source }, digests_blake3: 'fixture' });
  writeFileSync(join(entries, 'workshop.json'), entry);
  const policy = structuredClone(FIXED);
  Object.assign(policy, { commit, tree, entry_sha256: digest(entry), source_files: trackedCount,
    candidate_files: trackedCount + 2, runtime_roots: ['node_modules'] });
  for (const guard of policy.preserved_files) guard.blob = blob(readFileSync(join(source, guard.path)));
  let ownerTests = suite(2);
  if (failRegression) ownerTests = ownerTests.replace('assert.equal(1, 1)', 'assert.equal(1, 2)');
  if (mutateCandidate) ownerTests += "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('../../../source.mjs', import.meta.url), 'unapproved change\\n');\n";
  const after = { [OWNER]: 'export const owner = "after";\n', [CLIENT]: 'export const client = true;\n',
    [OWNER_TEST]: ownerTests, [CLIENT_TEST]: suite(8) };
  for (const file of policy.files) {
    file.before_blob = file.before_blob === null ? null : blob(readFileSync(join(source, file.path)));
    file.after = after[file.path]; file.after_blob = blob(file.after);
  }
  const input = { expected_entry_sha256: policy.entry_sha256, computer: {
    'read-a-folder': [{ folder: source }, { folder: entries }], 'change-a-folder': { folder: target }
  } };
  const options = { sourceFolder: source, entryFolder: entries, targetFolder: target, policy,
    preparerChecks: { cases: 22, passed: 22, exit_code: 0 } };
  const final = join(target, 'workshop-coordinator-corrected-' + policy.reviewed_commit);
  return { root, home, state, source, entries, target, input, options, policy, final,
    lock: join(target, '.workshop-coordinator-correction-' + policy.reviewed_commit + '.lock'),
    run: () => prepareCorrection(input, options) };
}

test('derives exactly four reviewed paths, preserves all other bytes and runs all 111 fixed cases', () => {
  const f = fixture(), beforeIndex = readFileSync(join(f.source, '.git', 'index'));
  const answer = f.run();
  assert.equal(answer.prepared, true); assert.equal(answer.placed, false);
  assert.equal(answer.parent, f.policy.commit); assert.notEqual(answer.commit, f.policy.commit);
  assert.equal(answer.source_files, f.policy.source_files + 2);
  assert.deepEqual(answer.changed_paths, f.policy.files.map(file => file.path).sort());
  assert.equal(answer.guarded_corrections.length, 36); assert.equal(answer.unchanged_guarded_files, 34);
  assert.equal(answer.original_source_unchanged, true); assert.equal(answer.git_self_contained, true);
  assert.equal(answer.no_shared_hardlinks, true); assert.equal(answer.checks.cases, 111); assert.equal(answer.checks.passed, 111);
  assert.deepEqual(readFileSync(join(f.source, '.git', 'index')), beforeIndex);
  assert.equal(gitRead(f.source, ['rev-parse', 'HEAD']), f.policy.commit);
  assert.equal(existsSync(join(f.source, CLIENT)), false);
  for (const file of f.policy.files) assert.equal(readFileSync(join(answer.source, file.path), 'utf8'), file.after);
  assert.equal(readlinkSync(join(answer.source, 'node_modules', 'owned.mjs')), readlinkSync(join(f.source, 'node_modules', 'owned.mjs')));
  assert.equal(readlinkSync(join(answer.source, 'node_modules', '.bin', 'fixture')), '../fixture-package/runtime.mjs');
  assert.equal(gitRead(answer.source, ['remote']), '');
  assert.equal(gitRead(answer.source, ['rev-list', '--parents', '-n', '1', 'HEAD']), answer.commit + ' ' + f.policy.commit);
  assert.equal(lstatSync(join(answer.source, 'source.mjs')).mode & 0o222, 0);
  assert.notEqual(lstatSync(join(answer.source, 'source.mjs')).ino, lstatSync(join(f.source, 'source.mjs')).ino);
  assert.equal(existsSync(join(answer.source, '.git', 'objects', 'info', 'alternates')), false);
  assert.equal(answer.manifest_sha256, digest(readFileSync(answer.manifest)));
  assert.equal(JSON.parse(readFileSync(join(f.final, 'preparation.json'))).commit, answer.commit);
});

test('an equal repeat verifies the candidate, manifest and real passing log without another commit', () => {
  const f = fixture(), first = f.run(), names = readdirSync(f.target), second = f.run();
  assert.equal(second.source, first.source); assert.equal(second.commit, first.commit);
  assert.equal(second.existing_destination_verified, true); assert.deepEqual(readdirSync(f.target), names);
});

test('a changed native entry is refused before any candidate write', () => {
  const f = fixture(); writeFileSync(join(f.entries, 'workshop.json'), '{}');
  assert.throws(f.run, /entry changed/); assert.deepEqual(readdirSync(f.target), ['README.md']);
});

test('a different fixed source tree is refused before copying', () => {
  const f = fixture(); f.options.policy = { ...f.policy, tree: '0'.repeat(40) };
  assert.throws(f.run, /commit or tree differs/); assert.deepEqual(readdirSync(f.target), ['README.md']);
});

test('an incorrect reviewed before blob is refused even with a matching policy guard', () => {
  const f = fixture(); f.policy.files.find(file => file.path === OWNER).before_blob = '0'.repeat(40);
  f.policy.preserved_files.find(file => file.path === OWNER).blob = '0'.repeat(40);
  assert.throws(f.run, /before bytes or absence changed/); assert.deepEqual(readdirSync(f.target), ['README.md']);
});

test('caller-independent policy validation rejects undeclared paths and mismatched literal after bytes', () => {
  const f = fixture(), old = f.policy.files[0].path;
  f.policy.files[0].path = 'unreviewed.mjs'; assert.throws(f.run, /undeclared path/);
  f.policy.files[0].path = old; f.policy.files[0].after += 'extra'; assert.throws(f.run, /identities or bytes are invalid/);
});

test('a write grant to an ancestor of the live ordinary source is refused', () => {
  const f = fixture(), broad = join(f.home, '.trillion', 'places');
  f.input.computer['change-a-folder'].folder = broad; f.options.targetFolder = broad;
  assert.throws(f.run, /overlaps/); assert.equal(existsSync(f.final), false);
});

test('a linked destination cannot stand in for the dedicated real writable directory', () => {
  const f = fixture(), alias = join(f.home, 'candidate-alias'); symlinkSync(f.target, alias);
  f.input.computer['change-a-folder'].folder = alias; f.options.targetFolder = alias;
  assert.throws(f.run, /real directory/);
});

test('a protected native-state destination is refused', () => {
  const f = fixture(); f.input.computer['change-a-folder'].folder = f.state; f.options.targetFolder = f.state;
  assert.throws(f.run, /overlaps/);
});

test('a runtime link into protected state is refused without dereferencing or copying it', () => {
  const f = fixture(), closed = join(f.state, 'not-source.txt'); writeFileSync(closed, 'closed\n');
  symlinkSync(closed, join(f.source, 'node_modules', 'closed'));
  assert.throws(f.run, /protected native state/); assert.deepEqual(readdirSync(f.target), ['README.md']);
});

test('a relative runtime link that escapes its source owner is refused', () => {
  const f = fixture(); symlinkSync('../../../../../outside-runtime/owned.mjs', join(f.source, 'node_modules', 'escape'));
  assert.throws(f.run, /relative runtime link/);
});

test('untracked content outside declared runtime roots is refused', () => {
  const f = fixture(); writeFileSync(join(f.source, 'unowned.txt'), 'unowned\n');
  assert.throws(f.run, /outside the declared runtime roots/);
});

test('changed actual tracked bytes are refused even though HEAD is still the expected commit', () => {
  const f = fixture(); writeFileSync(join(f.source, 'source.mjs'), 'changed\n');
  assert.throws(f.run, /actual tracked source bytes differ/);
});

test('a borrowed Git object store is refused before any clone', () => {
  const f = fixture(); mkdirSync(join(f.source, '.git', 'objects', 'info'), { recursive: true });
  writeFileSync(join(f.source, '.git', 'objects', 'info', 'alternates'), '\n');
  assert.throws(f.run, /without worktree pointers or alternates/);
});

test('the native page-owner receipt and generated page bytes remain part of the checked inventory', () => {
  const f = fixture({ pages: true }), answer = f.run();
  assert.deepEqual(answer.runtime_roots, ['node_modules', 'tools/fixture-page/show/built']);
  assert.equal(readFileSync(join(answer.source, '.git', 'workshop-pages.json'), 'utf8'), '["fixture-page"]\n');
  assert.equal(readFileSync(join(answer.source, 'tools', 'fixture-page', 'show', 'built', 'index.html'), 'utf8'), '<p>kept page</p>\n');
  assert.equal(answer.page_owner_receipt_sha256, digest('["fixture-page"]\n'));
});

test('an actual candidate regression failure keeps evidence and publishes no ready source', () => {
  const f = fixture({ failRegression: true }); assert.throws(f.run, /regressions failed/);
  assert.equal(existsSync(f.final), false);
  const staged = readdirSync(f.target).filter(name => name.startsWith('.workshop-coordinator-correction-'));
  assert.equal(staged.length, 1);
  const refused = JSON.parse(readFileSync(join(f.target, staged[0], 'refusal.json')));
  assert.equal(refused.prepared, false); assert.equal(refused.placed, false);
  assert.match(readFileSync(join(f.target, staged[0], 'coordinator-source-regressions.log'), 'utf8'), /^# fail 1$/mu);
  assert.equal(gitRead(f.source, ['rev-parse', 'HEAD']), f.policy.commit);
});

test('a passing test that modifies unrelated candidate bytes is refused before publication', () => {
  const f = fixture({ mutateCandidate: true }); assert.throws(f.run, /actual tracked source bytes differ/);
  assert.equal(existsSync(f.final), false); assert.equal(readFileSync(join(f.source, 'source.mjs'), 'utf8'), 'export const kept = 42;\n');
});

test('a changed copied runtime file invalidates a saved completed result on repeat', () => {
  const f = fixture(), answer = f.run(), path = join(answer.source, 'node_modules', 'fixture-package', 'runtime.mjs');
  chmodSync(path, 0o600); writeFileSync(path, 'changed\n'); assert.throws(f.run, /destination differs/);
});

test('a concurrent writer lock is respected and is not removed by a refusing process', () => {
  const f = fixture(); writeFileSync(f.lock, 'another preparation\n');
  assert.throws(f.run, /EEXIST/); assert.equal(readFileSync(f.lock, 'utf8'), 'another preparation\n');
});

test('a completed verified candidate is recoverable when an old writer left its lock', () => {
  const f = fixture(), first = f.run(); writeFileSync(f.lock, 'stopped after receipt\n');
  const answer = f.run(); assert.equal(answer.commit, first.commit); assert.equal(answer.existing_destination_verified, true);
  assert.equal(readFileSync(f.lock, 'utf8'), 'stopped after receipt\n');
});

test('an incomplete reserved destination is never overwritten or claimed ready', () => {
  const f = fixture(); mkdirSync(f.final); writeFileSync(join(f.final, 'unfinished.txt'), 'retained\n');
  assert.throws(f.run, /ENOENT/); assert.deepEqual(readdirSync(f.final), ['unfinished.txt']);
});

test('the regression gate requires exactly 111 actual passes with no skips, cancellations or todo', () => {
  const passing = '# tests 111\n# pass 111\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.deepEqual(requirePassingTap(passing, 111, 'fixture'), { cases: 111, passed: 111 });
  assert.throws(() => requirePassingTap(passing.replaceAll('111', '110'), 111, 'fixture'), /all 111 cases/);
  assert.throws(() => requirePassingTap(passing.replace('# skipped 0', '# skipped 1'), 111, 'fixture'), /without skips/);
  assert.throws(() => requirePassingTap('', 111, 'fixture'), /all 111 cases/);
});
