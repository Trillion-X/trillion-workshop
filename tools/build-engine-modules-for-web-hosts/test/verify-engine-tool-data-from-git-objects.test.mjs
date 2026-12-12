// The engine build embeds exactly the files of engine-tool-data.json, so the check compares exactly those: each Workshop file
// must be its source file's bytes at the named commit, read from that commit's git objects. Every other file of a tool the
// Workshop copied may be edited (the copy-sync rule, Dec 3 2026); offer-changes carries those edits. Made-up repositories named like the
// declared siblings stand in for them; each publishes one tool of its own that the Workshop also copied.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

/** One made-up repository per declared name, each publishing tools/<name>-tool through a projection script that would fail if
 *  it ran, the owner holding the shared data; the Workshop (distribution) holds a copy of each tool and each shared file. */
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
    put(engine, 'tools/p/project.mjs', 'process.exit(7);\n');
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

test('every listed file equal to its source at the commit passes, and no projection script is run', () => {
  const f = made();
  run(f, f.commits);
});

test('a listed file that differs from its source at the commit is refused, naming the file, repository, commit and source', () => {
  const f = made();
  const [output, input] = Object.entries(shared[owner])[0];
  put(f.distribution, output, 'edited by hand\n');
  assert.throws(() => run(f, f.commits), new RegExp(`${escaped(output)} differs from ${owner} commit ${f.commits[owner]}, at ${escaped(input)}`));
});

test('an unlisted Workshop edit of a copied tool is allowed, and so is a source change the copy has not taken', () => {
  const f = made();
  for (const name of declared) put(f.distribution, `tools/${name}-tool/tool.txt`, 'the Workshop copy edited\n');
  put(f.distribution, `tools/${owner}-tool/added-here.mjs`, '// a file only the Workshop copy has\n');
  run(f, f.commits);
  put(f.sources[other], `tools/${other}-tool/later.txt`, 'a later source file\n');
  git(f.sources[other], 'add', '-A'); git(f.sources[other], 'commit', '-q', '-m', 'a source change the copy has not taken');
  run(f, { ...f.commits, [other]: git(f.sources[other], 'rev-parse', 'HEAD') });
});

test('the bytes are read from the commit, never from the source working files', () => {
  const f = made();
  const [output, input] = Object.entries(shared[owner])[0];
  put(f.sources[owner], input, 'a working-file edit that is not in any commit\n');
  run(f, f.commits);
  put(f.distribution, output, 'a working-file edit that is not in any commit\n');
  assert.throws(() => run(f, f.commits), new RegExp(`${escaped(output)} differs from ${owner} commit`));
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
