import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dependencySettings, prepareNodeDependencies } from '../do-work/prepare-dependencies.mjs';

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'cut-dependencies-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const source = join(folder, 'held'), target = join(folder, 'isolated');
  const packages = { 'node_modules/@fixture/hash': { version: '1.2.3' } };
  for (const root of [source, target]) {
    mkdirSync(root);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture-workshop', dependencies: { '@fixture/hash': '1.2.3' } }));
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
  }
  const dependency = join(source, 'node_modules/@fixture/hash');
  mkdirSync(dependency, { recursive: true });
  const pkg = { name: '@fixture/hash', version: '1.2.3', exports: { './digest.js': './digest.js' } };
  writeFileSync(join(dependency, 'package.json'), JSON.stringify(pkg));
  // Resolution must not execute dependency code.
  writeFileSync(join(dependency, 'digest.js'), 'throw new Error("package code must not run during preparation");\n');
  const runtime = { workshop: target, node_dependencies: { source_workshop: source, specifiers: ['@fixture/hash/digest.js'] } };
  return { folder, source, target, dependency, pkg, runtime };
}

test('held dependencies are linked only after matching files and resolution, with exact readback', t => {
  const f = fixture(t);
  const before = readFileSync(join(f.source, 'package-lock.json'));
  const first = prepareNodeDependencies(f.runtime, { linkIfMissing: true });
  assert.equal(first.linked, true);
  assert.equal(first.modules[0].version, '1.2.3');
  assert.equal(first.modules[0].path, realpathSync(join(f.dependency, 'digest.js')));
  assert.equal(readlinkSync(join(f.target, 'node_modules')), realpathSync(join(f.source, 'node_modules')));
  assert.equal(prepareNodeDependencies(f.runtime).linked, false);
  assert.deepEqual(readFileSync(join(f.source, 'package-lock.json')), before);
});

test('a changed package file refuses without creating the target dependency link', t => {
  for (const file of ['package.json', 'package-lock.json']) {
    const f = fixture(t);
    writeFileSync(join(f.target, file), '{}');
    assert.throws(() => prepareNodeDependencies(f.runtime, { linkIfMissing: true }), new RegExp(`different ${file.replace('.', '\\.')}`));
    assert.throws(() => lstatSync(join(f.target, 'node_modules')), { code: 'ENOENT' });
  }
});

test('missing packages and wrong installed versions refuse before any target link', t => {
  const f = fixture(t);
  writeFileSync(join(f.dependency, 'package.json'), JSON.stringify({ ...f.pkg, version: '9.0.0' }));
  assert.throws(() => prepareNodeDependencies(f.runtime, { linkIfMissing: true }), /locked name and version/);
  rmSync(f.dependency, { recursive: true });
  assert.throws(() => prepareNodeDependencies(f.runtime, { linkIfMissing: true }), { code: 'ENOENT' });
  assert.throws(() => lstatSync(join(f.target, 'node_modules')), { code: 'ENOENT' });
});

test('an ancestor package never substitutes for a missing held package', t => {
  const f = fixture(t);
  const ancestor = join(f.folder, 'node_modules/@fixture/hash');
  mkdirSync(ancestor, { recursive: true });
  writeFileSync(join(ancestor, 'package.json'), JSON.stringify(f.pkg));
  writeFileSync(join(ancestor, 'digest.js'), 'module.exports = 1;');
  rmSync(f.dependency, { recursive: true });
  assert.throws(() => prepareNodeDependencies(f.runtime, { linkIfMissing: true }), { code: 'ENOENT' });
  assert.throws(() => lstatSync(join(f.target, 'node_modules')), { code: 'ENOENT' });
});

test('foreign target contents and packages leaving the held tree are preserved and refused', t => {
  const f = fixture(t);
  const targetModules = join(f.target, 'node_modules');
  mkdirSync(targetModules);
  writeFileSync(join(targetModules, 'user-file'), 'keep this');
  assert.throws(() => prepareNodeDependencies(f.runtime, { linkIfMissing: true }), /not the exact held dependency-tree symlink/);
  assert.equal(readFileSync(join(targetModules, 'user-file'), 'utf8'), 'keep this');
  rmSync(f.dependency, { recursive: true });
  symlinkSync(f.folder, f.dependency, 'dir');
  assert.throws(() => prepareNodeDependencies(f.runtime, { linkIfMissing: true }), /leaves the held dependency tree/);
});

test('a held installation path and dependency link retain their physical target', t => {
  const f = fixture(t);
  const alias = join(f.folder, 'installed-place');
  symlinkSync(f.source, alias, 'dir');
  f.runtime.node_dependencies.source_workshop = alias;
  const first = prepareNodeDependencies(f.runtime, { linkIfMissing: true });
  assert.equal(first.source_workshop, alias);
  assert.equal(first.resolved_source_workshop, realpathSync(f.source));
  assert.equal(first.symlink, realpathSync(join(f.source, 'node_modules')));
});

test('verification cannot install or create a missing link and caller commands cannot enter settings', t => {
  const f = fixture(t);
  assert.throws(() => prepareNodeDependencies(f.runtime), /run prepare-runtime/);
  assert.throws(() => dependencySettings({ node_dependencies: { ...f.runtime.node_dependencies, command: 'npm install' } }), /accepts only/);
  for (const specifier of ['/tmp/code.mjs', '../code.mjs', 'node:fs', '@fixture/hash/../code']) {
    assert.throws(() => dependencySettings({ node_dependencies: { ...f.runtime.node_dependencies, specifiers: [specifier] } }), /without paths or traversal/);
  }
});
