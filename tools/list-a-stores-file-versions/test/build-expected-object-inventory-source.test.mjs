import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildScopedSource, ORIGINAL_TOOL, PROJECTED_TOOL } from '../build-expected-object-inventory-source.mjs';

const cardPath = 'tools/list-a-stores-file-versions/what-this-tool-does-and-how-to-run-it.json';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (root, args) => execFileSync('git', ['-C', root, '-c', 'core.hooksPath=/dev/null', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
function put(root, at, text) { mkdirSync(path.dirname(path.join(root, at)), { recursive: true }); writeFileSync(path.join(root, at), text); }
function fixture(t, alter = value => value) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'inventory-source-fixture-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const checkout = path.join(base, 'checkout');
  mkdirSync(checkout);
  const key = ['-key-id', '-secret', '-endpoint', '-bucket', '-region'].map((held_suffix, index) => ({
    secret_name_from_input: 'store', held_suffix, fd: index + 3,
  }));
  const payload = alter({
    id: ORIGINAL_TOOL, read_only: true,
    invoke: { kind: 'container', may_reach: [], key, max_run_ms: 300000,
      run: ['node', '/opt/list-a-stores-file-versions/do-work/list-file-versions.ts'],
      files: { package_files: [
        { package: 'list-a-stores-file-versions', paths: ['do-work'], at: '/opt/list-a-stores-file-versions' },
        { package: 'read-objects-in-an-s3-store', paths: ['do-work/read-objects.mjs'], at: '/opt/read-objects-in-an-s3-store' },
        { packages: ['node_modules/@noble/hashes'], paths: ['package.json', 'blake3.js'], at: '/opt/node_modules/@noble/hashes' },
      ] } },
    input_schema: { type: 'object', properties: { store: { type: 'string' }, prefix: { type: 'string' },
      verify: { type: 'object', additionalProperties: false, properties: { expected: { type: 'array' } } } } },
    output_schema: { oneOf: [{ type: 'object', additionalProperties: false, properties: { mode: { const: 'expected_objects' }, checked_objects: { type: 'integer' } } }] },
    result_selector: '$',
  });
  const record = { id: 'original-record', address: 'original-record', path: ['current-item', 'published-record'], payload };
  put(checkout, cardPath, JSON.stringify({ kind: 'records', record_set: 'inventory', records: [record, { payload: { id: 'tool:unrelated' } }] }) + '\n');
  const pins = { programs: {
    node: { fetch: { any: { url: 'https://example.invalid/node.tgz', blake3: 'a'.repeat(64), executable: 'bin/node' } } },
    '/usr/local/bin/node': { same_as: 'node' },
    unused: { fetch: { any: { url: 'https://example.invalid/unused.tgz', blake3: 'b'.repeat(64), executable: 'bin/unused' } } },
  }, packages: {
    'node_modules/@noble/hashes': { archive: 'tgz', version: '2.4.0', fetch: { any: { url: 'https://example.invalid/hashes.tgz', blake3: 'c'.repeat(64) } } },
    'node_modules/unused': { archive: 'tgz', version: '1.0.0', fetch: { any: { url: 'https://example.invalid/unused.tgz', blake3: 'd'.repeat(64) } } },
  } };
  put(checkout, 'pinned-files.json', JSON.stringify(pins) + '\n');
  put(checkout, 'tools/list-a-stores-file-versions/do-work/list-file-versions.ts', 'export const bytes = "exact runtime bytes";\n');
  put(checkout, 'tools/list-a-stores-file-versions/do-work/internal/verify.ts', 'export const verification = "indexes and counts only";\n');
  put(checkout, 'tools/list-a-stores-file-versions/unselected.txt', 'not part of the declared runtime\n');
  put(checkout, 'tools/read-objects-in-an-s3-store/do-work/read-objects.mjs', 'export const signing = "fixture";\n');
  put(checkout, 'tools/read-objects-in-an-s3-store/what-this-tool-does-and-how-to-run-it.json', '{"records":[{"payload":{"id":"tool:unrelated-store-reader"}}]}');
  git(checkout, ['init', '-q']); git(checkout, ['add', '.']);
  git(checkout, ['-c', 'user.name=Synthetic Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'runtime fixture']);
  const runtimeCommit = git(checkout, ['rev-parse', 'HEAD']);
  return { base, checkout, out: path.join(base, 'source'), runtimeCommit, packagingCommit: runtimeCommit, payload, pins };
}

test('projection preserves all five held-value declarations, host fence and redacted output contract, with exact declared bytes', t => {
  const f = fixture(t);
  const result = buildScopedSource(f);
  assert.equal(result.registered, false);
  assert.equal(result.tool, PROJECTED_TOOL);
  const projected = JSON.parse(readFileSync(path.join(f.out, cardPath)));
  assert.equal(projected.records.length, 1);
  const row = projected.records[0].payload;
  assert.equal(row.id, PROJECTED_TOOL);
  assert.deepEqual({ ...row, id: ORIGINAL_TOOL }, f.payload);
  assert.deepEqual(row.invoke.key, f.payload.invoke.key);
  assert.deepEqual(row.invoke.may_reach, []);
  assert.deepEqual(row.output_schema, f.payload.output_schema);
  assert.equal(existsSync(path.join(f.out, 'tools/list-a-stores-file-versions/unselected.txt')), false);
  assert.equal(existsSync(path.join(f.out, 'tools/read-objects-in-an-s3-store/what-this-tool-does-and-how-to-run-it.json')), false);
  assert.equal(existsSync(path.join(f.out, 'node_modules')), false);
  const bytes = readFileSync(result.manifest);
  assert.equal(hash(bytes), result.manifest_sha256);
  const manifest = JSON.parse(bytes);
  assert.equal(manifest.copied_files.length, 3);
  assert.deepEqual(manifest.callable_tools, [PROJECTED_TOOL]);
  assert.equal(manifest.grants_changed, false);
  assert.deepEqual(manifest.preserved_held_declarations, f.payload.invoke.key);
  assert.equal(manifest.source_approval.performed, false);
  assert.equal(manifest.source_approval.required_for_new_source, true);
  assert.deepEqual(manifest.engine_pinned_packages, [f.payload.invoke.files.package_files[2]]);
  const projectedPins = JSON.parse(readFileSync(path.join(f.out, 'pinned-files.json')));
  assert.deepEqual(projectedPins, { programs: { node: f.pins.programs.node }, packages: {
    'node_modules/@noble/hashes': f.pins.packages['node_modules/@noble/hashes'],
  } });
  assert.equal(hash(readFileSync(path.join(f.out, 'pinned-files.json'))), manifest.projected_pins.sha256);
  assert.equal(hash(readFileSync(path.join(f.checkout, 'pinned-files.json'))), manifest.source_pins_sha256);
  const expectedEffective = structuredClone(f.payload);
  expectedEffective.invoke.programs = { node: f.pins.programs.node };
  expectedEffective.invoke.packages = { 'node_modules/@noble/hashes': f.pins.packages['node_modules/@noble/hashes'] };
  assert.equal(hash(JSON.stringify(expectedEffective)), manifest.effective_payload_sha256);
  for (const file of manifest.copied_files) {
    const copied = readFileSync(path.join(f.out, file.path));
    assert.equal(copied.length, file.bytes);
    assert.equal(hash(copied), file.sha256);
    assert.deepEqual(copied, readFileSync(path.join(f.checkout, file.path)));
  }
});

test('runtime and packaging commits are separate evidence, and packaging changes do not alter runtime bytes', t => {
  const f = fixture(t);
  put(f.checkout, 'packaging-only.txt', 'checked builder metadata\n');
  git(f.checkout, ['add', '.']);
  git(f.checkout, ['-c', 'user.name=Synthetic Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'packaging fixture']);
  f.packagingCommit = git(f.checkout, ['rev-parse', 'HEAD']);
  const manifest = JSON.parse(readFileSync(buildScopedSource(f).manifest));
  assert.equal(manifest.runtime_commit, f.runtimeCommit);
  assert.equal(manifest.packaging_commit, f.packagingCommit);
  assert.notEqual(f.runtimeCommit, f.packagingCommit);
  assert.equal(existsSync(path.join(f.out, 'packaging-only.txt')), false);
});

test('changed runtime bytes, an unverified checkout head, and an existing output are refused without replacement', t => {
  const f = fixture(t);
  put(f.checkout, 'tools/list-a-stores-file-versions/do-work/list-file-versions.ts', 'changed\n');
  assert.throws(() => buildScopedSource(f), /differ from the independently checked runtime commit/);
  assert.equal(existsSync(f.out), false);
  assert.throws(() => buildScopedSource({ ...f, packagingCommit: '0'.repeat(40) }), /not the declared packaging commit/);
  mkdirSync(f.out); put(f.out, 'keep.txt', 'leave this alone');
  assert.throws(() => buildScopedSource(f), /already exists/);
  assert.equal(readFileSync(path.join(f.out, 'keep.txt'), 'utf8'), 'leave this alone');
});

test('source links and undeclared files are refused before an artifact is published', t => {
  const f = fixture(t);
  put(f.checkout, 'tools/list-a-stores-file-versions/do-work/untracked.mjs', 'not in the pinned runtime commit');
  assert.throws(() => buildScopedSource(f), /not an ordinary file in the runtime commit/);
  rmSync(path.join(f.checkout, 'tools/list-a-stores-file-versions/do-work/untracked.mjs'));
  put(f.base, 'outside.txt', 'outside bytes');
  symlinkSync(path.join(f.base, 'outside.txt'), path.join(f.checkout, 'tools/list-a-stores-file-versions/do-work/linked.mjs'));
  assert.throws(() => buildScopedSource(f), /passes through a link/);
  assert.equal(existsSync(f.out), false);
  assert.equal(readdirSync(f.base).some(name => name.startsWith('.inventory-source-')), false);
});

test('a missing tracked file or subdirectory within a selection is refused', t => {
  for (const removed of ['tools/list-a-stores-file-versions/do-work/list-file-versions.ts', 'tools/list-a-stores-file-versions/do-work/internal']) {
    const f = fixture(t);
    rmSync(path.join(f.checkout, removed), { recursive: true });
    assert.throws(() => buildScopedSource(f), /tracked member.*missing/);
    assert.equal(existsSync(f.out), false);
  }
});

test('a shared program alias retains its exact target without unrelated pins', t => {
  const f = fixture(t, row => { row.invoke.run[0] = '/usr/local/bin/node'; return row; });
  const result = buildScopedSource(f);
  const pins = JSON.parse(readFileSync(path.join(f.out, 'pinned-files.json')));
  assert.deepEqual(Object.keys(pins.programs).sort(), ['/usr/local/bin/node', 'node'].sort());
  assert.deepEqual(pins.programs['/usr/local/bin/node'], f.pins.programs['/usr/local/bin/node']);
  assert.deepEqual(pins.programs.node, f.pins.programs.node);
  const expectedEffective = structuredClone(f.payload);
  expectedEffective.invoke.programs = { '/usr/local/bin/node': f.pins.programs.node };
  expectedEffective.invoke.packages = { 'node_modules/@noble/hashes': f.pins.packages['node_modules/@noble/hashes'] };
  assert.equal(JSON.parse(readFileSync(result.manifest)).effective_payload_sha256, hash(JSON.stringify(expectedEffective)));
});

test('changed shared pins and a missing package declaration are refused', t => {
  const f = fixture(t);
  const changed = structuredClone(f.pins);
  changed.packages['node_modules/@noble/hashes'].fetch.any.url = 'https://example.invalid/changed.tgz';
  put(f.checkout, 'pinned-files.json', JSON.stringify(changed));
  assert.throws(() => buildScopedSource(f), /differ from the independently checked runtime commit/);
  const missing = fixture(t, row => { row.invoke.files.package_files[2].packages = ['node_modules/missing']; return row; });
  assert.throws(() => buildScopedSource(missing), /no shared pinned declaration/);
  assert.equal(existsSync(f.out), false);
  assert.equal(existsSync(missing.out), false);
});

test('added capabilities, altered held names and widened host access are refused, even when committed', t => {
  const changes = [
    row => { row.invoke.capabilities = ['use-this-computer-as-you']; return row; },
    row => { row.invoke.key[0].held_suffix = '-different-key'; return row; },
    row => { row.invoke.key.push({ secret_name: 'another-name', fd: 8 }); return row; },
    row => { row.invoke.may_reach = ['*']; return row; },
    row => { row.read_only = false; return row; },
  ];
  for (const change of changes) {
    const f = fixture(t, change);
    assert.throws(() => buildScopedSource(f), /exact five held-value declarations and host fence/);
    assert.equal(existsSync(f.out), false);
  }
});

test('a declared runtime path that exposes another tool card is refused', t => {
  const f = fixture(t, row => {
    row.invoke.files.package_files[1].paths = ['do-work', 'what-this-tool-does-and-how-to-run-it.json'];
    return row;
  });
  assert.throws(() => buildScopedSource(f), /expose another tool card/);
  assert.equal(existsSync(f.out), false);
});
