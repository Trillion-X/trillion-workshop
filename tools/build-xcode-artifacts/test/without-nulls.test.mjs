import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const fastfile = fileURLToPath(new URL('../fastlane/fastlane/Fastfile', import.meta.url));
const prelude = `
require 'json'
def default_platform(*args); end
def platform(*args); yield; end
def lane(*args, &block); end
load ARGV.shift
`;

test('a parsed-json dump loses its null fields before it becomes a spec, and keeps every other value', () => {
  const dump = {
    name: 'App',
    targets: { App: { type: 'application', entitlements: null, settings: { base: { A: '1', B: null } }, sources: [{ path: 'App', group: null }, 'Other'] } },
    flags: [false, 0, ''],
  };
  const done = spawnSync('ruby', ['-e', `${prelude}puts JSON.generate(without_nulls(JSON.parse(STDIN.read)))`, fastfile],
    { input: JSON.stringify(dump), encoding: 'utf8', timeout: 30_000 });
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(JSON.parse(done.stdout), {
    name: 'App',
    targets: { App: { type: 'application', settings: { base: { A: '1' } }, sources: [{ path: 'App' }, 'Other'] } },
    flags: [false, 0, ''],
  });
});
