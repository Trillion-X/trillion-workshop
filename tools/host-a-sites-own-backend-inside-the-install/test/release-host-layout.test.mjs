import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';

const pathInHost = path => new URL(`../${path}`, import.meta.url);
const part = JSON.parse(readFileSync(pathInHost('part.json'), 'utf8'));

test('a release can run its host from the declared program and dependency lock', () => {
  assert.equal(part.release_contract.mount, 'host');
  assert.equal(part.release_contract.program, 'do-work/serve-a-site-worker.mjs');
  assert.equal(part.entry, part.release_contract.program);
  for (const file of [part.entry, part.release_contract.dependencies, 'read-data/workers-stand-ins.mjs', 'package.json']) {
    assert.ok(statSync(pathInHost(file)).isFile(), file);
  }
});
