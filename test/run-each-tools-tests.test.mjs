// The suite runner (test-helpers/run-each-tools-tests.mjs) on a made-up Workshop: two tools with their own runner, two with
// node:test files and one root test. Every part runs once in a whole run and once across the shards of a sharded run, and a
// failing part is named on the last line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempFolder } from '../test-helpers/temp-folder.mjs';

const helpers = fileURLToPath(new URL('../test-helpers/', import.meta.url));

// A Workshop whose every part appends its name to `ran.txt` when it runs; `failing` names the parts that then fail.
function workshop(failing = []) {
  const top = tempFolder(join(tmpdir(), 'run-each-tools-tests-'));
  const ran = join(top, 'ran.txt');
  mkdirSync(join(top, 'test-helpers'));
  for (const name of ['run-each-tools-tests.mjs', 'own-tmpdir.mjs']) copyFileSync(join(helpers, name), join(top, 'test-helpers', name));
  const nodeTest = (folder, name) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${name}.test.mjs`), `import test from 'node:test';
import { appendFileSync } from 'node:fs';
test(${JSON.stringify(name)}, () => {
  appendFileSync(${JSON.stringify(ran)}, ${JSON.stringify(`${name}\n`)});
  if (${failing.includes(name)}) throw new Error('made to fail');
});
`);
  };
  nodeTest(join(top, 'test'), 'root');
  for (const name of ['plain-one', 'plain-two']) nodeTest(join(top, 'tools', name, 'test'), name);
  for (const name of ['own-one', 'own-two']) {
    const folder = join(top, 'tools', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'say.mjs'), `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(ran)}, ${JSON.stringify(`${name}\n`)});
process.exit(${failing.includes(name) ? 1 : 0});
`);
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, private: true, scripts: { test: 'node say.mjs' } }));
  }
  // The suite runs as from a shell: without this test process's NODE_TEST_CONTEXT, which would make its node --test a child
  // of this one that runs no file.
  const { NODE_TEST_CONTEXT: _child, ...env } = process.env;
  const suite = (...args) => spawnSync(process.execPath, [join(top, 'test-helpers', 'run-each-tools-tests.mjs'), ...args], { cwd: top, env, encoding: 'utf8' });
  const parts = () => readFileSync(ran, 'utf8').trim().split('\n').sort();
  return { suite, parts };
}

const every = ['own-one', 'own-two', 'plain-one', 'plain-two', 'root'];

test('a whole run runs every part once and passes', () => {
  const made = workshop();
  const ran = made.suite();
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(made.parts(), every);
});

test('the shards of a sharded run together run every part exactly once', () => {
  const made = workshop();
  for (const shard of ['--shard=1/2', '--shard=2/2']) assert.equal(made.suite(shard).status, 0);
  assert.deepEqual(made.parts(), every);
});

test('a failing part fails the run and is named on its last line', () => {
  const made = workshop(['own-two', 'plain-one']);
  const ran = made.suite();
  assert.equal(ran.status, 1);
  const last = ran.stderr.trim().split('\n').at(-1);
  assert.match(last, /^Failed: /);
  assert.match(last, /tools\/own-two: npm test/);
  assert.match(last, /node --test over test\/ and the node:test tools/);
  assert.deepEqual(made.parts(), every, 'a failing part stops no other part');
});

test('a shard outside 1..N is refused before anything runs', () => {
  const made = workshop();
  const ran = made.suite('--shard=3/2');
  assert.notEqual(ran.status, 0);
  assert.match(ran.stderr, /--shard takes I\/N/);
});
