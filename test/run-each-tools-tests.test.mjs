// The suite runner (test-helpers/run-each-tools-tests.mjs) on a made-up Workshop: two tools with their own runner, three with
// node:test files (one pins a package in its own lock, which the suite installs first) and one root test. Every part runs
// once in a whole run and once across the shards of a sharded run, and a failing part is named on the last line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
  for (const name of ['run-each-tools-tests.mjs', 'own-tmpdir.mjs', 'load-budget.mjs', 'load-budget.json']) copyFileSync(join(helpers, name), join(top, 'test-helpers', name));
  // This independent synthetic Workshop must not contend for the parent suite's lock.
  const budgetPath = join(top, 'test-helpers', 'load-budget.json');
  const budget = JSON.parse(readFileSync(budgetPath, 'utf8'));
  budget.one_run_at_a_time.folder_name_in_the_system_temp_folder = join(top.split(/[\\/]/).at(-1), 'suite-turn');
  writeFileSync(budgetPath, JSON.stringify(budget));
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
  // A node:test tool that pins a package of its own (its own package-lock.json): its test imports it, so it runs only when the
  // suite installed the lock first.
  const greet = join(top, 'greet');
  mkdirSync(greet);
  writeFileSync(join(greet, 'package.json'), JSON.stringify({ name: 'greet', version: '1.0.0', type: 'module', main: 'index.js' }));
  writeFileSync(join(greet, 'index.js'), 'export const greeting = "pinned";\n');
  // A dependency ships its own test; it must not be discovered as a Workshop test.
  nodeTest(join(greet, 'test'), 'dependency-test');
  const packed = join(top, execFileSync('npm', ['pack', '--silent', '--pack-destination', top], { cwd: greet, encoding: 'utf8' }).trim());
  const pinned = join(top, 'tools', 'plain-pinned');
  nodeTest(join(pinned, 'test'), 'plain-pinned');
  writeFileSync(join(pinned, 'test', 'plain-pinned.test.mjs'), `import { greeting } from 'greet';\n${readFileSync(join(pinned, 'test', 'plain-pinned.test.mjs'), 'utf8')}`);
  writeFileSync(join(pinned, 'package.json'), JSON.stringify({ name: 'plain-pinned', private: true, type: 'module', devDependencies: { greet: `file:${packed}` } }));
  execFileSync('npm', ['install', '--package-lock-only', '--offline', '--no-audit', '--no-fund', '--silent'], { cwd: pinned });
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

const every = ['own-one', 'own-two', 'plain-one', 'plain-pinned', 'plain-two', 'root'];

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
  assert.match(last, /tools\/plain-one\/test\/plain-one\.test\.mjs/);
  assert.deepEqual(made.parts(), every, 'a failing part stops no other part');
});

test('a shard outside 1..N is refused before anything runs', () => {
  const made = workshop();
  const ran = made.suite('--shard=3/2');
  assert.notEqual(ran.status, 0);
  assert.match(ran.stderr, /--shard takes I\/N/);
});
