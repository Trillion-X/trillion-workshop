// tools/start-a-computer/test/move-a-workshop-place.test.mjs
//
// The one place step, on a made-up person's computer: a home folder of its own, a bare repository with three commits (a lock
// naming one packed package, a file that imports it, and a program that says something only when it is run as the main
// program, the way the Workshop's programs guard it), and an engine command that answers tools:place as the engine does (the
// commit the kept folder is at, sealed, and the place kept before on a move). Each move lays the commit out read-only for the
// engine and has the engine keep it, lays it out again for the place path, checks an import and the program there, and then
// trades the names of that folder and the place in one step: the place path is always a real folder, never a link, and the
// program run through it says its words. Refused, with the place as it was: a commit the engine does not name, an unsealed
// keeping, a checkout that does not import, a changed checkout, a place that is a link, and a repository with a checkout of
// its own.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUN_TREE, treesOfOpenRuns } from '../do-work/move-a-workshop-place.mjs';
import { fileURLToPath } from 'node:url';

const PROGRAM = fileURLToPath(new URL('../do-work/move-a-workshop-place.mjs', import.meta.url));
const RESOLVER = fileURLToPath(new URL('../do-work/workshop-tree.mjs', import.meta.url));

// The made-up engine: keeps the last place in a file beside it, answers like account_sources.rs `set`.
const ENGINE = `#!/bin/sh
set -eu
input=$3
node -e '
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const [input, state, home, mode] = process.argv.slice(1);
const asked = JSON.parse(input);
const folder = asked.place.home !== undefined ? path.join(home, asked.place.home) : asked.place.at;
if (asked.place.home && fs.readFileSync(path.join(folder, "tools/say/show/built/open.mjs"), "utf8") !== "export default true;") throw new Error("Pages must be present before tools:place");
const commit = execFileSync("git", ["-C", folder, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const was = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")) : null;
fs.appendFileSync(state + ".calls", input + "\\n");
fs.writeFileSync(state, JSON.stringify({ place: asked.place, packages: asked.packages, commit }));
const answer = { source: asked.source, place: asked.place, packages: asked.packages, changed: true, tools: 1, sealed: mode !== "unsealed",
  commit: mode === "other-commit" ? "f".repeat(40) : commit, approvals_kept: ["*"] };
if (was && JSON.stringify(was.place) !== JSON.stringify(asked.place) && mode !== "no-before") answer.before = was;
console.log("Answered. Pinned to computer test-pin.");
console.log(JSON.stringify(answer, null, 2));
' "$input" "$ENGINE_STATE" "$HOME" "\${ENGINE_MODE:-}"
`;

const TREES = '.places/workshop-commits', PLACE = '.places/workshop', MODULES = '.places/workshop-modules';
const CHECK = 'tools/say/do-work/say.mjs', RUN = 'tools/say/do-work/run.mjs';
// The Workshop's guard: run only as the main program. Through a link, import.meta.url is resolved and argv[1] is not.
// (The specifier is made from the file's name, since this is the text of a program the test writes, not an import of the test.)
const GUARDED = `import { pathToFileURL } from 'node:url';
import { said } from ${JSON.stringify(`./${CHECK.split('/').pop()}`)};
if (import.meta.url === pathToFileURL(process.argv[1]).href) console.log('run: ' + said);
`;

function computer() {
  const base = realpathSync(tempFolder(join(tmpdir(), 'move-place-')));
  const home = join(base, 'home'), bin = join(base, 'bin'), source = join(base, 'source'), repo = join(home, '.places/workshop.git');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'engine-cli'), ENGINE);
  chmodSync(join(bin, 'engine-cli'), 0o755);
  mkdirSync(source, { recursive: true });
  const git = (folder, ...args) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } }).trim();
  git(source, 'init', '-q');
  git(source, 'config', 'user.email', 'test@example.test');
  git(source, 'config', 'user.name', 'test');
  // One package the lock names, from a file of its own (no network): the checkout imports it through its node_modules link.
  const greet = join(base, 'greet');
  mkdirSync(greet, { recursive: true });
  writeFileSync(join(greet, 'package.json'), JSON.stringify({ name: 'greet', version: '1.0.0', type: 'module', main: 'index.js' }));
  writeFileSync(join(greet, 'index.js'), 'export const hello = () => "hello";\n');
  const packed = join(base, execFileSync('npm', ['pack', '--silent', '--pack-destination', base], { cwd: greet, encoding: 'utf8' }).trim());
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'made-up-workshop', private: true, type: 'module', dependencies: { greet: `file:${packed}` } }));
  execFileSync('npm', ['install', '--package-lock-only', '--offline', '--no-audit', '--no-fund', '--silent'], { cwd: source });
  // `node_modules/` names only folders, as the Workshop's own rule does, so a checkout's node_modules link is untracked.
  writeFileSync(join(source, '.gitignore'), 'node_modules/\n/tools/*/show/built/\n');
  const preparer = join(source, 'tools/move-a-place-to-a-commit/do-work');
  mkdirSync(preparer, { recursive: true });
  writeFileSync(join(preparer, 'prepare-workspace-pages.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const output = join(process.argv[2], 'tools/say/show/built');
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'open.mjs'), 'export default true;');
console.log(JSON.stringify({ owners: ['say'] }));`);
  mkdirSync(join(source, 'tools/say/do-work'), { recursive: true });
  writeFileSync(join(source, CHECK), `import { hello } from ${JSON.stringify('greet')};\nexport const said = hello();\n`);
  writeFileSync(join(source, RUN), GUARDED);
  const commits = ['one', 'two', 'three'].map(says => {
    writeFileSync(join(source, 'tools/say/says.txt'), `${says}\n`);
    git(source, 'add', '-A');
    git(source, 'commit', '-q', '-m', says);
    return git(source, 'rev-parse', 'HEAD');
  });
  // A commit whose check file imports a package no lock names.
  writeFileSync(join(source, CHECK), `import ${JSON.stringify('not-installed-anywhere')};\n`);
  git(source, 'commit', '-q', '-am', 'broken');
  const broken = git(source, 'rev-parse', 'HEAD');
  mkdirSync(join(home, '.places'), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', source, repo]);
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, ENGINE_STATE: join(base, 'engine.json') };
  const run = (commit, { mode, repository = repo, runs } = {}) => {
    try {
      return { summary: JSON.parse(execFileSync('node', [PROGRAM, '--command', 'engine-cli', '--pin', 'test-pin', '--commit', commit,
        '--repo', repository, '--trees', TREES, '--place', PLACE, '--modules', MODULES, '--check-import', CHECK,
        '--check-run', RUN, '--check-says', 'run: hello', '--move-variable', 'PLACE_PIN_MOVE', ...(runs ? ['--runs', runs] : [])],
      { encoding: 'utf8', env: { ...env, ENGINE_MODE: mode ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] })) };
    } catch (error) {
      return { status: error.status, stderr: String(error.stderr) };
    }
  };
  // A move that must succeed: its summary, or its words when it did not.
  const moved = (commit, options) => {
    const ran = run(commit, options);
    assert.ok(ran.summary, ran.stderr);
    return ran.summary;
  };
  const place = join(home, PLACE);
  const tree = commit => join(home, TREES, commit);
  const says = () => readFileSync(join(place, 'tools/say/says.txt'), 'utf8');
  const calls = () => readFileSync(`${env.ENGINE_STATE}.calls`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  // Read-only checkouts are made writable again before the temp folder is removed.
  const done = () => execFileSync('chmod', ['-R', 'u+w', base]);
  return { home, source, repo, git, commits, broken, run, moved, place, tree, says, calls, done };
}

test('each move keeps a read-only folder for the engine, then trades the place for a checked real folder in one step', () => {
  const { home, git, commits, moved, place, tree, says, calls, done } = computer();
  try {
    const [one, two, three] = commits;
    const first = moved(one);
    assert.deepEqual(first.place, { home: `${TREES}/${one}` });
    assert.equal(first.kept.commit, one);
    assert.equal(first.kept.approvals_kept, undefined, 'the summary leaves the held names out');
    assert.ok(lstatSync(place).isDirectory(), 'the place path is a real folder, never a link');
    assert.equal(says(), 'one\n');
    assert.equal(git(place, 'rev-parse', 'HEAD'), one);
    // A main-guarded program run through the place path runs.
    assert.equal(spawnSync('node', [join(place, RUN)], { encoding: 'utf8' }).stdout, 'run: hello\n');
    for (const folder of [place, tree(one)]) {
      assert.equal(readFileSync(join(folder, 'tools/say/show/built/open.mjs'), 'utf8'), 'export default true;');
      assert.equal(lstatSync(join(folder, 'tools/say/show/built/open.mjs')).mode & 0o222, 0);
    }
    assert.equal(first.modules.made, true);
    assert.equal(readlinkSync(join(place, 'node_modules')), join(first.modules.home, 'node_modules'), 'one install for both checkouts');
    assert.equal(readlinkSync(join(tree(one), 'node_modules')), join(first.modules.home, 'node_modules'));
    // Neither checkout can be edited or switched.
    for (const folder of [place, tree(one)]) {
      assert.throws(() => writeFileSync(join(folder, 'tools/say/says.txt'), 'edited\n'), { code: 'EACCES' });
      assert.throws(() => execFileSync('git', ['-C', folder, 'checkout', '-q', '--detach', two], { stdio: 'pipe' }), 'a checkout fails as a whole');
      assert.equal(git(folder, 'rev-parse', 'HEAD'), one, 'HEAD stays');
    }
    const second = moved(two);
    assert.deepEqual(second.modules, { ...first.modules, made: false }, 'the same locks share one install');
    assert.deepEqual(second.kept.before.place, first.place);
    assert.equal(says(), 'two\n');
    assert.ok(lstatSync(place).isDirectory());
    const was = join(home, `${PLACE}.was-${one.slice(0, 12)}`);
    assert.equal(second.placed.was, was);
    assert.equal(readFileSync(join(was, 'tools/say/says.txt'), 'utf8'), 'one\n', 'the place before keeps a name of its own');
    assert.equal(git(was, 'rev-parse', 'HEAD'), one, 'git still reads the folder set aside');
    assert.equal(git(place, 'rev-parse', 'HEAD'), two, 'and the place under its new name');
    const third = moved(three);
    assert.equal(says(), 'three\n');
    assert.deepEqual(third.removed.sort(), [tree(one), was].sort(), 'the folders no one reads any more go');
    assert.ok(existsSync(tree(two)) && existsSync(tree(three)) && existsSync(third.placed.was));
    assert.deepEqual(calls().map(call => call.place.home.split('/').pop()), [one, two, three]);
    // An engine that names no place before: no commit folder goes.
    const older = moved(one, { mode: 'no-before' });
    assert.ok(existsSync(tree(two)) && existsSync(tree(three)));
    assert.equal(says(), 'one\n');
    assert.ok(!older.removed.includes(tree(two)));
  } finally {
    done();
  }
});

test('the first move puts a folder there, and a folder that is no checkout is set aside, never removed', () => {
  const { home, commits, moved, place, says, done } = computer();
  try {
    mkdirSync(place, { recursive: true });
    writeFileSync(join(place, 'kept-by-hand.txt'), 'mine\n');
    const first = moved(commits[0]);
    assert.equal(says(), 'one\n');
    assert.match(first.placed.was, /workshop\.was-\d+$/);
    assert.equal(readFileSync(join(first.placed.was, 'kept-by-hand.txt'), 'utf8'), 'mine\n');
    moved(commits[1]);
    moved(commits[2]);
    assert.ok(existsSync(join(first.placed.was, 'kept-by-hand.txt')), 'a folder that is no checkout is never removed');
    assert.ok(home);
  } finally {
    done();
  }
});

test('a refused keeping, a checkout that does not import and a changed checkout leave the place as it was', () => {
  const { commits, broken, run, moved, place, tree, says, calls, done } = computer();
  try {
    const [one, two, three] = commits;
    assert.equal(moved(one).kept.commit, one);
    const other = run(two, { mode: 'other-commit' });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /the engine kept commit f{40}, not /);
    assert.equal(says(), 'one\n', 'the place does not move when the keeping is refused');
    const unsealed = run(two, { mode: 'unsealed' });
    assert.equal(unsealed.status, 1);
    assert.match(unsealed.stderr, /unsealed, so it holds no value/);
    assert.equal(says(), 'one\n');
    const asked = calls().length;
    const failed = run(broken);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /does not import from .*, so nothing moved/);
    assert.equal(calls().length, asked, 'a checkout that does not import is refused before the engine is asked');
    assert.equal(says(), 'one\n');
    execFileSync('chmod', ['-R', 'u+w', tree(two)]);
    writeFileSync(join(tree(two), 'tools/say/says.txt'), 'changed\n');
    const changed = run(two);
    assert.equal(changed.status, 1);
    assert.match(changed.stderr, /has changes and is not one commit's tree/);
    assert.equal(moved(three).kept.commit, three);
    assert.equal(says(), 'three\n');
    assert.ok(place);
  } finally {
    done();
  }
});

test('a place that is a link and a repository with a checkout of its own are refused before anything moves', () => {
  const { home, source, commits, run, place, calls, done } = computer();
  try {
    mkdirSync(join(home, 'elsewhere'));
    symlinkSync(join(home, 'elsewhere'), place);
    const linked = run(commits[0]);
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /is not a folder \(a link or a file\)/);
    execFileSync('mv', [place, join(home, 'set-aside-link')]);
    const checkout = run(commits[0], { repository: source });
    assert.equal(checkout.status, 1);
    assert.match(checkout.stderr, /has a checkout of its own/);
    assert.throws(() => calls(), { code: 'ENOENT' }, 'the engine was never asked');
  } finally {
    done();
  }
});

test('the arguments are one way to lay the place out and a commit id', () => {
  const local = ['--repo', '/r', '--trees', 't', '--place', 'p', '--modules', 'm', '--check-import', 'f.mjs'];
  const c = ['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40)];
  for (const [argv, words] of [
    [['--pin', 'p', '--commit', 'a'.repeat(40), '--at', '/x'], /--command names the engine command/],
    [['--command', 'c', '--pin', 'p', '--commit', 'abc', '--at', '/x'], /one 40-hex commit id/],
    [c, /give --at COMMIT_FOLDER, or --repo/],
    [[...c, '--at', '/x', ...local, '--move-variable', 'M'], /give --at COMMIT_FOLDER, or --repo/],
    [[...c, '--at', 'relative'], /one absolute folder/],
    [[...c, '--repo', '/r', '--trees', '../out', '--place', 'p', '--modules', 'm', '--check-import', 'f', '--move-variable', 'M'], /relative to the home folder/],
    [[...c, '--repo', '/r', '--trees', 't', '--modules', 'm', '--check-import', 'f', '--move-variable', 'M'], /relative to the home folder/],
    [[...c, '--repo', '/r', '--trees', 't', '--place', 'p', '--modules', 'm', '--move-variable', 'M'], /--check-import names one file/],
    [[...c, ...local, '--check-run', 'r.mjs', '--move-variable', 'M'], /--check-run names one program/],
    [[...c, ...local, '--move-variable', 'M', '--runs', 'runs'], /--runs names the absolute folder/],
    [[...c, '--at', '/x', '--runs', '/runs'], /--runs names the absolute folder/],
    [['--command', 'c', '--commit', 'a'.repeat(40), '--at', '/x'], /--pin names the computer/],
    [[...c, ...local], /--move-variable names the variable/],
    [['--pin', 'p', '--pin', 'q'], /unknown or repeated argument --pin/],
  ]) {
    let stderr = '';
    try {
      execFileSync('node', [PROGRAM, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      stderr = String(error.stderr);
    }
    assert.match(stderr, words, argv.join(' '));
  }
});

test('a tree a run that has not ended was started on stays until the run ends; the resolver names the tree a run starts on', () => {
  const { home, commits, moved, tree, done } = computer();
  try {
    const [one, two, three] = commits;
    moved(one);
    // A run starts: it reads the tree the resolver names, as wf does.
    const started = spawnSync('node', [RESOLVER, '--place', PLACE, '--trees', TREES], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.equal(started.status, 0, started.stderr);
    const named = JSON.parse(started.stdout);
    assert.deepEqual(named, { sha: one, path: tree(one) });
    const runs = join(home, 'runs'), open = join(runs, 'run-open');
    mkdirSync(open, { recursive: true });
    writeFileSync(join(open, RUN_TREE), JSON.stringify(named));
    writeFileSync(join(open, 'last.json'), JSON.stringify({ status: 'waiting' }));
    moved(two, { runs });
    const third = moved(three, { runs });
    assert.ok(existsSync(tree(one)) && !third.removed.includes(tree(one)), 'the open run keeps reading its tree');
    // The run ends: the next move removes the tree no one reads.
    writeFileSync(join(open, 'last.json'), JSON.stringify({ status: 'completed' }));
    const fourth = moved(two, { runs });
    assert.ok(fourth.removed.includes(tree(one)) && !existsSync(tree(one)));
  } finally {
    done();
  }
});

test('a run has ended when its folder holds cancelled.json or its last.json says completed; anything else keeps its tree', () => {
  const runs = realpathSync(tempFolder(join(tmpdir(), 'open-runs-')));
  const made = (name, files) => {
    mkdirSync(join(runs, name), { recursive: true });
    for (const [file, body] of Object.entries(files)) writeFileSync(join(runs, name, file), body);
  };
  const tree = name => JSON.stringify({ sha: name, path: `/trees/${name}` });
  made('waiting', { [RUN_TREE]: tree('waiting'), 'last.json': JSON.stringify({ status: 'waiting' }) });
  made('failed', { [RUN_TREE]: tree('failed'), 'last.json': JSON.stringify({ status: 'failed' }) });
  made('no-status', { [RUN_TREE]: tree('no-status') });
  made('completed', { [RUN_TREE]: tree('completed'), 'last.json': JSON.stringify({ status: 'completed' }) });
  made('pending', { [RUN_TREE]: tree('pending'), 'last.json': JSON.stringify({ status: 'completed_with_pending' }) });
  made('paused', { [RUN_TREE]: tree('paused'), 'last.json': JSON.stringify({ status: 'paused' }) });
  made('cancelled', { [RUN_TREE]: tree('cancelled'), 'cancelled.json': '{}', 'last.json': JSON.stringify({ status: 'waiting' }) });
  made('no-tree', { 'last.json': JSON.stringify({ status: 'waiting' }) });
  made('broken-tree', { [RUN_TREE]: '{not json' });
  writeFileSync(join(runs, 'a-file'), 'not a run');
  assert.deepEqual(treesOfOpenRuns(runs).sort(), ['/trees/failed', '/trees/no-status', '/trees/paused', '/trees/pending', '/trees/waiting']);
  assert.deepEqual(treesOfOpenRuns(join(runs, 'missing')), []);
  assert.deepEqual(treesOfOpenRuns(undefined), []);
});

test('the resolver refuses a place with no kept tree of its commit', () => {
  const { home, moved, git, place, commits, done } = computer();
  try {
    const run = (...args) => spawnSync('node', [RESOLVER, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.match(run('--place', PLACE, '--trees', TREES).stderr, /is no checkout/);
    moved(commits[0]);
    assert.match(run('--place', PLACE, '--trees', '.places/elsewhere').stderr, /no tree is kept/);
    assert.match(run('--place', PLACE).stderr, /usage/);
    assert.equal(git(place, 'rev-parse', 'HEAD'), commits[0]);
  } finally {
    done();
  }
});
