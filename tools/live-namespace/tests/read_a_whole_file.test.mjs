// read-a-whole-file.mjs writes a whole file from raw spans that lie inside it (read_file_span refuses one past the end), several at
// once, each at its own offset; a span answered for another length refuses the read. A fake range reader stands in for the door.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readWholeFile } from '../do-work/read-a-whole-file.mjs';

const ID = '1f:' + 'a'.repeat(64);

function fakeReader(bytes, { lie = false } = {}) {
  const asked = [];
  const read = async (identity, offset, length, _limit, onPart) => {
    assert.equal(identity, ID);
    assert.ok(offset >= 0 && length >= 1 && offset + length <= bytes.length, `span ${offset}+${length} lies inside the file`);
    asked.push([offset, length]);
    const span = bytes.subarray(offset, offset + length);
    onPart(bytes.length, span.subarray(0, 3));
    onPart(bytes.length, span.subarray(3));
    return { total: lie && offset > 0 ? bytes.length + 1 : bytes.length, bytes: null };
  };
  read.call = async (name, args) => {
    assert.deepEqual([name, args], ['show_file', { name_or_identity: ID }]);
    return { byte_length: bytes.length };
  };
  return { read, asked };
}

test('a file is written whole from spans inside it, several at once', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'whole-file-'));
  try {
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
    const { read, asked } = fakeReader(bytes);
    const out = join(folder, 'f.bin');
    const answer = await readWholeFile(read, ID, out, { atOnce: 3, spanBytes: 128 });
    assert.deepEqual(readFileSync(out), bytes);
    assert.equal(answer.bytes, 1000);
    assert.equal(answer.spans, 8);
    assert.deepEqual(asked.map(([offset]) => offset).sort((a, b) => a - b), [0, 128, 256, 384, 512, 640, 768, 896]);
    assert.equal(asked.find(([offset]) => offset === 896)[1], 104);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a span answered for another length refuses the read', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'whole-file-'));
  try {
    const { read } = fakeReader(Buffer.alloc(300, 1), { lie: true });
    await assert.rejects(readWholeFile(read, ID, join(folder, 'f.bin'), { atOnce: 2, spanBytes: 100 }), /another length/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('an identity that is not one is refused before anything is read', async () => {
  const { read, asked } = fakeReader(Buffer.alloc(10));
  await assert.rejects(readWholeFile(read, 'C8574.MP4', '/nowhere'), /identity must be/);
  assert.equal(asked.length, 0);
});
