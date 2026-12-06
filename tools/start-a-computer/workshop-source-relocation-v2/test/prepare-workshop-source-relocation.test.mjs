import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { prepareRelocation, digest, gitRead } from '../prepare-workshop-source-relocation.mjs';

const roots = [];
function writable(path) {
  const s = lstatSync(path);
  if (s.isSymbolicLink()) return;
  chmodSync(path, s.mode | (s.isDirectory() ? 0o700 : 0o600));
  if (s.isDirectory()) for (const name of readdirSync(path)) writable(join(path, name));
}
after(() => { for (const path of roots) { writable(path); rmSync(path, { recursive: true, force: true }); } });

function fixture({ pages = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'source-relocation-test-'))); roots.push(root);
  const home = join(root, 'person');
  const state = join(home, 'Library', 'Application Support', 'Trillion', 'computer', 'persons', 'fixture-owner');
  const source = join(state, 'tool-runs-kept', 'original-run', 'source');
  const entries = join(state, 'tool-places'), target = join(home, '.trillion', 'places');
  for (const folder of [source, entries, target]) mkdirSync(folder, { recursive: true });
  gitRead(source, ['init']);
  writeFileSync(join(source, 'package-lock.json'), '{"name":"relocation-fixture","lockfileVersion":3}\n');
  writeFileSync(join(source, 'source.mjs'), 'export const kept = 42;\n');
  chmodSync(join(source, 'source.mjs'), 0o755);
  gitRead(source, ['add', '--', 'package-lock.json', 'source.mjs']);
  gitRead(source, ['-c', 'user.name=Relocation fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixed local fixture']);
  const commit = gitRead(source, ['rev-parse', 'HEAD']), tree = gitRead(source, ['rev-parse', 'HEAD^{tree}']);
  const runtime = join(source, 'node_modules', 'fixture-package');
  mkdirSync(runtime, { recursive: true }); writeFileSync(join(runtime, 'runtime.mjs'), 'export const runtime = true;\n');
  mkdirSync(join(source, 'node_modules', '.bin'));
  symlinkSync('../fixture-package/runtime.mjs', join(source, 'node_modules', '.bin', 'fixture'));
  const outside = join(home, 'outside-runtime');
  mkdirSync(outside); writeFileSync(join(outside, 'owned.mjs'), 'export const owner = true;\n');
  symlinkSync(join(outside, 'owned.mjs'), join(source, 'node_modules', 'owned.mjs'));
  if (pages) {
    writeFileSync(join(source, '.git', 'workshop-pages.json'), '["fixture-page"]\n');
    const built = join(source, 'tools', 'fixture-page', 'show', 'built');
    mkdirSync(built, { recursive: true }); writeFileSync(join(built, 'index.html'), '<p>kept page</p>\n');
  }
  const entry = JSON.stringify({ label: 'workshop', packages: 'tools', commit, place: { at: source }, digests_blake3: 'fixture' });
  writeFileSync(join(entries, 'workshop.json'), entry);
  const policy = { id: 'relocate-the-reviewed-workshop-source', commit, tree,
    entry_sha256: digest(entry), source_files: 2, runtime_roots: ['node_modules'] };
  const input = { expected_entry_sha256: policy.entry_sha256, computer: {
    'read-a-folder': [{ folder: source }, { folder: entries }], 'change-a-folder': { folder: target }
  } };
  const options = { sourceFolder: source, entryFolder: entries, targetFolder: target, policy,
    preparerChecks: { cases: 14, passed: 14, exit_code: 0 } };
  return { root, home, state, source, entries, target, input, options, policy,
    run: () => prepareRelocation(input, options) };
}

test('copies the exact commit and every runtime byte/link without source writes or hardlinks', () => {
  const f = fixture(), before = readFileSync(join(f.source, '.git', 'index'));
  const answer = f.run();
  assert.equal(answer.prepared, true); assert.equal(answer.placed, false);
  assert.equal(answer.commit, f.policy.commit); assert.equal(answer.tree, f.policy.tree);
  assert.equal(answer.source_files, 2); assert.equal(answer.git_self_contained, true);
  assert.equal(answer.original_source_unchanged, true);
  assert.deepEqual(readFileSync(join(f.source, '.git', 'index')), before);
  assert.deepEqual(readFileSync(join(answer.source, 'source.mjs')), readFileSync(join(f.source, 'source.mjs')));
  assert.equal(readlinkSync(join(answer.source, 'node_modules', 'owned.mjs')),
    readlinkSync(join(f.source, 'node_modules', 'owned.mjs')));
  assert.equal(readlinkSync(join(answer.source, 'node_modules', '.bin', 'fixture')), '../fixture-package/runtime.mjs');
  assert.equal(gitRead(answer.source, ['remote']), '');
  assert.equal(gitRead(answer.source, ['rev-parse', 'HEAD']), f.policy.commit);
  assert.equal(lstatSync(join(answer.source, 'source.mjs')).mode & 0o222, 0);
  assert.notEqual(lstatSync(join(answer.source, 'source.mjs')).ino, lstatSync(join(f.source, 'source.mjs')).ino);
  assert.equal(existsSync(join(answer.source, '.git', 'objects', 'info', 'alternates')), false);
  const durable = JSON.parse(readFileSync(join(dirname(answer.source), 'relocation.json'), 'utf8'));
  assert.equal(durable.manifest_sha256, digest(readFileSync(durable.manifest)));
  assert.equal(durable.inventory_sha256, answer.inventory_sha256);
});

test('an equal repeated preparation verifies the existing immutable destination without copying again', () => {
  const f = fixture(), first = f.run(), names = readdirSync(f.target);
  const second = f.run();
  assert.equal(second.source, first.source);
  assert.equal(second.existing_destination_verified, true);
  assert.deepEqual(readdirSync(f.target), names);
});

test('a changed kept entry is refused before any destination is created', () => {
  const f = fixture(); writeFileSync(join(f.entries, 'workshop.json'), '{}');
  assert.throws(f.run, /entry changed/); assert.deepEqual(readdirSync(f.target), []);
});

test('a different expected commit or tree is refused', () => {
  const f = fixture(); f.options.policy = { ...f.policy, tree: '0'.repeat(40) };
  assert.throws(f.run, /commit or tree differs/);
});

test('an existing mismatched destination is left untouched', () => {
  const f = fixture(), at = join(f.target, 'workshop-relocated-' + f.policy.commit);
  mkdirSync(at); writeFileSync(join(at, 'relocation.json'), '{"prepared":false}');
  assert.throws(f.run, /different preparation/);
  assert.equal(readFileSync(join(at, 'relocation.json'), 'utf8'), '{"prepared":false}');
});

test('a linked destination parent is refused before writes', () => {
  const f = fixture(), alias = join(f.home, 'linked-places');
  symlinkSync(f.target, alias);
  f.input.computer['change-a-folder'].folder = alias; f.options.targetFolder = alias;
  assert.throws(f.run, /real directory/);
});

test('an engine-state destination is refused instead of creating a bypass path', () => {
  const f = fixture();
  f.input.computer['change-a-folder'].folder = f.state; f.options.targetFolder = f.state;
  assert.throws(f.run, /ordinary source places/);
});

test('an absolute runtime link back into protected state is refused', () => {
  const f = fixture(), secret = join(f.state, 'not-source.txt');
  writeFileSync(secret, 'must not be followed\n');
  symlinkSync(secret, join(f.source, 'node_modules', 'back-into-state'));
  assert.throws(f.run, /protected native state/);
  assert.deepEqual(readdirSync(f.target), []);
});

test('an escaping relative runtime link is refused without silently rebasing it', () => {
  const f = fixture();
  symlinkSync('../source.mjs', join(f.source, 'node_modules', 'escape-test'));
  // One internal source-relative link is legitimate. Replace it with an actual external relative link.
  rmSync(join(f.source, 'node_modules', 'escape-test'));
  symlinkSync('../../../../../../../../outside-runtime/owned.mjs', join(f.source, 'node_modules', 'escape-test'));
  assert.throws(f.run, /relative runtime link/);
});

test('untracked data outside declared runtime roots is refused', () => {
  const f = fixture(); writeFileSync(join(f.source, 'unowned.txt'), 'no\n');
  assert.throws(f.run, /outside the declared runtime roots/);
});

test('changed tracked bytes are refused', () => {
  const f = fixture(); writeFileSync(join(f.source, 'source.mjs'), 'changed\n');
  assert.throws(f.run, /actual tracked source bytes differ/);
});

test('borrowed Git object stores are refused before cloning', () => {
  const f = fixture(); mkdirSync(join(f.source, '.git', 'objects', 'info'), { recursive: true });
  writeFileSync(join(f.source, '.git', 'objects', 'info', 'alternates'), '\n');
  assert.throws(f.run, /without worktree pointers or alternates/);
});

test('native page-owner receipt and its generated runtime files are preserved', () => {
  const f = fixture({ pages: true }), answer = f.run();
  assert.deepEqual(answer.runtime_roots, ['node_modules', 'tools/fixture-page/show/built']);
  assert.equal(readFileSync(join(answer.source, '.git', 'workshop-pages.json'), 'utf8'), '["fixture-page"]\n');
  assert.equal(readFileSync(join(answer.source, 'tools', 'fixture-page', 'show', 'built', 'index.html'), 'utf8'), '<p>kept page</p>\n');
  assert.equal(answer.page_owner_receipt_sha256, digest('["fixture-page"]\n'));
});

test('a malformed page-owner receipt is refused without copying unknown folders', () => {
  const f = fixture(); writeFileSync(join(f.source, '.git', 'workshop-pages.json'), '["../state"]');
  assert.throws(f.run, /page owner receipt is malformed/);
});

test('an existing changed runtime file is refused on repeat', () => {
  const f = fixture(), answer = f.run(), path = join(answer.source, 'node_modules', 'fixture-package', 'runtime.mjs');
  chmodSync(path, 0o600); writeFileSync(path, 'changed\n');
  assert.throws(f.run, /destination differs/);
});

test('concurrent preparation lock is respected and not deleted by the refusing process', () => {
  const f = fixture(), lock = join(f.target, '.workshop-relocation-' + f.policy.commit + '.lock');
  writeFileSync(lock, 'another admitted preparation\n');
  assert.throws(f.run, /EEXIST/);
  assert.equal(readFileSync(lock, 'utf8'), 'another admitted preparation\n');
});

test('a complete verified destination remains recoverable after a stale lock survives publication', () => {
  const f = fixture(), first = f.run(), lock = join(f.target, '.workshop-relocation-' + f.policy.commit + '.lock');
  writeFileSync(lock, 'writer stopped after publication\n');
  const recovered = f.run();
  assert.equal(recovered.source, first.source);
  assert.equal(recovered.existing_destination_verified, true);
  assert.equal(readFileSync(lock, 'utf8'), 'writer stopped after publication\n');
});

test('an incompletely reserved final directory is never overwritten or claimed ready', () => {
  const f = fixture(), final = join(f.target, 'workshop-relocated-' + f.policy.commit);
  mkdirSync(final); writeFileSync(join(final, 'unfinished.txt'), 'another incomplete preparation\n');
  assert.throws(f.run, /ENOENT/);
  assert.deepEqual(readdirSync(final), ['unfinished.txt']);
});
