// The engine's tool data is checked against the engine at one exact commit, read from its git objects: the checkout's HEAD and
// working files never decide the answer. A made-up engine repository with one published tool stands in for trillion-rust.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { verifyEngineToolData } from '../build/verify-engine-tool-data.mjs';

const shared = JSON.parse(readFileSync(new URL('../build/engine-tool-data.json', import.meta.url), 'utf8'));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (root, path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };

// The made-up projection says it ran only when the Workshop's copy of the folder holds the source folder's one file.
const projection = `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const [mode, target, flag, source] = process.argv.slice(2);
const same = readFileSync(join(source, 'tool.txt'), 'utf8') === readFileSync(join(target, 'tool.txt'), 'utf8');
if (!same) { console.error('Workshop distribution differs: tool.txt'); process.exit(1); }
console.log('1 Workshop files match the source projection.');
`;

function made() {
  const root = tempFolder(join(tmpdir(), 'engine-from-objects-'));
  const engine = join(root, 'engine');
  const distribution = join(root, 'distribution');
  mkdirSync(engine);
  git(engine, 'init', '-q');
  put(engine, 'tools/published-tools.json', JSON.stringify({ projection: 'tools/p/project.mjs', tools: [{ folder: 'tools/x' }] }));
  put(engine, 'tools/p/project.mjs', projection);
  put(engine, 'tools/x/tool.txt', 'one\n');
  put(distribution, 'tools/x/tool.txt', 'one\n');
  for (const [output, input] of Object.entries(shared)) { put(engine, input, `${input}\n`); put(distribution, output, `${input}\n`); }
  git(engine, 'add', '-A');
  git(engine, 'commit', '-q', '-m', 'one');
  return { engine, distribution, commit: git(engine, 'rev-parse', 'HEAD') };
}

test('the check reads the engine commit from git objects, whatever the checkout holds or points at', () => {
  const { engine, distribution, commit } = made();
  put(engine, 'tools/x/tool.txt', 'a working-file edit that is not in any commit\n');
  put(engine, 'tools/p/project.mjs', 'process.exit(7);\n');
  git(engine, 'commit', '-q', '--allow-empty', '-m', 'two');
  verifyEngineToolData(commit, { source: engine, distribution });
});

test('a Workshop file that is not what the commit projects is refused, and so is shared data that differs', () => {
  const { engine, distribution, commit } = made();
  put(distribution, 'tools/x/tool.txt', 'two\n');
  assert.throws(() => verifyEngineToolData(commit, { source: engine, distribution }), /did not confirm the Workshop files/);
  put(distribution, 'tools/x/tool.txt', 'one\n');
  const [output, input] = Object.entries(shared)[0];
  put(distribution, output, 'edited by hand\n');
  assert.throws(() => verifyEngineToolData(commit, { source: engine, distribution }), new RegExp(`${output.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} differs from engine commit ${commit}, at ${input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('a projection that says nothing is never a pass', () => {
  const { engine, distribution } = made();
  put(engine, 'tools/p/project.mjs', '// runs and prints nothing\n');
  git(engine, 'add', '-A');
  git(engine, 'commit', '-q', '-m', 'silent projection');
  assert.throws(() => verifyEngineToolData(git(engine, 'rev-parse', 'HEAD'), { source: engine, distribution }), /did not confirm the Workshop files/);
});
