// Git objects define the expected bytes; the qualified primary executes each engine repository's projection without a source
// export. Made-up repositories named like the declared siblings stand in for them; each publishes one tool of its own.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { verifyEngineToolData } from '../build/verify-engine-tool-data.mjs';

const shared = JSON.parse(readFileSync(new URL('../build/engine-tool-data.json', import.meta.url), 'utf8'));
const declared = JSON.parse(readFileSync(new URL('../build/engine-repositories.json', import.meta.url), 'utf8')).repositories;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (root, path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const owner = Object.keys(shared)[0];
const other = declared.find(name => name !== owner);

// The made-up projection says it ran only when the Workshop's copy of the folder holds the source folder's one file.
const projection = `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const [mode, target, flag, source] = process.argv.slice(2);
writeFileSync(join(target,'../../projection-ran-at-'+source.split('/').at(-3)+'.txt'),fileURLToPath(import.meta.url));
const same = readFileSync(join(source, 'tool.txt'), 'utf8') === readFileSync(join(target, 'tool.txt'), 'utf8');
if (!same) { console.error('Workshop distribution differs: tool.txt'); process.exit(1); }
console.log('1 Workshop files match the source projection.');
`;

/** One made-up repository per declared name, each publishing tools/<name>-tool and the owner holding the shared data. */
function made() {
  const root = tempFolder(join(tmpdir(), 'engine-from-objects-'));
  const distribution = join(root, 'distribution');
  const sources = {}, commits = {};
  for (const name of declared) {
    const engine = join(root, name);
    mkdirSync(engine);
    git(engine, 'init', '-q');
    const folder = `tools/${name}-tool`;
    put(engine, 'tools/published-tools.json', JSON.stringify({ projection: 'tools/p/project.mjs', tools: [{ folder }] }));
    put(engine, 'tools/p/project.mjs', projection);
    put(engine, `${folder}/tool.txt`, 'one\n');
    put(distribution, `${folder}/tool.txt`, 'one\n');
    for (const [output, input] of Object.entries(shared[name] ?? {})) { put(engine, input, `${input}\n`); put(distribution, output, `${input}\n`); }
    git(engine, 'add', '-A');
    git(engine, 'commit', '-q', '-m', 'one');
    sources[name] = engine;
    commits[name] = git(engine, 'rev-parse', 'HEAD');
  }
  return { sources, distribution, commits };
}
const run = ({ sources, distribution }, commits) => verifyEngineToolData(commits, { sources, distribution });

test('each projection runs at its repository, permits unrelated native WIP and a moved HEAD, without exporting source', () => {
  const f = made();
  put(f.sources[owner], 'crates/native/wip.rs', 'unrelated live native work\n');
  git(f.sources[owner], 'commit', '-q', '--allow-empty', '-m', 'unrelated head advance');
  run(f, f.commits);
  for (const name of declared) {
    assert.equal(readFileSync(join(f.distribution, `projection-ran-at-${name}.txt`), 'utf8'),
      join(realpathSync(f.sources[name]), 'tools/p/project.mjs'));
  }
});

test('changed primary projection code or tool bytes refuse before execution, naming the repository', () => {
  const f = made();
  put(f.sources[other], `tools/${other}-tool/tool.txt`, 'a working-file edit that is not in any commit\n');
  assert.throws(() => run(f, f.commits), new RegExp(`${other} projection input differs from commit`));
  assert.equal(existsSync(join(f.distribution, `projection-ran-at-${other}.txt`)), false);
  put(f.sources[owner], 'tools/p/project.mjs', 'process.exit(7);\n');
  assert.throws(() => run(f, f.commits), /projection input differs from commit/);
});

test('source drift while a primary projection runs is refused', () => {
  const f = made();
  put(f.sources[owner], 'tools/p/project.mjs', projection + `\nwriteFileSync(join(source,"tool.txt"),"drift");\n`);
  git(f.sources[owner], 'add', '-A'); git(f.sources[owner], 'commit', '-q', '-m', 'synthetic drift injector');
  assert.throws(() => run(f, { ...f.commits, [owner]: git(f.sources[owner], 'rev-parse', 'HEAD') }), /projection input differs from commit/);
});

test('staged and later-committed extra projection inputs cannot ride an older revision', () => {
  for (const committed of [false, true]) {
    const f = made();
    put(f.sources[owner], `tools/${owner}-tool/extra.mjs`, '// new input\n');
    put(f.distribution, `tools/${owner}-tool/extra.mjs`, '// new input\n');
    git(f.sources[owner], 'add', '-A');
    if (committed) git(f.sources[owner], 'commit', '-q', '-m', 'later source addition');
    assert.throws(() => run(f, f.commits), /projection input file set differs/);
    assert.equal(existsSync(join(f.distribution, `projection-ran-at-${owner}.txt`)), false);
  }
});

test('a Workshop file that is not what a commit projects is refused by repository, and so is shared data that differs', () => {
  const f = made();
  put(f.distribution, `tools/${other}-tool/tool.txt`, 'two\n');
  assert.throws(() => run(f, f.commits), new RegExp(`tools/${other}-tool at ${other} commit ${f.commits[other]} did not confirm the Workshop files`));
  put(f.distribution, `tools/${other}-tool/tool.txt`, 'one\n');
  const [output, input] = Object.entries(shared[owner])[0];
  put(f.distribution, output, 'edited by hand\n');
  assert.throws(() => run(f, f.commits), new RegExp(`${escaped(output)} differs from ${owner} commit ${f.commits[owner]}, at ${escaped(input)}`));
});

test('a projection that says nothing is never a pass', () => {
  const f = made();
  put(f.sources[owner], 'tools/p/project.mjs', '// runs and prints nothing\n');
  git(f.sources[owner], 'add', '-A'); git(f.sources[owner], 'commit', '-q', '-m', 'silent projection');
  assert.throws(() => run(f, { ...f.commits, [owner]: git(f.sources[owner], 'rev-parse', 'HEAD') }), /did not confirm the Workshop files/);
});

test('a tool only in one repository, and a repository that publishes no tool, both pass', () => {
  const f = made();
  git(f.sources[other], 'rm', '-q', '-r', 'tools/published-tools.json', `tools/${other}-tool`);
  git(f.sources[other], 'commit', '-q', '-m', 'publishes nothing');
  run(f, { ...f.commits, [other]: git(f.sources[other], 'rev-parse', 'HEAD') });
});

test('a shared file the commit does not hold is refused, never passed', () => {
  const f = made();
  git(f.sources[owner], 'rm', '-q', Object.values(shared[owner])[0]);
  git(f.sources[owner], 'commit', '-q', '-m', 'drop one shared file');
  assert.throws(() => run(f, { ...f.commits, [owner]: git(f.sources[owner], 'rev-parse', 'HEAD') }));
});

test('a short or named revision is refused naming its repository', () => {
  const f = made();
  assert.throws(() => run(f, { ...f.commits, [owner]: 'HEAD' }), new RegExp(`full ${owner} commit`));
});

test('two siblings, one commit missing: refused by name, the present one is never its stand-in', () => {
  const f = made();
  assert.throws(() => run(f, { [other]: f.commits[other] }), new RegExp(`full ${owner} commit`));
  assert.throws(() => run(f, { [owner]: f.commits[owner] }), new RegExp(`full ${other} commit`));
});

test('a repository the data names that the build does not declare is refused by name', () => {
  const f = made();
  const { [owner]: _, ...rest } = f.sources;
  assert.throws(() => run({ sources: rest, distribution: f.distribution }, f.commits), new RegExp(`${owner}, which engine-repositories.json does not declare`));
});
