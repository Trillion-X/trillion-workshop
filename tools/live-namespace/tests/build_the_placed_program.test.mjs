// The Files program follows the Workshop place by itself (do-work/build-the-placed-program.mjs): a place that is a git checkout,
// moved by a commit, and a stand-in cargo that "builds" a program naming the content it was built from.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildThePlaced, foldersOf, placedTree, stateOf, waitForABuild } from '../do-work/build-the-placed-program.mjs';

/** A computer of its own: a place (a git checkout with tools/live-namespace), the builds' root and a stand-in cargo. */
function computer() {
  const at = mkdtempSync(join(tmpdir(), 'placed-builds-'));
  const folders = foldersOf(join(at, 'live-namespace'));
  const place = join(at, 'place');
  const tool = join(place, 'tools', 'live-namespace');
  mkdirSync(tool, { recursive: true });
  const git = (...args) => {
    const ran = spawnSync('git', ['-C', place, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stderr);
  };
  git('init', '-q');
  const compiled = join(at, 'compiled');
  // A source change moves the place: commit it.
  const move = words => {
    writeFileSync(join(tool, 'src.rs'), words);
    git('add', '-A');
    git('commit', '-q', '-m', words);
  };
  // The stand-in cargo copies the tool's source into the "program", so a build says what it was built from.
  const cargo = join(at, 'cargo');
  writeFileSync(cargo, `#!/bin/sh
dir=""; manifest=""
while [ $# -gt 0 ]; do [ "$1" = "--target-dir" ] && dir="$2"; [ "$1" = "--manifest-path" ] && manifest="$2"; shift; done
mkdir -p "$dir/release"
cp "$(dirname "$manifest")/src.rs" "$dir/release/live-namespace"
echo 1 >> ${JSON.stringify(compiled)}
`, { mode: 0o755 });
  const builds = () => existsSync(compiled) ? readFileSync(compiled, 'utf8').trim().split('\n').length : 0;
  const run = () => buildThePlaced({ place, cargo, folders });
  const program = () => readFileSync(join(folders.current, 'live-namespace'), 'utf8');
  return { folders, place, move, builds, run, program };
}

test('a moved place is built once, kept under its tree, and current moves to it only when it is ready', async () => {
  const here = computer();
  here.move('one');
  // No build yet: nothing serves, and the place is ahead.
  assert.deepEqual(Object.values(stateOf({ folders: here.folders, place: here.place })).slice(2), [false, false]);
  const first = await here.run();
  assert.equal(first.built, true);
  assert.equal(first.tree, placedTree(here.place));
  assert.equal(readlinkSync(here.folders.current), join(here.folders.builds, first.tree));
  assert.equal(here.program(), 'one');
  assert.ok(stateOf({ folders: here.folders, place: here.place }).follows);
  // Nothing moved: no build.
  assert.equal((await here.run()).built, false);
  assert.equal(here.builds(), 1);

  // The place moves: the build before still serves (current names it) until the next one is ready.
  here.move('two');
  const between = stateOf({ folders: here.folders, place: here.place });
  assert.deepEqual([between.follows, between.serves, between.current], [false, true, first.tree]);
  assert.equal(here.program(), 'one');
  const second = await here.run();
  assert.equal(here.program(), 'two');
  // Kept: the current build and the one before it; the oldest goes after the next move.
  here.move('three');
  const third = await here.run();
  assert.deepEqual(readdirSync(here.folders.builds).filter(name => /^[0-9a-f]{40}$/.test(name)).sort(), [second.tree, third.tree].sort());
  assert.equal(here.builds(), 3);
  assert.ok(await waitForABuild({ folders: here.folders, most: 2000 }));
});

test('a change outside tools/live-namespace builds nothing; a place with none is refused', async () => {
  const here = computer();
  here.move('one');
  await here.run();
  writeFileSync(join(here.place, 'other.txt'), 'x');
  spawnSync('git', ['-C', here.place, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'x']);
  spawnSync('git', ['-C', here.place, 'add', 'other.txt']);
  spawnSync('git', ['-C', here.place, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'other']);
  assert.equal((await here.run()).built, false);
  assert.equal(here.builds(), 1);
  await assert.rejects(buildThePlaced({ place: null, folders: here.folders }), /names no Workshop place/);
  // No build and no builder at work: waiting ends at once with no program.
  const empty = foldersOf(join(mkdtempSync(join(tmpdir(), 'placed-none-')), 'live-namespace'));
  assert.equal(await waitForABuild({ folders: empty, most: 3000, settle: 100 }), false);
});

test('the builder runs as a program when it is started through a linked folder, as the place can be', async () => {
  const { symlinkSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const tool = dirname(dirname(fileURLToPath(import.meta.url)));
  const linked = join(mkdtempSync(join(tmpdir(), 'linked-place-')), 'tool');
  symlinkSync(tool, linked);
  // A home with no place: the program says why and exits 1; a module that did not run as the program exits 0 and says nothing.
  const home = mkdtempSync(join(tmpdir(), 'no-place-'));
  const run = spawnSync(process.execPath, [join(linked, 'do-work', 'build-the-placed-program.mjs')], { env: { ...process.env, HOME: home }, timeout: 20000 });
  assert.equal(run.status, 1, 'stdout: ' + run.stdout + ' stderr: ' + run.stderr);
  assert.match(String(run.stderr), /build-the-placed-program:/);
});
