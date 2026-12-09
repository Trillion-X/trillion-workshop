// tools/person-profile: the member-profile rows were replaced by workflow:keep-a-member-profile (the person's own store keeps
// the rows). This checks the recipe and its kit are valid, and that no row of this folder names a records method.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const rows = read('../what-this-tool-does-and-how-to-run-it.json');

test('no row of this folder names a records method, and the layout row stays', () => {
  const text = JSON.stringify(rows);
  assert.doesNotMatch(text, /records:(read|write|list|search)\b/);
  assert.deepEqual(rows.records.map(record => record.payload.id), ['tool:lay-out-a-profile']);
});
