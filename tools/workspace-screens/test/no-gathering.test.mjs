import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const workshop = fileURLToPath(new URL('../../../', import.meta.url));
const { gathering } = JSON.parse(readFileSync(new URL('./no-gathering.json', import.meta.url), 'utf8'));
const read = name => {
  try {
    return readFileSync(join(workshop, 'tools/workspace-screens/web', name), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
};

test('C1: a page build does not gather screen offers or other tools’ screen modules', () => {
  const violations = gathering
    .filter(({ file, text }) => new RegExp(text).test(read(file)))
    .map(({ file }) => file);
  assert.deepEqual(violations, [], 'Remove the build paths that combine screens across tool folders');
});
