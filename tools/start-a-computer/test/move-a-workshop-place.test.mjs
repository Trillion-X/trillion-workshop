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
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveTrees, moversRunning, processesUse, standingSwitches, switchesFell, usersOf } from '../do-work/move-a-workshop-place.mjs';
import { fileURLToPath } from 'node:url';

// The mover's lock is the list of running processes of this computer, so a pin shared by two test runs (two agents, two
// terminals) would make each refuse the other's moves. This run's pin names its own process.
const PIN = `test-pin-${process.pid}`;
const PROGRAM = fileURLToPath(new URL('../do-work/move-a-workshop-place.mjs', import.meta.url));
// The moves that must remove old folders run over the processes this computer can read whole (see that file).
const MOVER = fileURLToPath(new URL('./move-with-the-processes-this-computer-can-read.mjs', import.meta.url));
const RESOLVER = fileURLToPath(new URL('../do-work/workshop-tree.mjs', import.meta.url));

// The made-up engine: keeps the last place in a file beside it, answers like account_sources.rs `set`.
const ENGINE = `#!/bin/sh
set -eu
if [ "$1" = list-the-tool-wakes ]; then
  echo "Answered. Pinned to computer test-pin."
  if [ -n "\${WAKES:-}" ] && [ -f "$WAKES" ]; then cat "$WAKES"; else echo '{"wakes": []}'; fi
  exit 0
fi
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
if (mode === "drops-switch" && process.env.WAKES) {
  const listed = JSON.parse(fs.readFileSync(process.env.WAKES, "utf8"));
  fs.writeFileSync(process.env.WAKES, JSON.stringify({ wakes: listed.wakes.map(wake => ({ ...wake, switch_stands: false })) }));
}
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
  writeFileSync(join(source, 'tools/say/what-this-tool-does-and-how-to-run-it.json'), JSON.stringify({ records: [{ payload: { id: 'tool:say', wakes: [{ id: 'said', needs_input: [] }] } }] }));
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
  const run = (commit, { mode, repository = repo, wf } = {}) => {
    try {
      return { summary: JSON.parse(execFileSync('node', [MOVER, '--command', 'engine-cli', '--pin', PIN, '--commit', commit,
        '--repo', repository, '--trees', TREES, '--place', PLACE, '--modules', MODULES, '--check-import', CHECK,
        '--check-run', RUN, '--check-says', 'run: hello', '--move-variable', 'PLACE_PIN_MOVE', ...(wf ? ['--wf', wf] : [])],
      { encoding: 'utf8', env: { ...env, ...(process.env.LIVE_TREES && { LIVE_TREES: process.env.LIVE_TREES }),
        ...(process.env.WAKES && { WAKES: process.env.WAKES }), ENGINE_MODE: mode ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] })) };
    } catch (error) {
      return { status: error.status, stderr: String(error.stderr), stdout: String(error.stdout) };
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
    const wf = join(home, 'wf');
    writeFileSync(wf, '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o755 });
    const third = moved(three, { wf });
    assert.equal(says(), 'three\n');
    assert.deepEqual(third.removed.sort(), [tree(one), was].sort(), 'the folders no one reads any more go');
    assert.ok(existsSync(tree(two)) && existsSync(tree(three)) && existsSync(third.placed.was));
    assert.deepEqual(calls().map(call => call.place.home.split('/').pop()), [one, two, three]);
    // An engine that names no place before: no commit folder goes.
    const older = moved(one, { mode: 'no-before', wf });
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
  const { source, repo, git, commits, broken, run, moved, place, tree, says, calls, done } = computer();
  try {
    const [one, two, three] = commits;
    assert.equal(moved(one).kept.commit, one);
    const other = run(two, { mode: 'other-commit' });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /the engine kept commit f{40}, not /);
    assert.equal(says(), 'one\n', 'the place does not move when the keeping is refused');
    assert.ok(!existsSync(`${place}.next-${two}`), 'a refused keeping takes its public-path folder down');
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
    // A commit whose public-path folder fails its run check: refused, and its PLACE.next-<commit> goes with the refusal.
    git(source, 'checkout', '-q', three, '--', CHECK);
    writeFileSync(join(source, RUN), GUARDED.replace("'run: ' + said", "'run: goodbye'"));
    git(source, 'commit', '-q', '-am', 'says goodbye');
    const goodbye = git(source, 'rev-parse', 'HEAD');
    const quiet = run(goodbye);
    assert.equal(quiet.status, 1);
    assert.match(quiet.stderr, /did not say "run: hello"/);
    assert.ok(!existsSync(`${place}.next-${goodbye}`), 'the refused folder is taken down');
    assert.ok(!git(repo, 'worktree', 'list').includes(`.next-${goodbye}`), 'and git names it no more');
    assert.equal(says(), 'one\n');
    // A PLACE.next-* another run left behind goes with the next move.
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', `${place}.next-${two}`, two]);
    assert.equal(moved(three).kept.commit, three);
    assert.ok(!existsSync(`${place}.next-${two}`), 'a left PLACE.next-* goes with the next move');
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
    [[...c, ...local, '--move-variable', 'M', '--wf', 'wf'], /--wf names the workflow program/],
    [[...c, '--at', '/x', '--wf', '/bin/wf'], /--wf names the workflow program/],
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

// A made-up wf: `runs --live-trees` prints the file LIVE_TREES names, or exits 1 when it holds `fail`.
const WF = `#!/bin/sh
test "$1 $2" = "runs --live-trees" || exit 2
grep -qx fail "$LIVE_TREES" && { echo "the runs table cannot be read" >&2; exit 1; }
cat "$LIVE_TREES"
`;

test('a tree a live run reads stays until wf no longer names it; an unknown answer removes no commit folder', () => {
  const { home, commits, moved, tree, done } = computer();
  try {
    const [one, two, three] = commits;
    const wf = join(home, 'wf'), live = join(home, 'live-trees.json');
    writeFileSync(wf, WF);
    chmodSync(wf, 0o755);
    process.env.LIVE_TREES = live;
    moved(one);
    // A driver that starts a program by path asks the resolver which tree to read.
    const started = spawnSync('node', [RESOLVER, '--place', PLACE, '--trees', TREES], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.equal(started.status, 0, started.stderr);
    assert.deepEqual(JSON.parse(started.stdout), { sha: one, path: tree(one) });
    writeFileSync(live, JSON.stringify([{ run_id: 'run-open', sha: one, path: tree(one) }]));
    moved(two, { wf });
    const third = moved(three, { wf });
    assert.deepEqual(third.live_run_trees, [tree(one)]);
    assert.ok(existsSync(tree(one)) && !third.removed.includes(tree(one)), 'the live run keeps reading its tree');
    // wf cannot say: nothing under TREES goes.
    writeFileSync(live, 'fail\n');
    const unknown = moved(two, { wf });
    assert.match(unknown.trees_kept_because, /exited 1: the runs table cannot be read/);
    assert.ok(existsSync(tree(one)) && existsSync(tree(three)));
    const withoutWf = moved(three);
    assert.match(withoutWf.trees_kept_because, /no wf program/);
    assert.ok(existsSync(tree(one)));
    // The run ended: wf names no tree, and the next move removes the tree no one reads.
    writeFileSync(live, '[]');
    const released = moved(two, { wf });
    assert.ok(released.removed.includes(tree(one)) && !existsSync(tree(one)));
  } finally {
    delete process.env.LIVE_TREES;
    done();
  }
});

/** A process that stays until it is stopped: `sleep` in CWD (its working folder), or `tail -f` on FILE (an open file). */
function stays({ cwd, file }) {
  const child = file ? spawn('tail', ['-f', file], { stdio: 'ignore' }) : spawn('sleep', ['600'], { cwd, stdio: 'ignore' });
  // lsof lists the process once it has started: wait until it names the folder or the file.
  const target = realpathSync(file ?? cwd);
  for (let tries = 0; tries < 100; tries += 1) {
    if (spawnSync('lsof', ['-nP', '-p', String(child.pid), '-F', 'n'], { encoding: 'utf8' }).stdout.includes(target)) break;
    spawnSync('sleep', ['0.1']);
  }
  // Stopped: killed, and gone from every list of open files. This test is synchronous, so Node cannot reap the child and
  // it stays a zombie (kill -0 still answers); a zombie holds no file, so lsof no longer names its folder or file.
  return () => {
    child.kill('SIGKILL');
    for (let tries = 0; tries < 100; tries += 1) {
      if (!spawnSync('lsof', ['-nP', '-p', String(child.pid), '-F', 'n'], { encoding: 'utf8' }).stdout.includes(target)) break;
      spawnSync('sleep', ['0.1']);
    }
  };
}

test('a folder a running process uses stays, and goes once that process is gone', () => {
  const { home, commits, moved, tree, done } = computer();
  const stops = [];
  try {
    const [one, two, three] = commits;
    const wf = join(home, 'wf');
    writeFileSync(wf, '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o755 });
    moved(one);
    moved(two, { wf });
    const was = join(home, `${PLACE}.was-${one.slice(0, 12)}`);
    // A service that ran from the place now runs in the folder set aside, and another holds a file of tree one open.
    stops.push(stays({ cwd: join(was, 'tools/say') }), stays({ file: join(tree(one), 'tools/say/says.txt') }));
    const third = moved(three, { wf });
    assert.ok(existsSync(was) && existsSync(tree(one)), 'nothing in use is removed');
    assert.ok(!third.removed.includes(was) && !third.removed.includes(tree(one)));
    const kept = Object.fromEntries((third.kept_in_use ?? []).map(entry => [entry.folder, entry.users.join(' ')]));
    assert.match(kept[was] ?? '', /open: .*tools\/say/, 'the summary says what uses the folder set aside');
    assert.match(kept[tree(one)] ?? '', /says\.txt/, 'and what holds the tree open');
    for (const stop of stops.splice(0)) stop();
    const fourth = moved(two, { wf });
    assert.ok(fourth.removed.includes(was) && !existsSync(was), 'the folder goes once its process is gone');
    assert.ok(fourth.removed.includes(tree(one)) && !existsSync(tree(one)));
    assert.equal(fourth.kept_in_use, undefined);
  } finally {
    for (const stop of stops) stop();
    done();
  }
});

test('a chosen wake of a tool the commit deletes is retired by it; an entry wake of a deleted tool refuses the move; a wake of a tool it keeps still falls', () => {
  const { home, source, git, commits, run, moved, says, done } = computer();
  try {
    const [one] = commits;
    const wakes = join(home, 'wakes.json');
    const standing = list => writeFileSync(wakes, JSON.stringify({ wakes: list }));
    const say = { tool: 'tool:say', id: 'said', switched_on: true, switch_stands: true, needs_input: [] };
    const gone = { tool: 'tool:gone', id: 'went', switched_on: true, switch_stands: true, needs_input: [], on: { fact: { kind: 'something-changed' } } };
    const old = { tool: 'workflow:old', id: 'chosen--a-part-asks-to-old/elestio', switched_on: true, switch_stands: true, needs_input: [], on: { fact: { kind: 'workflow-chosen' } } };
    standing([say, gone, old]);
    process.env.WAKES = wakes;
    // A commit that declares the card of tool:gone and the recipe of workflow:old (tool:say's card is in the base), so the switches stand under it.
    mkdirSync(join(source, 'tools/gone'), { recursive: true });
    mkdirSync(join(source, 'tools/workflows/recipes'), { recursive: true });
    writeFileSync(join(source, CHECK), `import { hello } from ${JSON.stringify('greet')};\nexport const said = hello();\n`);
    writeFileSync(join(source, 'tools/gone/what-this-tool-does-and-how-to-run-it.json'), JSON.stringify({ records: [{ payload: { id: 'tool:gone', wakes: [{ id: 'went', needs_input: [] }] } }] }));
    writeFileSync(join(source, 'tools/workflows/recipes/old.json'), JSON.stringify({ records: [] }));
    git(source, 'add', '-A');
    git(source, 'commit', '-q', '-m', 'tool:gone and workflow:old are declared');
    const declared = git(source, 'rev-parse', 'HEAD');
    const kept = moved(declared);
    assert.deepEqual(kept.switches_fell, []);
    assert.deepEqual(kept.switches_retired, []);
    // The next commit deletes both declarations. tool:gone's wake is an entry nothing else starts: the move is refused by name.
    git(source, 'rm', '-q', '-r', 'tools/gone', 'tools/workflows/recipes/old.json');
    git(source, 'commit', '-q', '-m', 'tool:gone and workflow:old are deleted');
    const deleted = git(source, 'rev-parse', 'HEAD');
    const refusedMove = run(deleted);
    assert.equal(refusedMove.status, 3, refusedMove.stderr);
    assert.deepEqual(JSON.parse(refusedMove.stdout).switches_would_fall.map(({ tool, wake }) => `${tool} ${wake}`), ['tool:gone went']);
    assert.equal(says(), 'three\n', 'the place stays');
    // Its owner gave that work a wake that stays and took the old one off: workflow:old's chosen wake is retired, no fall.
    standing([say, old]);
    const summary = moved(deleted);
    assert.deepEqual(summary.switches_fell, []);
    assert.deepEqual(summary.switches_retired, [{ tool: 'workflow:old', wake: 'chosen--a-part-asks-to-old/elestio' }]);
    // An engine whose keeping stops tool:say's switch still names it: retiring excuses only a deleted declaration.
    const fell = moved(one, { mode: 'drops-switch' });
    assert.deepEqual(fell.switches_fell.map(({ tool }) => tool), ['tool:say']);
  } finally {
    delete process.env.WAKES;
    done();
  }
});

test('a move whose cards add a needs_input to a standing switch is refused by name; a switch that falls is named', () => {
  const { home, source, git, commits, run, moved, says, calls, done } = computer();
  try {
    const [one] = commits;
    const wakes = join(home, 'wakes.json');
    const standing = needs => writeFileSync(wakes, JSON.stringify({ wakes: [
      { tool: 'tool:say', id: 'said', switched_on: true, switch_stands: true, needs_input: needs },
      { tool: 'tool:say', id: 'heard', switched_on: false, needs_input: [] },
    ] }));
    process.env.WAKES = wakes;
    standing([]);
    moved(one);
    // A commit whose card adds this_computer to the wake `said`, which stands without it.
    writeFileSync(join(source, CHECK), `import { hello } from ${JSON.stringify('greet')};\nexport const said = hello();\n`);
    writeFileSync(join(source, 'tools/say/what-this-tool-does-and-how-to-run-it.json'), JSON.stringify({ records: [
      { payload: { id: 'tool:say', wakes: [{ id: 'said', needs_input: ['this_computer'] }, { id: 'heard', needs_input: ['this_computer'] }] } }] }));
    git(source, 'add', '-A');
    git(source, 'commit', '-q', '-m', 'said needs this_computer');
    const four = git(source, 'rev-parse', 'HEAD');
    const before = calls().length;
    const refusedMove = run(four);
    assert.equal(refusedMove.status, 3, refusedMove.stderr);
    assert.match(refusedMove.stderr, /would stop 1 standing switch\(es\): tool:say said needs this_computer/);
    assert.deepEqual(JSON.parse(refusedMove.stdout).switches_would_fall, [{ tool: 'tool:say', wake: 'said', missing: ['this_computer'] }]);
    assert.equal(says(), 'one\n', 'the place stays');
    assert.equal(calls().length, before, 'nothing was kept');
    // Switched on again with the new input: the move goes, and no switch fell.
    standing(['this_computer']);
    assert.deepEqual(moved(four).switches_fell, []);
    // An engine whose keeping stops a switch: the summary names it.
    const [, two] = commits;
    assert.deepEqual(moved(two, { mode: 'drops-switch' }).switches_fell, [{ tool: 'tool:say', wake: 'said' }]);
  } finally {
    delete process.env.WAKES;
    done();
  }
});

test('a wake the card of a kept tool no longer declares is retired by the commit; a renamed wake refuses the move with the command to switch it on', () => {
  const { home, source, git, commits, run, moved, says, calls, done } = computer();
  try {
    const wakes = join(home, 'wakes.json');
    const bookings = { fact: { kind: 'something-changed', match: { place: 'statements' } } };
    const payments = { fact: { kind: 'something-changed', match: { place: 'payment_events' } } };
    const standing = list => writeFileSync(wakes, JSON.stringify({ wakes: list.map(([id, on]) => (
      { tool: 'tool:say', id, switched_on: true, switch_stands: true, needs_input: ['credential_name'], on })) }));
    const card = list => {
      writeFileSync(join(source, CHECK), `import { hello } from ${JSON.stringify('greet')};\nexport const said = hello();\n`);
      writeFileSync(join(source, 'tools/say/what-this-tool-does-and-how-to-run-it.json'), JSON.stringify({ records: [
        { payload: { id: 'tool:say', wakes: list.map(([id, on]) => ({ id, needs_input: ['credential_name'], on })) } }] }));
      git(source, 'add', '-A');
      git(source, 'commit', '-q', '-m', `wakes ${list.map(([id]) => id).join(' ')}`);
      return git(source, 'rev-parse', 'HEAD');
    };
    process.env.WAKES = wakes;
    // Two wakes on two facts, each switched on for a computer (the switch's id carries it after a slash).
    standing([['when-bookings-change/computer-a', bookings], ['when-payments-change/computer-a', payments]]);
    const both = card([['when-bookings-change', bookings], ['when-payments-change', payments]]);
    const first = moved(both);
    assert.deepEqual([first.switches_fell, first.switches_retired], [[], []]);
    // The card keeps the tool and drops the bookings wake: its switch is retired by the commit, never a fall.
    const dropped = card([['when-payments-change', payments]]);
    const second = moved(dropped);
    assert.deepEqual(second.switches_fell, []);
    assert.deepEqual(second.switches_retired, [{ tool: 'tool:say', wake: 'when-bookings-change/computer-a' }]);
    // The card renames the payments wake (the same fact, another id): the switch cannot be carried, so the move is refused by
    // name with the exact command, and nothing is kept.
    standing([['when-payments-change/computer-a', payments]]);
    const renamed = card([['when-payments-changed', payments]]);
    const before = calls().length;
    const refusedMove = run(renamed);
    assert.equal(refusedMove.status, 3, refusedMove.stderr);
    const falling = JSON.parse(refusedMove.stdout).switches_would_fall;
    assert.deepEqual(falling.map(({ tool, wake }) => `${tool} ${wake}`), ['tool:say when-payments-change/computer-a']);
    assert.match(falling[0].missing[0], new RegExp(`engine-cli switch-on-a-tool-wake tool:say when-payments-changed/computer-a --input - --pin ${PIN}`));
    assert.equal(says(), 'three\n', 'the place stays');
    assert.equal(calls().length, before, 'nothing was kept');
    // Its owner switched the renamed wake on: the move goes.
    standing([['when-payments-changed/computer-a', payments]]);
    assert.deepEqual(moved(renamed).switches_fell, []);
    // A card that gives the tool only a wake on another fact has no rename of the old one: the old switch is retired.
    standing([['when-payments-changed/computer-a', payments]]);
    const other = card([['when-bookings-change', bookings]]);
    assert.deepEqual(moved(other).switches_retired, [{ tool: 'tool:say', wake: 'when-payments-changed/computer-a' }]);
    assert.equal(commits.length, 3);
  } finally {
    delete process.env.WAKES;
    done();
  }
});

test('a folder set to go that is no longer its commit is kept and named, and the move still succeeds', () => {
  const { home, commits, moved, tree, says, done } = computer();
  try {
    const [one, two, three] = commits;
    const wf = join(home, 'wf');
    writeFileSync(wf, '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o755 });
    moved(one);
    moved(two, { wf });
    // A Python run wrote its bytecode into tree one (its folder made writable for that, as an older layout left it).
    execFileSync('chmod', ['u+w', join(tree(one), 'tools/say')]);
    mkdirSync(join(tree(one), 'tools/say/__pycache__'));
    writeFileSync(join(tree(one), 'tools/say/__pycache__/run.cpython-310.pyc'), 'bytecode');
    const third = moved(three, { wf });
    assert.equal(says(), 'three\n', 'the move finished');
    assert.ok(existsSync(tree(one)) && !third.removed.includes(tree(one)));
    assert.deepEqual(third.kept_not_whole?.map(entry => entry.folder), [tree(one)]);
    assert.match(third.kept_not_whole[0].why, /__pycache__/);
  } finally {
    done();
  }
});

test('a Python run from a tree or the place leaves both whole: no folder of a tree can be written', () => {
  const { home, source, git, moved, tree, place, done } = computer();
  try {
    // A commit with a Python module, run the way a lane runs one: python3 with bytecode writing on (no -B).
    writeFileSync(join(source, CHECK), `import { hello } from ${JSON.stringify('greet')};\nexport const said = hello();\n`);
    writeFileSync(join(source, 'tools/say/do-work/greet.py'), 'WORDS = "hi"\n');
    writeFileSync(join(source, 'tools/say/do-work/run_greet.py'), 'import greet\nprint(greet.WORDS)\n');
    git(source, 'add', '-A');
    git(source, 'commit', '-q', '-m', 'a python module');
    const five = git(source, 'rev-parse', 'HEAD');
    moved(five);
    for (const folder of [tree(five), place]) {
      const ran = spawnSync('python3', [join(folder, 'tools/say/do-work/run_greet.py')], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
      assert.equal(ran.stdout, 'hi\n', ran.stderr);
      assert.ok(!existsSync(join(folder, 'tools/say/do-work/__pycache__')), `no bytecode was written into ${folder}`);
      assert.equal(git(folder, 'status', '--porcelain', '--ignored=matching', '--', 'tools/say/do-work'), '', 'the folder is still its commit');
    }
  } finally {
    done();
  }
});

test('a second mover for the same pin is refused by name, whoever started either, and moves when the first is gone', () => {
  const { home, commits, run, moved, says, calls, done } = computer();
  try {
    const [one, two] = commits;
    moved(one);
    // Another run of the program for the same pin, started from a shell (a hand run): it holds the place while it lives.
    const folder = join(home, 'a-hand-run');
    mkdirSync(folder);
    const other = join(folder, 'move-a-workshop-place.mjs');
    writeFileSync(other, 'setTimeout(() => {}, 60_000);\n');
    const hand = spawn('/bin/sh', ['-c', `exec node ${other} --command engine-cli --pin ${PIN} --commit ${two}`], { stdio: 'ignore' });
    try {
      for (let tries = 0; tries < 100 && !moversRunning(PIN).length; tries += 1) spawnSync('sleep', ['0.1']);
      const before = calls().length;
      const second = run(two);
      assert.equal(second.status, 4, second.stderr);
      assert.deepEqual(JSON.parse(second.stdout).a_mover_is_running, { pid: hand.pid, target: two });
      assert.match(second.stderr, new RegExp(`a mover for ${PIN} is running \\(pid \\d+, moving to [0-9a-f]{40}\\)`));
      assert.equal(says(), 'one\n', 'the place stays');
      assert.equal(calls().length, before, 'nothing was kept');
      assert.deepEqual(moversRunning('another-pin'), [], 'a mover of another computer holds nothing');
    } finally {
      hand.kill();
    }
    for (let tries = 0; tries < 100 && moversRunning(PIN).length; tries += 1) spawnSync('sleep', ['0.1']);
    assert.equal(moved(two).commit, two, 'with the first mover gone, the move goes');
  } finally {
    done();
  }
});

test('only node running the mover program counts as a mover; a shell or caller naming it does not', () => {
  const listed = argv => ({list_complete:true,programs:argv.map(([pid,...words])=>({pid,name:words[0].split('/').pop(),executable:words[0],argv:words,command_complete:true}))});
  const pin = 'f596';
  const lines = [
    [11,'/bin/zsh','-c',`node /p/move-a-workshop-place.mjs --pin ${pin} --commit ${'a'.repeat(40)}`],
    [12,'/opt/homebrew/bin/node','/a folder/tools/start-a-computer/do-work/move-a-workshop-place.mjs','--command','engine cli','--pin',pin,'--commit','b'.repeat(40)],
    [13,'python3','-I','move_places_after_a_landing.py',`{"pin":"${pin}"}`,'node','move-a-workshop-place.mjs','--pin',pin],
    [14,'node','/p/move-a-workshop-place.mjs','--pin',pin+'x','--commit','c'.repeat(40)],
    [process.pid,'node','/p/move-a-workshop-place.mjs','--pin',pin,'--commit','d'.repeat(40)],
  ];
  assert.deepEqual(moversRunning(pin, listed(lines)), [{ pid: 12, target: 'b'.repeat(40) }]);
  assert.throws(() => moversRunning(pin, {list_complete:false,programs:[]}), /cannot be ruled out/);
});

test('mover guard refuses incomplete or unreadable possible Node owners',()=>{
  const snapshot=p=>({list_complete:true,programs:[{pid:17,name:'node',executable:'/opt/node',argv:null,command_complete:false,...p}]});
  for(const p of [{},{name:null,executable:null},{argv:['node','/p/move-a-workshop-place.mjs','--pin'],command_complete:false},
    {argv:['node','/p/move-a-workshop-place.mjs','--pin'],command_complete:true},
    {argv:['node','--import','/loader.mjs','/p/move-a-workshop-place.mjs','--pin','pin'],command_complete:true}])
    assert.throws(()=>moversRunning('pin',snapshot(p)),/cannot be ruled out/);
  assert.deepEqual(moversRunning('pin',snapshot({name:'system',executable:'/usr/sbin/system-service'})),[]);
  assert.deepEqual(moversRunning('pin',snapshot({zombie:true})),[]);
});

test('incomplete process use evidence retains old trees and never invokes ps',()=>{
  const program={pid:18,name:'node',executable:'/usr/bin/node',argv:['node','/old tree/tool.mjs'],command_complete:true};
  const good={list_complete:true,programs:[program]};const calls=[];
  const exec=(name,args)=>{calls.push([name,args]);return {status:0,stdout:'p18\nn/old tree/open.txt\n'};};
  const use=processesUse({exec,snapshot:()=>good});
  assert.equal(use.unknown,undefined);assert.deepEqual(use.argv,program.argv);
  assert.equal(usersOf('/old tree',use).length,2);
  for(const snapshot of [{list_complete:false,programs:[]},{...good,programs:[{...program,argv:null,command_complete:false}]}])
    assert.match(processesUse({exec,snapshot:()=>snapshot}).unknown,/retained/);
  assert.match(processesUse({exec:()=>({status:1,stdout:'p18\nn/some/readable/path\n'}),snapshot:()=>good}).unknown,/retained/);
  assert.ok(calls.every(([name])=>name==='lsof'));
});

test('only a whole list of absolute tree paths from wf counts as an answer', () => {
  const base = realpathSync(tempFolder(join(tmpdir(), 'live-trees-')));
  const wf = join(base, 'wf'), live = join(base, 'live.json');
  writeFileSync(wf, WF);
  chmodSync(wf, 0o755);
  process.env.LIVE_TREES = live;
  try {
    for (const [printed, answer] of [
      ['[]', []],
      [JSON.stringify([{ run_id: 'a', sha: 'B'.repeat(40), path: '/trees/b' }, { run_id: 'c', sha: null, path: '/trees/launcher' }]), ['/trees/b', '/trees/launcher']],
      ['{not json', { unknown: /printed no JSON/ }],
      [JSON.stringify({ path: '/trees/b' }), { unknown: /no list/ }],
      [JSON.stringify([{ run_id: 'a', sha: 'b'.repeat(40), path: 'trees/b' }]), { unknown: /absolute paths/ }],
      [JSON.stringify([{ run_id: 'a', sha: 'b'.repeat(40) }]), { unknown: /no list/ }],
      [JSON.stringify([{ run_id: 'a', path: '/trees/b' }]), { unknown: /no list/ }],
      [JSON.stringify([{ sha: null, path: '/trees/b' }]), { unknown: /no list/ }],
      ['fail', { unknown: /exited 1/ }],
    ]) {
      writeFileSync(live, `${printed}\n`);
      const got = liveTrees(wf);
      if (Array.isArray(answer)) assert.deepEqual(got, answer, printed);
      else assert.match(got.unknown, answer.unknown, printed);
    }
    assert.match(liveTrees(join(base, 'no-wf-here')).unknown, /ENOENT/);
  } finally {
    delete process.env.LIVE_TREES;
  }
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


test('a kernel-confirmed absent process is excluded but a live unknown remains a possible mover',()=>{
  const p={pid:123,name:null,executable:null,argv:null,command_complete:false,exited:true};
  assert.deepEqual(moversRunning('pin',{list_complete:true,programs:[p]}),[]);
  assert.throws(()=>moversRunning('pin',{list_complete:true,programs:[{...p,exited:false}]}),/complete process snapshot/);
});

test('a live process libproc will not describe is ruled out by the name the kernel gave it at exec, never by a display name',()=>{
  // Dec 7 2026: pid 14881, root's com.apple.NRD.UpdateBrainService, gave no name, path or argv, and every move refused.
  const p={pid:14881,name:null,executable:null,argv:null,command_complete:false,exited:false};
  assert.deepEqual(moversRunning('pin',{list_complete:true,programs:[{...p,exec_name:'com.apple.NRD.Up'}]}),[]);
  for(const q of [{exec_name:'node'},{exec_name:null},{},{exec_name:'system',name:'node'},{exec_name:'move-a-workshop-'}])
    assert.throws(()=>moversRunning('pin',{list_complete:true,programs:[{...p,...q}]}),/complete process snapshot/);
});

test('the guard names what made the process list unavailable, how long the read took and the load',()=>{
  const reader={list_complete:false,programs:[],reason:'process_reader_failed',detail:{status:null,signal:'SIGKILL',error:'ETIMEDOUT',stderr:''},elapsed_ms:60012};
  assert.throws(()=>moversRunning('pin',reader),error=>/process_reader_failed/.test(error.message)&&/ETIMEDOUT/.test(error.message)
    &&/read took 60012 ms/.test(error.message)&&/load averages \d+\.\d\/\d+\.\d\/\d+\.\d/.test(error.message)&&/cannot be ruled out/.test(error.message));
  const p={pid:4242,name:null,executable:null,argv:null,command_complete:false,exited:false,exec_name:'node',existence:'present'};
  assert.throws(()=>moversRunning('pin',{list_complete:true,programs:[p],elapsed_ms:7}),error=>/pid 4242/.test(error.message)&&/"exec_name":"node"/.test(error.message)&&/read took 7 ms/.test(error.message));
});

test('the wake list is read once more before a move is put back, and two failed reads still refuse', () => {
  const listed = JSON.stringify({ wakes: [{ tool: 'tool:fixture', id: 'w', switched_on: true, switch_stands: true, on: { fact: { kind: 'k' } } }] });
  const answers = [{ status: 1, stdout: '', stderr: 'Trillion has not answered in 120 seconds' }, { status: 0, stdout: `Answered.\n${listed}`, stderr: '' }];
  const calls = [];
  const run = (command, args) => { calls.push([command, ...args]); return answers.shift(); };
  const sleep = () => {};
  assert.deepEqual(standingSwitches('trillion', 'pin', { run, sleep }), [{ tool: 'tool:fixture', id: 'w', needs_input: [], kind: 'k', wakes_on: JSON.stringify({ kind: 'k', match: null }) }]);
  assert.deepEqual(calls, [['trillion', 'list-the-tool-wakes', '--pin', 'pin'], ['trillion', 'list-the-tool-wakes', '--pin', 'pin']]);
  const failing = () => ({ status: null, stdout: '', stderr: '', error: new Error('spawnSync trillion ETIMEDOUT') });
  assert.throws(() => standingSwitches('trillion', 'pin', { run: failing, reads: 2, sleep }), error => error.refused && /could not be read in 2 reads/.test(error.message) && /ETIMEDOUT/.test(error.message));
});

test('a wake list read is given seconds, not minutes, and is asked again while the engine starts again', () => {
  // place_moves 7593: the Mac app was quit and opened again, and two reads of 300 s each refused the move.
  const listed = JSON.stringify({ wakes: [] });
  const asked = [], slept = [];
  const gone = { status: null, stdout: '', stderr: '', error: new Error('spawnSync trillion ETIMEDOUT') };
  const answers = [gone, gone, gone, { status: 0, stdout: listed, stderr: '' }];
  const run = (command, args, options) => { asked.push(options.timeout); return answers.shift(); };
  assert.deepEqual(standingSwitches('trillion', 'pin', { run, sleep: ms => slept.push(ms) }), []);
  assert.deepEqual(asked, [30_000, 30_000, 30_000, 30_000], 'each read waits 30 s, about twenty times the slowest read measured');
  assert.deepEqual(slept, [15_000, 15_000, 15_000], 'and the next is asked 15 s later');
  const never = () => gone;
  const waited = [];
  assert.throws(() => standingSwitches('trillion', 'pin', { run: never, sleep: ms => waited.push(ms) }), error => /could not be read in 8 reads/.test(error.message));
  assert.ok(waited.reduce((sum, ms) => sum + ms, 0) + 8 * 30_000 >= 300_000, 'a refusal comes only after a whole engine restart could have finished');
});

test('a switch someone switched off during the move is named as switched off, never as fallen, so the move is not put back for it', () => {
  const wake = (id, on) => ({ tool: 'tool:fixture', id, switched_on: on, switch_stands: on, on: { fact: { kind: 'k' } } });
  const standing = ['kept', 'chosen-off', 'fell', 'off-before', 'off-then-on'].map(id => ({ tool: 'tool:fixture', id }));
  const since = 1_000;
  const listed = {
    wakes: [wake('kept', true), wake('chosen-off', false), wake('fell', false), wake('off-before', false), wake('off-then-on', false)],
    switch_history: [
      { tool: 'tool:fixture', id: 'off-before', on: false, by: 'jwt:someone', at_ms: 999 },
      { tool: 'tool:fixture', id: 'chosen-off', on: false, by: 'jwt:a-person', at_ms: 1_500 },
      { tool: 'tool:fixture', id: 'off-then-on', on: false, by: 'jwt:a-person', at_ms: 1_600 },
      { tool: 'tool:fixture', id: 'off-then-on', on: true, by: 'jwt:a-person', at_ms: 1_700 },
      { tool: 'tool:other', id: 'fell', on: false, by: 'jwt:a-person', at_ms: 1_800 },
    ],
  };
  assert.deepEqual(switchesFell(standing, listed, since), {
    fell: [{ tool: 'tool:fixture', wake: 'fell' }, { tool: 'tool:fixture', wake: 'off-before' }, { tool: 'tool:fixture', wake: 'off-then-on' }],
    switched_off: [{ tool: 'tool:fixture', wake: 'chosen-off', by: 'jwt:a-person', at_ms: 1_500 }],
  }, 'only the newest note since the first read counts, and only of the same tool and wake');
  assert.deepEqual(switchesFell(standing, { wakes: listed.wakes }, since).switched_off, [], 'a list with no switch history names no switch as switched off');
});
