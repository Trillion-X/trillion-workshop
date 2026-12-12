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
// Every part is its own process, and how many run at once follows this computer's load (test-helpers/load-budget.json, read
// again before every start); only one suite runs on this computer at a time. A part's output is printed whole when it ends,
// so two parts never interleave lines.
//
// `--shard=I/N` runs the I-th of N equal shares, so N computers or N processes together run the suite once:
// the node:test files and the tools with their own runner are each dealt round the shards in name order.
//
// The run exits 1 when any part fails, and its last lines name each part that failed.
import { spawn } from 'node:child_process';
import { existsSync, globSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { note, partsAllowedNow, readBudget, takeTheTurn } from './load-budget.mjs';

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

// Every part is one process: a tool's install, a node:test file (its own `node --test`, one file in it) or a tool's own
// runner. How many run at once is not a number here: it is read from test-helpers/load-budget.json against the 1-minute load
// and the core count, again before every start, so a part is started later when the load is high and sooner when it is low.
// Only one suite runs on this computer at a time; a second waits for the first (a landing gate behind another lane's gate).
const budget = readBudget();
await takeTheTurn(budget, { say: line => console.log(line) });

let chosen = 0;
async function inTheBudget(starts) {
  const running = new Set();
  for (const start of starts) {
    for (;;) {
      const allowed = partsAllowedNow(budget);
      if (allowed !== chosen) { chosen = allowed; note(budget, { event: 'parts at once now', allowed, running: running.size }); }
      if (running.size < allowed) break;
      await Promise.race([...running, sleep(budget.look_again_every_ms)]);
    }
    const part = start().finally(() => running.delete(part));
    running.add(part);
  }
  await Promise.all(running);
}

// Each tool's own packages, installed before any test part starts.
const pinning = tools.filter(folder => existsSync(join(folder, 'package-lock.json')) && !installed(folder));
note(budget, { event: 'suite starts', installs: pinning.length });
await inTheBudget(pinning.map(folder => async () => {
  if (!await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], folder, { quiet: true })) failed.push(`${relative(root, folder)}: npm ci`);
}));
const notInstalled = new Set(failed.map(part => part.slice(0, -': npm ci'.length)));

const nodeFiles = [...new Set(['test/**/*.test.mjs', 'test/**/*.test.ts', ...nodeTest.flatMap(globs)].flatMap(pattern => globSync(pattern, { cwd: root, exclude: path => path.split(/[\\/]/).includes('node_modules') })))].sort()
  .filter((_, index) => index % shards === shard - 1);

const nodeTestPart = file => async () => {
  if (!await run(process.execPath, ['--import', './test-helpers/own-tmpdir.mjs', '--test', '--test-force-exit', '--test-concurrency=1', file], root, { quiet: true })) failed.push(file);
};

const ownRunnerPart = folder => async () => {
  const name = relative(root, folder);
  if (notInstalled.has(name)) return;
  if (!await run('npm', ['test'], folder, { quiet: true })) failed.push(`${name}: npm test`);
};

await inTheBudget([...ownRunner.filter((_, index) => index % shards === shard - 1).map(ownRunnerPart), ...nodeFiles.map(nodeTestPart)]);
note(budget, { event: 'suite ends', parts_failed: failed.length });
note(budget, { event: 'suite ends', failed: failed.length });

if (failed.length) {
  console.error(`\nFailed: ${failed.join('; ')}`);
  process.exit(1);
}
