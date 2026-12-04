// Exercise the real direct sender entry before it can open any held-value pipe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sender = fileURLToPath(new URL('../do-work/send-files-from-this-computer.mjs', import.meta.url));
const run = args => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10000 });

test('the direct Files sender loads as a JavaScript program', () => {
  const result = run(['--check', sender]);
  assert.equal(result.status, 0, result.stderr);
});

test('the retired reader argument is refused before any held value is read', () => {
  const result = run([sender, '--reader', '/not-a-vault-reader']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--reader is not taken: this computer names its vault reader/);
  assert.doesNotMatch(result.stderr, /SyntaxError|ENOENT.*not-a-vault-reader/);
});

test('a missing program is reported before opening the configured vault reader', () => {
  const result = run([sender]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Give --program/);
  assert.doesNotMatch(result.stderr, /SyntaxError/);
});
