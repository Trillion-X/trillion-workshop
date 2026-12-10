// test-helpers/run-each-tools-tests.mjs
//
// The Workshop's whole suite (package.json "test"). Each tool's tests run with the runner that tool declares:
//   - a tool whose own package.json has a "test" script runs that script in its own folder (`npm test`);
//   - every other tool's tests are node:test files, and run with test/ in one `node --test`, preloaded with
//     own-tmpdir.mjs as before.
// Which tools are which is read from each tool's package.json each run; this file names no tool.
// Before any test runs, every tool that pins packages of its own (a package-lock.json beside its package.json, whichever
// runner it declares) has them installed with `npm ci`, unless the install already matches the lock: a node:test tool's
// files import them too (Dec 10 2026: seven node:test tools with their own lock had never been installed, and calendar's
// tests failed through run-sql-in-my-database's embedded PostgreSQL).
//
// Every part runs at once: the one `node --test` and the tools with their own runner (at most a quarter of this computer's
// processors of them together), so the whole suite takes about as long as its slowest part, not the sum of the parts (a
// full run one part after another passed 25 minutes, dec8-f6 and dec8-g10, Dec 9 2026). A tool's own runner prints its
// output whole when it ends, so two parts never interleave lines.
//
// `--shard=I/N` runs the I-th of N equal shares, so N computers or N processes together run the suite once:
// node's own `--test-shard=I/N` splits the node:test files, and the tools with their own runner are dealt round the
// shards in name order.
//
// The run exits 1 when any part fails, and its last lines name each part that failed.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const json = path => JSON.parse(readFileSync(path, 'utf8'));

const shardArgument = process.argv.slice(2).find(argument => argument.startsWith('--shard='));
const [shard, shards] = shardArgument ? shardArgument.slice('--shard='.length).split('/').map(Number) : [1, 1];
if (!Number.isInteger(shard) || !Number.isInteger(shards) || shard < 1 || shard > shards) {
  throw new Error(`--shard takes I/N with 1 <= I <= N, not ${shardArgument}`);
}

// A part's run: its exit status, and when `quiet`, its output, printed whole once it ends.
const run = (command, args, cwd, { quiet = false } = {}) => new Promise(resolve => {
  const child = spawn(command, args, { cwd, stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
  const said = [];
  if (quiet) for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => said.push(chunk));
  child.on('close', status => {
    if (quiet) process.stdout.write(Buffer.concat(said));
    resolve(status === 0);
  });
});

const tools = readdirSync(join(root, 'tools'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(root, 'tools', entry.name)).sort();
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

// Each tool's own packages, installed before any part starts (a quarter of the processors' worth of installs at once).
const together = Math.max(1, Math.floor(availableParallelism() / 4));
const pinning = tools.filter(folder => existsSync(join(folder, 'package-lock.json')) && !installed(folder));
await Promise.all(Array.from({ length: together }, async () => {
  for (let folder = pinning.shift(); folder; folder = pinning.shift()) {
    if (!await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], folder, { quiet: true })) failed.push(`${relative(root, folder)}: npm ci`);
  }
}));
const notInstalled = new Set(failed.map(part => part.slice(0, -': npm ci'.length)));

const nodeTestPart = run(process.execPath, ['--import', './test-helpers/own-tmpdir.mjs', '--test', '--test-force-exit',
  ...(shards > 1 ? [`--test-shard=${shard}/${shards}`] : []), 'test/**/*.test.mjs', 'test/**/*.test.ts', ...nodeTest.flatMap(globs)], root)
  .then(passed => { if (!passed) failed.push('node --test over test/ and the node:test tools'); });

async function ownRunnerPart(folder) {
  const name = relative(root, folder);
  if (notInstalled.has(name)) return;
  if (!await run('npm', ['test'], folder, { quiet: true })) failed.push(`${name}: npm test`);
}

const mine = ownRunner.filter((_, index) => index % shards === shard - 1);
const ownRunnerParts = Array.from({ length: together }, async () => {
  for (let folder = mine.shift(); folder; folder = mine.shift()) await ownRunnerPart(folder);
});

await Promise.all([nodeTestPart, ...ownRunnerParts]);

if (failed.length) {
  console.error(`\nFailed: ${failed.join('; ')}`);
  process.exit(1);
}
