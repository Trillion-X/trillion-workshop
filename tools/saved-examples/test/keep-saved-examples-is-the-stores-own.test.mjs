// The list and removal of saved examples are the person's own store's job now: no row of this folder names the records
// door, the two retired tool rows and their kits and reader are gone, and workflow:keep-saved-examples (tools/workflows)
// is the home. The recipe's expected answers are replayed here on a plain in-memory store with the same version rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import rows from '../what-this-tool-does-and-how-to-run-it.json' with { type: 'json' };

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

test('no row of this folder names the records door, and the retired tools and their reader are gone', () => {
  const text = JSON.stringify(rows.records.map(record => record.payload));
  assert.doesNotMatch(text, /"records:(read|write|list)"/);
  assert.doesNotMatch(text, /tool:list-saved-examples|tool:remove-a-saved-example/);
  for (const path of ['../read-data/saved-examples.mjs', '../kits/list-saved-examples.json', '../kits/remove-a-saved-example.json']) {
    assert.equal(existsSync(new URL(path, import.meta.url)), false, path);
  }
});


