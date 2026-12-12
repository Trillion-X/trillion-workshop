// tools/start-a-computer/test/install-a-workshop-tree.test.mjs
//
// The third way the Workshop place mover lays a commit out (`--repo REPO --store FOLDER --modules FOLDER`, T18-14): a made-up
// computer with a git repository that has a checkout of its own (the mover never touches it), a lock naming one packed package,
// a file that imports it and a page preparer. The commit is installed as `STORE/<identity>`, the BLAKE3 of the files `git
// archive` makes, read-only, with a record beside it; a second install of the same commit is the same folder; the engine
// (made up, answering as the real one does for a folder with no git: sealed, no commit) keeps `{at: folder}`; a refused keeping
// leaves the engine's place as it was.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestIdentity, tarFiles } from '../../content-identity/read-data/manifest.mjs';
import { installTree, readArguments } from '../do-work/move-a-workshop-place.mjs';

const PIN = `test-pin-${process.pid}`;
const PROGRAM = fileURLToPath(new URL('../do-work/move-a-workshop-place.mjs', import.meta.url));

// Answers as the engine does for a folder that is no git checkout: sealed, naming the folder, naming no commit.
const ENGINE = `#!/bin/sh
set -eu
if [ "$1" = list-the-tool-wakes ]; then echo "Answered. Pinned to computer test-pin."; echo '{"wakes": []}'; exit 0; fi
node -e '
const fs = require("fs");
const [input, state, mode] = process.argv.slice(1);
const asked = JSON.parse(input);
fs.appendFileSync(state + ".calls", input + "\\n");
const answer = { source: asked.source, place: asked.place, packages: asked.packages, changed: true, tools: 1, sealed: mode !== "unsealed" };
if (mode !== "refuses") fs.writeFileSync(state, JSON.stringify({ place: asked.place }));
console.log("Answered. Pinned to computer test-pin.");
console.log(JSON.stringify(answer, null, 2));
' "$3" "$ENGINE_STATE" "\${ENGINE_MODE:-}"
`;

// A tree has no write bit, so the temp folder's own removal needs it back first: each test gives it back when the test ends.
function computer(t) {
  const base = realpathSync(tempFolder(join(tmpdir(), 'install-tree-')));
  t.after(() => spawnSync('chmod', ['-R', 'u+w', base]));
  const bin = join(base, 'bin'), repo = join(base, 'checkout'), store = join(base, 'installed/workshop'), modules = join(base, 'modules');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'engine-cli'), ENGINE);
  chmodSync(join(bin, 'engine-cli'), 0o755);
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.test');
  git('config', 'user.name', 'test');
  const greet = join(base, 'greet');
  mkdirSync(greet, { recursive: true });
  writeFileSync(join(greet, 'package.json'), JSON.stringify({ name: 'greet', version: '1.0.0', type: 'module', main: 'index.js' }));
  writeFileSync(join(greet, 'index.js'), 'export const hello = () => "hello";\n');
  const packed = join(base, execFileSync('npm', ['pack', '--silent', '--pack-destination', base], { cwd: greet, encoding: 'utf8' }).trim());
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'made-up-workshop', private: true, type: 'module', dependencies: { greet: `file:${packed}` } }));
  execFileSync('npm', ['install', '--package-lock-only', '--offline', '--no-audit', '--no-fund', '--silent'], { cwd: repo });
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n/tools/*/show/built/\n');
  const preparer = join(repo, 'tools/move-a-place-to-a-commit/do-work');
  mkdirSync(preparer, { recursive: true });
  writeFileSync(join(preparer, 'prepare-workspace-pages.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const output = join(process.argv[2], 'tools/say/show/built');
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'open.mjs'), 'export default true;');
console.log(JSON.stringify({ owners: ['say'] }));`);
  mkdirSync(join(repo, 'tools/say/do-work'), { recursive: true });
  writeFileSync(join(repo, 'tools/say/do-work/say.mjs'), `import { hello } from "greet";\nexport const said = hello();\n`);
  const commits = ['one', 'two'].map(says => {
    writeFileSync(join(repo, 'tools/say/says.txt'), `${says}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', says);
    return git('rev-parse', 'HEAD');
  });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, ENGINE_STATE: join(base, 'engine.json') };
  const run = (commit, mode = '') => {
    const ran = spawnSync('node', [PROGRAM, '--command', 'engine-cli', '--pin', PIN, '--commit', commit, '--repo', repo, '--store', store, '--modules', modules],
      { encoding: 'utf8', env: { ...env, ENGINE_MODE: mode } });
    return { ...ran, summary: ran.status === 0 ? JSON.parse(ran.stdout) : null };
  };
  const kept = () => (existsSync(env.ENGINE_STATE) ? JSON.parse(readFileSync(env.ENGINE_STATE, 'utf8')).place : null);
  const identityAt = commit => manifestIdentity(tarFiles(execFileSync('git', ['-C', repo, 'archive', '--format=tar', commit], { maxBuffer: 2 ** 31 - 1 })));
  return { base, repo, store, modules, commits, run, kept, identityAt, git };
}

test('a commit is installed as one read-only folder named for the BLAKE3 of its files, with its record', t => {
  const c = computer(t);
  const tree = installTree({ repo: c.repo, commit: c.commits[0], store: c.store, modules: c.modules });
  assert.equal(tree.identity, c.identityAt(c.commits[0]));
  assert.equal(tree.folder, join(c.store, tree.identity));
  assert.equal(tree.made, true);
  assert.deepEqual(JSON.parse(readFileSync(tree.record, 'utf8')), { tool_id: 'tool:the-workshop', source_commit: c.commits[0], artefact_hash: tree.identity, store_path: tree.identity, read_only: true, pinned_by: [] });
  assert.equal(readFileSync(join(tree.folder, 'tools/say/says.txt'), 'utf8'), 'one\n');
  // The tree has no git folder of its own and no write bit on any entry, its record included.
  assert.equal(existsSync(join(tree.folder, '.git')), false);
  assert.equal(execFileSync('find', [tree.folder, tree.record, '-perm', '+222', '-not', '-type', 'l'], { encoding: 'utf8' }).trim(), '');
  assert.throws(() => writeFileSync(join(tree.folder, 'new.txt'), 'x'), /EACCES|EPERM/);
  assert.throws(() => writeFileSync(join(tree.folder, 'tools/say/says.txt'), 'x'), /EACCES|EPERM/);
  // Its packages are linked and its pages built: a program run from it imports what it imports.
  const ran = spawnSync('node', ['--input-type=module', '-e', 'const { said } = await import(process.argv[1]); console.log(said)', join(tree.folder, 'tools/say/do-work/say.mjs')], { encoding: 'utf8' });
  assert.equal(ran.stdout.trim(), 'hello', ran.stderr);
  assert.equal(readFileSync(join(tree.folder, 'tools/say/show/built/open.mjs'), 'utf8'), 'export default true;');
});

test('installing the same commit again is the same folder, and other files are another folder', t => {
  const c = computer(t);
  const first = installTree({ repo: c.repo, commit: c.commits[0], store: c.store, modules: c.modules });
  const again = installTree({ repo: c.repo, commit: c.commits[0], store: c.store, modules: c.modules });
  assert.deepEqual([again.folder, again.made], [first.folder, false]);
  const second = installTree({ repo: c.repo, commit: c.commits[1], store: c.store, modules: c.modules });
  assert.notEqual(second.folder, first.folder);
  assert.deepEqual(readdirSync(c.store).filter(name => !name.startsWith('.')).sort(), ['records', first.identity, second.identity].sort());
  assert.equal(readdirSync(c.store).filter(name => name.startsWith('.installing-')).length, 0);
});

test('a folder whose record names another commit is refused and left as it is', t => {
  const c = computer(t);
  const first = installTree({ repo: c.repo, commit: c.commits[0], store: c.store, modules: c.modules });
  const empty = c.git('commit-tree', '-p', c.commits[0], '-m', 'same files', `${c.commits[0]}^{tree}`);
  assert.throws(() => installTree({ repo: c.repo, commit: empty, store: c.store, modules: c.modules }), /is not the tree of/);
  assert.equal(JSON.parse(readFileSync(first.record, 'utf8')).source_commit, c.commits[0]);
});

test('the move installs the tree and has the engine keep that folder, the engine naming no commit', t => {
  const c = computer(t);
  const ran = c.run(c.commits[1]);
  assert.ok(ran.summary, ran.stderr);
  const identity = c.identityAt(c.commits[1]);
  assert.deepEqual(ran.summary.place, { at: join(c.store, identity) });
  assert.equal(ran.summary.tree.identity, identity);
  assert.deepEqual(c.kept(), { at: join(c.store, identity) });
  assert.deepEqual(ran.summary.removed, []);
  // The checkout the commit came from is as it was: no file written, no commit moved.
  assert.equal(c.git('status', '--porcelain'), '');
  assert.equal(c.git('rev-parse', 'HEAD'), c.commits[1]);
});

test('an unsealed keeping is refused (exit 1, the engine named), leaving the installed tree for the caller to put back from', t => {
  const c = computer(t);
  const ran = c.run(c.commits[1], 'unsealed');
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /unsealed/);
  assert.ok(existsSync(join(c.store, c.identityAt(c.commits[1]))));
});

test('a lock npm cannot install alone refuses the install by name and leaves no half-made folder', t => {
  const c = computer(t);
  const manifest = JSON.parse(readFileSync(join(c.repo, 'package.json'), 'utf8'));
  writeFileSync(join(c.repo, 'package.json'), JSON.stringify({ ...manifest, dependencies: { ...manifest.dependencies, 'not-in-the-lock': '1.0.0' } }));
  c.git('commit', '-q', '-am', 'out of step');
  const broken = c.git('rev-parse', 'HEAD');
  assert.throws(() => installTree({ repo: c.repo, commit: broken, store: c.store, modules: c.modules }), /npm ci failed for the lock in the top folder: npm error/);
  assert.deepEqual(readdirSync(c.modules), [], 'the half-made module folder is taken down');
  assert.deepEqual(readdirSync(c.store).filter(name => name !== 'records'), [], 'no tree is left');
});

test('a lock is installed with the npm settings kept beside it, and those settings are part of the install identity', t => {
  const c = computer(t);
  // A packed package that names a peer no lock holds, as vitest's test packages name React: npm installs it only when the
  // folder's own .npmrc says legacy-peer-deps (tools/see-what-is-being-worked-on).
  const leans = join(c.base, 'leans');
  mkdirSync(leans, { recursive: true });
  writeFileSync(join(leans, 'package.json'), JSON.stringify({ name: 'leans', version: '1.0.0', type: 'module', main: 'index.js', peerDependencies: { 'a-peer-nobody-packed': '1.0.0' } }));
  writeFileSync(join(leans, 'index.js'), 'export const leaning = true;\n');
  const packed = join(c.base, execFileSync('npm', ['pack', '--silent', '--pack-destination', c.base], { cwd: leans, encoding: 'utf8' }).trim());
  const tool = join(c.repo, 'tools/leaning-tool');
  mkdirSync(tool, { recursive: true });
  writeFileSync(join(tool, 'package.json'), JSON.stringify({ name: 'leaning-tool', private: true, type: 'module', devDependencies: { leans: `file:${packed}` } }));
  writeFileSync(join(tool, '.npmrc'), 'legacy-peer-deps=true\n');
  execFileSync('npm', ['install', '--package-lock-only', '--offline', '--no-audit', '--no-fund', '--silent'], { cwd: tool });
  c.git('add', '-A');
  c.git('commit', '-q', '-m', 'a tool that pins its own test packages');
  const tree = installTree({ repo: c.repo, commit: c.git('rev-parse', 'HEAD'), store: c.store, modules: c.modules });
  assert.equal(readFileSync(join(tree.folder, 'tools/leaning-tool/node_modules/leans/index.js'), 'utf8'), 'export const leaning = true;\n');
  const modulesNow = readdirSync(c.modules).filter(name => !name.startsWith('.'));
  // The same locks with other npm settings are another install.
  writeFileSync(join(tool, '.npmrc'), 'legacy-peer-deps=true\nfund=false\n');
  c.git('commit', '-q', '-am', 'other npm settings');
  installTree({ repo: c.repo, commit: c.git('rev-parse', 'HEAD'), store: c.store, modules: c.modules });
  assert.equal(readdirSync(c.modules).filter(name => !name.startsWith('.')).length, modulesNow.length + 1);
});

test('the arguments for this way are three absolute folders and nothing of the other ways', () => {
  const c = ['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40)];
  assert.deepEqual(readArguments([...c, '--repo', '/r', '--store', '/s', '--modules', '/m']).store, '/s');
  for (const [argv, words] of [
    [[...c, '--repo', '/r', '--store', 's', '--modules', '/m'], /--store names one absolute folder/],
    [[...c, '--repo', '/r', '--store', '/s'], /--store names one absolute folder/],
    [[...c, '--repo', '/r', '--store', '/s', '--modules', '/m', '--at', '/x'], /--store takes --repo and --modules only/],
    [[...c, '--repo', '/r', '--store', '/s', '--modules', '/m', '--trees', 't'], /--store takes --repo and --modules only/],
  ]) assert.throws(() => readArguments(argv), words);
});
