// tools/start-a-computer/test/move-a-workshop-place.test.mjs
//
// A Workshop place moves by keeping a new commit's own folder, never by changing the folder the engine reads. On a made-up
// person's computer (a home folder of its own, a real git repository with three commits, and an engine command that answers
// tools:place as the engine does: the commit the kept folder is at, sealed, and the place kept before on a move), each move lays
// the commit out as a linked checkout, keeps it, moves the repository's own checkout, and removes the linked checkouts that are
// neither the new place nor the one kept before; an answer that names no place before removes none. The folder the engine read
// before is never written. A commit the engine does not name, an unsealed keeping and a commit folder with changes are each
// refused.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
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

function computer() {
  const base = realpathSync(tempFolder(join(tmpdir(), 'move-place-')));
  const home = join(base, 'home'), bin = join(base, 'bin'), repo = join(home, '.places/workshop');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'engine-cli'), ENGINE);
  chmodSync(join(bin, 'engine-cli'), 0o755);
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.test');
  git('config', 'user.name', 'test');
  const commits = ['one', 'two', 'three'].map(says => {
    mkdirSync(join(repo, 'tools/say'), { recursive: true });
    writeFileSync(join(repo, 'tools/say/says.txt'), `${says}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', says);
    return git('rev-parse', 'HEAD');
  });
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, ENGINE_STATE: join(base, 'engine.json') };
  const run = (commit, mode) => {
    try {
      return { summary: JSON.parse(execFileSync('node', [PROGRAM, '--command', 'engine-cli', '--pin', 'test-pin', '--commit', commit, '--checkout', repo, '--move-variable', 'PLACE_PIN_MOVE',
        '--into', '.places/workshop-commits'], { encoding: 'utf8', env: { ...env, ENGINE_MODE: mode ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] })) };
    } catch (error) {
      return { status: error.status, stderr: String(error.stderr) };
    }
  };
  const folder = commit => join(home, '.places/workshop-commits', commit);
  const calls = () => readFileSync(`${env.ENGINE_STATE}.calls`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { home, repo, git, commits, run, folder, calls };
}

test('each move keeps a new commit folder, and only the new and the one kept before stay', () => {
  const { repo, git, commits, run, folder, calls } = computer();
  const [one, two, three] = commits;
  const first = run(one).summary;
  assert.deepEqual(first.place, { home: `.places/workshop-commits/${one}` });
  assert.equal(first.kept.commit, one);
  assert.equal(first.kept.approvals_kept, undefined, 'the summary leaves the held names out');
  assert.equal(readFileSync(join(folder(one), 'tools/say/says.txt'), 'utf8'), 'one\n');
  assert.equal(git('rev-parse', 'HEAD'), one, "the repository's own checkout follows");
  const second = run(two).summary;
  assert.deepEqual(second.kept.before.place, first.place);
  assert.deepEqual(second.removed, []);
  assert.equal(readFileSync(join(folder(one), 'tools/say/says.txt'), 'utf8'), 'one\n', 'the folder the engine read before is never written');
  const third = run(three).summary;
  assert.deepEqual(third.removed, [folder(one)], 'the folder neither kept now nor kept before goes');
  assert.ok(!existsSync(folder(one)) && existsSync(folder(two)) && existsSync(folder(three)));
  assert.equal(git('rev-parse', 'HEAD'), three);
  assert.deepEqual(calls().map(call => call.place.home.split('/').pop()), [one, two, three]);
  assert.ok(calls().every(call => call.source === 'workshop' && call.packages === 'tools'));
  // An engine that names no place before (one older than \`before\`): nothing goes.
  const older = run(one, 'no-before').summary;
  assert.deepEqual(older.removed, []);
  assert.ok(existsSync(folder(two)) && existsSync(folder(three)));
  // Moving back to a commit whose folder is there whole keeps it again without laying it out again.
  const back = run(two).summary;
  assert.equal(back.kept.commit, two);
  assert.deepEqual(back.removed, [folder(three)], 'kept now: two; kept before: one');
  assert.ok(existsSync(repo));
});

test('a keeping that names another commit, an unsealed keeping and a commit folder with changes are refused', () => {
  const { commits, run, folder } = computer();
  const [one, two, three] = commits;
  assert.equal(run(one).summary.kept.commit, one);
  const other = run(two, 'other-commit');
  assert.equal(other.status, 1);
  assert.match(other.stderr, /the engine kept commit f{40}, not /);
  const unsealed = run(two, 'unsealed');
  assert.equal(unsealed.status, 1);
  assert.match(unsealed.stderr, /unsealed, so it holds no value/);
  writeFileSync(join(folder(two), 'tools/say/says.txt'), 'changed\n');
  const changed = run(two);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /has changes and is not one commit's folder/);
  assert.equal(run(three).summary.kept.commit, three);
});

test('the arguments are one way to make the folder and a commit id', () => {
  const { run } = computer();
  for (const [argv, words] of [
    [['--pin', 'p', '--commit', 'a'.repeat(40), '--at', '/x'], /--command names the engine command/],
    [['--command', 'c', '--pin', 'p', '--commit', 'abc', '--at', '/x'], /one 40-hex commit id/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40)], /give --at COMMIT_FOLDER, or --checkout/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40), '--at', '/x', '--checkout', '/r', '--into', 'f'], /give --at COMMIT_FOLDER, or --checkout/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40), '--at', 'relative'], /one absolute folder/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40), '--checkout', '/r', '--into', '../out'], /relative to the home folder/],
    [['--command', 'c', '--commit', 'a'.repeat(40), '--at', '/x'], /--pin names the computer/],
    [['--command', 'c', '--pin', 'p', '--commit', 'a'.repeat(40), '--checkout', '/r', '--into', 'f'], /--move-variable names the variable/],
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
  assert.ok(run);
});
