import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { namedFileFingerprints, pathResolver, segmentKeys } from '../do-work/recipe.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'preview-source-bytes-'));
  const changed = join(root, 'changed.bin'), unchanged = join(root, 'unchanged.bin');
  writeFileSync(changed, Buffer.from('red!')); writeFileSync(unchanged, Buffer.from('same'));
  const stamp = new Date('2026-12-12T19:00:00Z');
  utimesSync(changed, stamp, stamp);
  const edit = { encode: { width: 64, height: 64, fps: 1 }, spine: { segments: [
    { id: 'changed', source_path: 'changed.bin' }, { id: 'unchanged', source_path: 'unchanged.bin' },
  ] } };
  return { root, changed, unchanged, stamp, edit, resolver: pathResolver(join(root, 'edit.json'), root), close: () => rmSync(root, { recursive: true, force: true }) };
}

test('same-size and same-mtime replacement bytes invalidate only the segment that reads them', () => {
  const f = fixture();
  try {
    const before = segmentKeys(f.edit, f.resolver), stat = statSync(f.changed);
    const soundBefore = namedFileFingerprints({ narration: [{ artifact: 'changed.bin' }] }, f.resolver);
    writeFileSync(f.changed, Buffer.from('blue')); utimesSync(f.changed, f.stamp, f.stamp);
    assert.equal(statSync(f.changed).size, stat.size); assert.equal(statSync(f.changed).mtimeMs, stat.mtimeMs);
    const after = segmentKeys(f.edit, f.resolver);
    assert.notEqual(after[0].key, before[0].key); assert.equal(after[1].key, before[1].key);
    assert.notDeepEqual(namedFileFingerprints({ narration: [{ artifact: 'changed.bin' }] }, f.resolver), soundBefore);
    assert.deepEqual(segmentKeys(f.edit, f.resolver), after, 'An unchanged later calculation preserves the byte-keyed answer.');
  } finally { f.close(); }
});

test('one calculation hashes a shared local source once, and a later calculation rereads it', () => {
  const f = fixture(); const original = fs.readSync;
  let readBytes = 0;
  try {
    const bytes = Buffer.alloc(128 * 1024, 7); writeFileSync(f.changed, bytes);
    const many = { ...f.edit, spine: { segments: Array.from({ length: 100 }, (_, id) => ({ id: String(id), source_path: 'changed.bin' })) } };
    fs.readSync = (...args) => { const read = original(...args); readBytes += read; return read; };
    syncBuiltinESMExports();
    const first = segmentKeys(many, f.resolver);
    assert.equal(readBytes, bytes.length, '100 segments sharing a file read exactly that file byte count once.');
    assert.deepEqual(segmentKeys(many, f.resolver), first);
    assert.equal(readBytes, bytes.length * 2, 'The content observation is not retained across calculations by metadata.');
  } finally { fs.readSync = original; syncBuiltinESMExports(); f.close(); }
});

test('Files identities remain the key without reading remote media bytes', () => {
  const f = fixture(); const original = fs.readSync;
  let readBytes = 0;
  try {
    const files = new Map([['changed.bin', { identity: '1f:' + 'a'.repeat(64), url: 'https://fixture.invalid/changed' }],
      ['unchanged.bin', { identity: '1f:' + 'b'.repeat(64), url: 'https://fixture.invalid/unchanged' }]]);
    const resolve = pathResolver(join(f.root, 'edit.json'), f.root, files);
    fs.readSync = (...args) => { const read = original(...args); readBytes += read; return read; };
    syncBuiltinESMExports();
    const before = segmentKeys(f.edit, resolve);
    files.set('changed.bin', { identity: '1f:' + 'c'.repeat(64), url: 'https://fixture.invalid/changed' });
    const after = segmentKeys(f.edit, resolve);
    assert.notEqual(after[0].key, before[0].key); assert.equal(after[1].key, before[1].key);
    assert.equal(readBytes, 0, 'Known Files identities never trigger local or remote media hashing.');
  } finally { fs.readSync = original; syncBuiltinESMExports(); f.close(); }
});
