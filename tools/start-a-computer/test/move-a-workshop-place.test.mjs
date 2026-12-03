// tools/start-a-computer/test/move-a-workshop-place.test.mjs
//
// The one place step. On a made-up person's computer (a home folder of its own, a bare repository with three commits, and an
// engine command that answers tools:place as the engine does: the commit the kept tree is at, sealed, and the place kept before
// on a move), each move lays the commit out as a read-only tree of its own, has the engine keep it, and only then points
// `current` at it in one rename. A tree can not be switched or edited; trees that are neither the new one, nor the one kept
// before, nor the one `current` named before are removed, and an answer that names no place before removes none. A commit the
// engine does not name and an unsealed keeping are refused and leave `current` where it was; a tree with changes, a `current`
// that is a folder and a repository with a checkout of its own are refused. A tree's packages are installed once per lockfile
// identity and linked beside its lock; a tree whose check file does not import is refused before the engine is asked.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROGRAM = fileURLToPath(new URL('../do-work/move-a-workshop-place.mjs', import.meta.url));

// The made-up engine: keeps the last place in a file beside it, answers like account_sources.rs `set`.
const ENGINE = `#!/bin/sh
set -eu
input=$3
node -e '
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const [input, state, home, mode] = process.argv.slice(1);
const asked = JSON.parse(input);
const folder = asked.place.home !== undefined ? path.join(home, asked.place.home) : asked.place.at;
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

const TREES = '.places/workshop-commits', CURRENT = '.places/workshop', MODULES = '.places/workshop-modules';
const CHECK = 'tools/say/do-work/say.mjs';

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
  // One package the tree's lock names, from a file of its own (no network): the tree imports it through its node_modules link.
  const greet = join(base, 'greet');
  mkdirSync(greet, { recursive: true });
  writeFileSync(join(greet, 'package.json'), JSON.stringify({ name: 'greet', version: '1.0.0', type: 'module', main: 'index.js' }));
  writeFileSync(join(greet, 'index.js'), 'export const hello = () => "hello";\n');
  const packed = join(base, execFileSync('npm', ['pack', '--silent', '--pack-destination', base], { cwd: greet, encoding: 'utf8' }).trim());
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'made-up-workshop', private: true, type: 'module', dependencies: { greet: `file:${packed}` } }));
  execFileSync('npm', ['install', '--package-lock-only', '--offline', '--no-audit', '--no-fund', '--silent'], { cwd: source });
  writeFileSync(join(source, '.gitignore'), 'node_modules\n');
  mkdirSync(join(source, 'tools/say/do-work'), { recursive: true });
  writeFileSync(join(source, CHECK), "import { hello } from 'greet';\nexport const said = hello();\n");
  const commits = ['one', 'two', 'three'].map(says => {
    writeFileSync(join(source, 'tools/say/says.txt'), `${says}\n`);
    git(source, 'add', '-A');
    git(source, 'commit', '-q', '-m', says);
    return git(source, 'rev-parse', 'HEAD');
  });
  // A commit whose check file imports a package no lock names.
  writeFileSync(join(source, CHECK), "import 'not-installed-anywhere';\n");
  git(source, 'commit', '-q', '-am', 'broken');
  const broken = git(source, 'rev-parse', 'HEAD');
  mkdirSync(join(home, '.places'), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', source, repo]);
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, ENGINE_STATE: join(base, 'engine.json') };
  const run = (commit, { mode, repository = repo } = {}) => {
    try {
      return { summary: JSON.parse(execFileSync('node', [PROGRAM, '--command', 'engine-cli', '--pin', 'test-pin', '--commit', commit,
        '--repo', repository, '--trees', TREES, '--current', CURRENT, '--modules', MODULES, '--check-import', CHECK,
        '--move-variable', 'PLACE_PIN_MOVE'],
      { encoding: 'utf8', env: { ...env, ENGINE_MODE: mode ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] })) };
    } catch (error) {
      return { status: error.status, stderr: String(error.stderr) };
    }
  };
  const tree = commit => join(home, TREES, commit);
  const current = () => readlinkSync(join(home, CURRENT));
  const says = () => readFileSync(join(home, CURRENT, 'tools/say/says.txt'), 'utf8');
  const calls = () => readFileSync(`${env.ENGINE_STATE}.calls`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  // Read-only trees are made writable again before the temp folder is removed.
  const done = () => execFileSync('chmod', ['-R', 'u+w', base]);
  return { home, source, repo, git, commits, broken, run, tree, current, says, calls, done };
}

test('each move keeps a read-only tree, then points current at it; only the trees still read stay', () => {
  const { git, commits, run, tree, current, says, calls, done } = computer();
  try {
    const [one, two, three] = commits;
    const first = run(one).summary;
    assert.deepEqual(first.place, { home: `${TREES}/${one}` });
    assert.equal(first.kept.commit, one);
    assert.equal(first.kept.approvals_kept, undefined, 'the summary leaves the held names out');
    assert.equal(current(), `workshop-commits/${one}`, 'current is a relative link to the tree');
    assert.equal(says(), 'one\n');
    // Its packages are installed once for its locks and linked beside the lock; the check file imports through the link.
    assert.equal(first.modules.made, true);
    assert.equal(readlinkSync(join(tree(one), 'node_modules')), join(first.modules.home, 'node_modules'));
    assert.match(first.modules.home, /workshop-modules\/[0-9a-f]{64}$/);
    // A placed tree can not be edited or switched.
    assert.throws(() => writeFileSync(join(tree(one), 'tools/say/says.txt'), 'edited\n'), { code: 'EACCES' });
    assert.throws(() => execFileSync('git', ['-C', tree(one), 'checkout', '-q', '--detach', two], { stdio: 'pipe' }), 'a checkout fails as a whole');
    assert.throws(() => execFileSync('git', ['-C', tree(one), 'reset', '-q', '--hard', two], { stdio: 'pipe' }), 'so does a reset');
    assert.equal(git(tree(one), 'rev-parse', 'HEAD'), one, 'HEAD stays');
    assert.equal(readFileSync(join(tree(one), 'tools/say/says.txt'), 'utf8'), 'one\n');
    const second = run(two).summary;
    assert.deepEqual(second.modules, { ...first.modules, made: false }, 'the same locks share one install');
    assert.deepEqual(second.kept.before.place, first.place);
    assert.deepEqual(second.removed, []);
    assert.deepEqual(second.current, { link: second.current.link, was: tree(one), now: tree(two) });
    assert.equal(says(), 'two\n');
    const third = run(three).summary;
    assert.deepEqual(third.removed, [tree(one)], 'the tree neither kept now, nor kept before, nor current before goes');
    assert.ok(!existsSync(tree(one)) && existsSync(tree(two)) && existsSync(tree(three)));
    assert.deepEqual(calls().map(call => call.place.home.split('/').pop()), [one, two, three]);
    assert.ok(calls().every(call => call.source === 'workshop' && call.packages === 'tools'));
    // An engine that names no place before (one older than `before`): nothing goes.
    const older = run(one, { mode: 'no-before' }).summary;
    assert.deepEqual(older.removed, []);
    assert.equal(says(), 'one\n');
    assert.ok(existsSync(tree(two)) && existsSync(tree(three)));
    // Moving to a commit whose tree is there whole keeps it again without laying it out again.
    const back = run(two).summary;
    assert.equal(back.kept.commit, two);
    assert.deepEqual(back.removed, [tree(three)], 'kept now: two; kept before and current before: one');
  } finally {
    done();
  }
});

test('a keeping that names another commit or is unsealed leaves current where it was; a changed tree is refused', () => {
  const { commits, run, tree, current, done } = computer();
  try {
    const [one, two, three] = commits;
    assert.equal(run(one).summary.kept.commit, one);
    const other = run(two, { mode: 'other-commit' });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /the engine kept commit f{40}, not /);
    assert.equal(current(), `workshop-commits/${one}`, 'current does not move when the keeping is refused');
    const unsealed = run(two, { mode: 'unsealed' });
    assert.equal(unsealed.status, 1);
    assert.match(unsealed.stderr, /unsealed, so it holds no value/);
    assert.equal(current(), `workshop-commits/${one}`);
    execFileSync('chmod', ['-R', 'u+w', tree(two)]);
    writeFileSync(join(tree(two), 'tools/say/says.txt'), 'changed\n');
    const changed = run(two);
    assert.equal(changed.status, 1);
    assert.match(changed.stderr, /has changes and is not one commit's tree/);
    assert.equal(run(three).summary.kept.commit, three);
    assert.equal(current(), `workshop-commits/${three}`);
  } finally {
    done();
  }
});

test('a tree whose check file does not import is refused before the engine is asked, and current stays', () => {
  const { commits, broken, run, current, calls, done } = computer();
  try {
    assert.equal(run(commits[0]).summary.kept.commit, commits[0]);
    const failed = run(broken);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /does not import from .*, so nothing moved/);
    assert.equal(current(), `workshop-commits/${commits[0]}`);
    assert.equal(calls().length, 1, 'the engine was asked only for the first move');
  } finally {
    done();
  }
});

test('a current that is a folder and a repository with a checkout of its own are refused before anything moves', () => {
  const { home, source, commits, run, calls, done } = computer();
  try {
    mkdirSync(join(home, CURRENT), { recursive: true });
    const folder = run(commits[0]);
    assert.equal(folder.status, 1);
    assert.match(folder.stderr, /is not a link \(a checkout from before\)/);
    execFileSync('rmdir', [join(home, CURRENT)]);
    const checkout = run(commits[0], { repository: source });
    assert.equal(checkout.status, 1);
    assert.match(checkout.stderr, /has a checkout of its own/);
    assert.throws(() => calls(), { code: 'ENOENT' }, 'the engine was never asked');
  } finally {
    done();
  }
});

test('the arguments are one way to make the tree and a commit id', () => {
  const local = ['--repo', '/r', '--trees', 't', '--current', 'c', '--modules', 'm', '--check-import', 'f.mjs'];
  for (const [argv, words] of [
    [['--pin', 'p', '--commit', 'a'.repeat(40), '--at', '/x'], /--command names the engine command/],
    [['--command', 'c', '--pin', 'p', '--commit', 'abc', '--at', '/x'], /one 40-hex commit id/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40)], /give --at COMMIT_FOLDER, or --repo/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40), '--at', '/x', ...local, '--move-variable', 'M'], /give --at COMMIT_FOLDER, or --repo/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40), '--at', 'relative'], /one absolute folder/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40), '--repo', '/r', '--trees', '../out', '--current', 'c', '--modules', 'm', '--check-import', 'f', '--move-variable', 'M'], /relative to the home folder/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40), '--repo', '/r', '--trees', 't', '--current', 'c', '--check-import', 'f', '--move-variable', 'M'], /relative to the home folder/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40), '--repo', '/r', '--trees', 't', '--current', 'c', '--modules', 'm', '--move-variable', 'M'], /--check-import names one file/],
    [['--command', 'c', '--commit', 'a'.repeat(40), '--at', '/x'], /--pin names the computer/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40), ...local], /--move-variable names the variable/],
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
