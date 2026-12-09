// test-helpers/run-each-tools-tests.mjs
//
// The Workshop's whole suite (package.json "test"). Each tool's tests run with the runner that tool declares:
//   - a tool whose own package.json has a "test" script runs that script in its own folder (`npm test`). When the tool
//     pins dev packages of its own (a package-lock.json beside its package.json), they are installed there first with
//     `npm ci`, unless the install already matches the lock;
//   - every other tool's tests are node:test files, and run with test/ in one `node --test`, preloaded with
//     own-tmpdir.mjs as before.
// Which tools are which is read from each tool's package.json each run; this file names no tool.
// The run exits 1 when any part fails, and its last lines name each part that failed.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const run = (command, args, cwd) => spawnSync(command, args, { cwd, stdio: 'inherit' }).status === 0;

const tools = readdirSync(join(root, 'tools'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(root, 'tools', entry.name));
const declaresItsRunner = folder => typeof (existsSync(join(folder, 'package.json')) && json(join(folder, 'package.json')).scripts?.test) === 'string';
const ownRunner = tools.filter(declaresItsRunner);
const nodeTest = tools.filter(folder => !ownRunner.includes(folder));

// A tool's pinned dev packages are installed when npm's record of the install (node_modules/.package-lock.json) lists
// other packages than the lock does.
const installed = folder => {
  const record = join(folder, 'node_modules', '.package-lock.json');
  const pinned = ({ packages }) => Object.fromEntries(Object.entries(packages).filter(([key]) => key !== ''));
  return existsSync(record) && isDeepStrictEqual(pinned(json(record)), pinned(json(join(folder, 'package-lock.json'))));
};

const failed = [];
const globs = folder => ['*.test.mjs', '*.test.ts'].map(name => `${relative(root, folder)}/**/${name}`);
if (!run(process.execPath, ['--import', './test-helpers/own-tmpdir.mjs', '--test', '--test-force-exit', 'test/**/*.test.mjs', 'test/**/*.test.ts', ...nodeTest.flatMap(globs)], root)) failed.push('node --test over test/ and the node:test tools');
for (const folder of ownRunner) {
  const name = relative(root, folder);
  const pinsItsOwn = existsSync(join(folder, 'package-lock.json'));
  if (pinsItsOwn && !installed(folder) && !run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], folder)) { failed.push(`${name}: npm ci`); continue; }
  if (!run('npm', ['test'], folder)) failed.push(`${name}: npm test`);
}

if (failed.length) {
  console.error(`\nFailed: ${failed.join('; ')}`);
  process.exit(1);
}
