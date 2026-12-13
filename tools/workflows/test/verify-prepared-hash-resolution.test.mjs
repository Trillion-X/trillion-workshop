import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyPreparedHashResolution } from './verify-prepared-hash-resolution.mjs';

function packageAt(folder) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: '@noble/hashes', version: '2.4.0', type: 'module',
    exports: { './utils.js': { import: './utils.js', require: './wrong-commonjs.cjs' },
      './blake3.js': { import: './blake3.js', require: './wrong-commonjs.cjs' } } }));
  for (const file of ['utils.js', 'blake3.js', 'wrong-commonjs.cjs'])
    writeFileSync(join(folder, file), "throw new Error('Dependency code must not execute during resolution.');\n");
}

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'reviewed-hash-resolution-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, 'checkout'), dependencies = join(folder, 'prepared', 'node_modules');
  const source = join(root, 'tools', 'content-identity', 'read-data');
  mkdirSync(source, { recursive: true }); mkdirSync(join(root, 'node_modules'), { recursive: true });
  for (const name of ['identity.mjs', 'blake3.mjs']) writeFileSync(join(source, name), 'export {};\n');
  packageAt(join(dependencies, '@noble', 'hashes'));
  symlinkSync(join(dependencies, '@noble'), join(root, 'node_modules', '@noble'), 'dir');
  return { root, dependencies };
}

test('the actual importing module paths resolve through ESM import conditions to the prepared files without executing them', t => {
  const f = fixture(t); const proof = verifyPreparedHashResolution(f.root, f.dependencies);
  assert.equal(proof.all_imports_use_prepared_package, true);
  assert.equal(proof.rows.length, 3);
  assert.equal(new Set(proof.rows.map(row => row.importer)).size, 2);
  assert.ok(proof.rows.every(row => row.exact_prepared_file && !row.resolved_canonical_path.endsWith('.cjs')));
});

test('a nearer package with the same name and version is refused before loading any verifier', t => {
  const f = fixture(t);
  packageAt(join(f.root, 'tools', 'content-identity', 'node_modules', '@noble', 'hashes'));
  assert.throws(() => verifyPreparedHashResolution(f.root, f.dependencies), /reviewed_hash_dependency_resolution_differs/);
});
