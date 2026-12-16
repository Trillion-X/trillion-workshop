// A file's fields come from one declaration shared by Files and Media (web/src/workspace/file-fields.mjs). Known bad
// (Dec 16 2026, 1:37 AM CST): each screen kept its own hand-written list of the same fields.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { FILE_FIELDS, fileFields } from '../web/src/workspace/file-fields.mjs';

const read = row => row.name;

test('a screen gets the declared look with its own reader, in its order', () => {
  const [name, stored] = fileFields(['name', { id: 'stored', hidden: true }], { name: { read } });
  assert.deepEqual({ ...name, read: undefined }, { id: 'name', ...FILE_FIELDS.name, read: undefined });
  assert.equal(name.read, read);
  assert.equal(stored.label, FILE_FIELDS.stored.label);
  assert.equal(stored.hiddenByDefault, true);
});

test('an undeclared field and a reader that changes the look are refused', () => {
  assert.throws(() => fileFields(['nope']), /No file field "nope"/);
  assert.throws(() => fileFields(['name'], { name: { label: 'Other' } }), /may not change its label/);
});

test('every declared field has a label and an icon', () => {
  for (const [id, field] of Object.entries(FILE_FIELDS)) {
    assert.ok(field.label && field.icon, id);
  }
});

// A search moment's fields (a stretch of a recording: its frame, what is said there) are Media's own, not a file's.
test('Files and Media keep no file field list of their own', () => {
  for (const path of ['../web/src/workspace/files-screen.tsx', '../../show-the-media-library-and-search-what-was/web/src/workspace/media-screen.tsx']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\{ id: '(name|preview|stored|folder|kind|size|origin|used|words|recency)', label:/, path);
    assert.match(source, /fileFields\(/, path);
  }
});
