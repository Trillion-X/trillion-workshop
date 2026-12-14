import assert from 'node:assert/strict';
import { test } from 'node:test';
import { namesAFile } from '../read-data/names-a-file.ts';

test('a request that ends at a folder names no file to declare', () => {
  for (const folder of ['../../', '../', './', '.', '..', '../..', 'sub/..']) assert.equal(namesAFile(folder), false, folder);
});

test('a request of a file is one a source may need to declare', () => {
  for (const file of ['../../test-helpers/run-a-row.mjs', './stable.mjs', '../read-data/units.ts', '../x.json']) assert.equal(namesAFile(file), true, file);
});
