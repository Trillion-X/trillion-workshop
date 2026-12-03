#!/usr/bin/env node
/**
 * live-namespace/do-work/build-the-placed-program.mjs
 * Purpose
 *   The Files program every reader on this computer runs (`~/.local/share/live-namespace/current/live-namespace`) follows the
 *   Workshop place by itself. When the place's tools/live-namespace changes (its tree identity: the git tree of that folder at
 *   the place's checked-out commit), this builds it once, keeps the build under that identity
 *   (`~/.local/share/live-namespace/builds/<tree>/live-namespace`), and only then moves `current` to it, in one step. The build
 *   `current` named before keeps serving until then, and a reader that started on it keeps it.
 * Why (Dec 2 2026)
 *   Every move of the place needed a person to build the program by hand (12:20 PM CST) and to time the move for a moment with no
 *   render under way.
 * Who starts it
 *   A Files stream, when it starts and the current build is not the place's (files-stream.mjs `followThePlace`), starts it on its
 *   own and goes on with the current build; a computer with no build yet waits for it. It runs as its own program too
 *   (`node build-the-placed-program.mjs`), which is what a wake on the place's change runs.
 * Invariants
 *   - The place is the folder ~/.config/workshop/place names (one line, written by the pin owner where it places the Workshop).
 *   - One build at a time on a computer (`builds/.building` names the builder's process; a lock whose process ended is taken).
 *   - `current` moves only to a build of the tree that is placed when the build ends; a place that moved during the build is
 *     built again.
 *   - Kept: the current build and the one before it (a reader started on it may still run); older builds are removed.
 *   - Cargo's target folder (`placed`) is kept between builds, so a build compiles only what changed.
 *   - The stream and the program agree by `streamVersion` alone (src/serve/reads.json `least_stream_version`): the build that
 *     serves while the next one builds takes any stream at or above its least version.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

/** The file that names this computer's Workshop place. */
export const placeFile = join(homedir(), '.config', 'workshop', 'place');

/** The folders of this computer's Files program builds. */
export function foldersOf(root = join(homedir(), '.local', 'share', 'live-namespace')) {
  return { root, builds: join(root, 'builds'), current: join(root, 'current'), target: join(root, 'placed'),
    lock: join(root, 'builds', '.building'), log: join(root, 'builds', 'build.log') };
}

/** This computer's Workshop place, or null when it names none. */
export function placedWorkshop(file = placeFile) {
  let named;
  try { named = readFileSync(file, 'utf8').trim(); } catch { return null; }
  return named.startsWith('/') ? named : null;
}

/** The tree identity of the place's tools/live-namespace at its checked-out commit; null when it can not be read. */
export function placedTree(place = placedWorkshop(), git = 'git') {
  if (!place) return null;
  const ran = spawnSync(git, ['-C', place, 'rev-parse', 'HEAD:tools/live-namespace'], { encoding: 'utf8', timeout: 30_000 });
  const tree = ran.status === 0 ? ran.stdout.trim() : '';
  return /^[0-9a-f]{40,64}$/.test(tree) ? tree : null;
}

/** The tree the current build was built from (the name of the build folder `current` names), or null. */
export function currentTree(folders = foldersOf()) {
  let target;
  try { target = readlinkSync(folders.current); } catch { return null; }
  const tree = basename(target);
  return /^[0-9a-f]{40,64}$/.test(tree) && existsSync(join(folders.builds, tree, 'live-namespace')) ? tree : null;
}

/** What is placed, what is current, and whether a program is there to serve now. */
export function stateOf({ folders = foldersOf(), place = placedWorkshop(), git = 'git' } = {}) {
  const placed = placedTree(place, git);
  const current = currentTree(folders);
  return { placed, current, follows: Boolean(placed) && placed === current, serves: existsSync(join(folders.current, 'live-namespace')) };
}

/** Whether a build is under way: the lock names a process that is still running. */
export function building(folders = foldersOf()) {
  let pid;
  try { pid = Number(readFileSync(folders.lock, 'utf8')); } catch { return false; }
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** Take the one-build lock, or null when another living builder holds it. */
function takeLock(folders) {
  mkdirSync(folders.builds, { recursive: true, mode: 0o700 });
  for (let tries = 0; tries < 2; tries++) {
    try {
      const held = openSync(folders.lock, 'wx', 0o600);
      writeFileSync(held, String(process.pid));
      closeSync(held);
      return () => { try { unlinkSync(folders.lock); } catch { /* already gone */ } };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (building(folders)) return null;
      // A builder that ended without letting go: its lock is taken over.
      try { unlinkSync(folders.lock); } catch { /* another took it first */ }
    }
  }
  return null;
}

/** Run cargo for the place's tools/live-namespace; its words go to the build log. */
function compile({ place, cargo, folders }) {
  const log = openSync(folders.log, 'a', 0o600);
  try {
    writeFileSync(log, '\n' + new Date().toISOString() + ' build of ' + place + '\n');
    const ran = spawnSync(cargo, ['build', '--release', '--manifest-path', join(place, 'tools', 'live-namespace', 'Cargo.toml'),
      '--target-dir', folders.target], { stdio: ['ignore', log, log] });
    if (ran.status !== 0) throw new Error('the placed program did not build (exit ' + ran.status + '); see ' + folders.log);
  } finally {
    closeSync(log);
  }
  return join(folders.target, 'release', 'live-namespace');
}

/** Move `current` to `build` in one step (a new link renamed over the old one). */
function switchCurrent(folders, build) {
  const next = folders.current + '.next-' + process.pid;
  try { unlinkSync(next); } catch { /* none left */ }
  symlinkSync(build, next);
  renameSync(next, folders.current);
}

/** Keep the builds named in `keep`; remove the others. */
function prune(folders, keep) {
  for (const name of readdirSync(folders.builds)) {
    if (!/^[0-9a-f]{40,64}$/.test(name) || keep.includes(name)) continue;
    rmSync(join(folders.builds, name), { recursive: true, force: true });
  }
}

/**
 * Build the place's tools/live-namespace when the current build is not of its tree, keep it under that tree and move `current`
 * to it. Answers `{ built, tree }` (`built` false when the current build already was the place's), or `{ built: false, busy:
 * true }` when another builder is at work.
 */
export async function buildThePlaced({ place = placedWorkshop(), cargo = 'cargo', git = 'git', folders = foldersOf() } = {}) {
  if (!place) throw new Error('this computer names no Workshop place (' + placeFile + ')');
  const release = takeLock(folders);
  if (!release) return { built: false, busy: true };
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const before = stateOf({ folders, place, git });
      if (!before.placed) throw new Error('the place ' + place + ' has no tools/live-namespace at its checked-out commit');
      if (before.follows) return { built: false, tree: before.current };
      const made = compile({ place, cargo, folders });
      // The place moved while it built: build what is placed now.
      if (placedTree(place, git) !== before.placed) continue;
      const build = join(folders.builds, before.placed);
      const partial = build + '.partial-' + process.pid;
      rmSync(partial, { recursive: true, force: true });
      mkdirSync(partial, { recursive: true, mode: 0o755 });
      copyFileSync(made, join(partial, 'live-namespace'));
      rmSync(build, { recursive: true, force: true });
      renameSync(partial, build);
      const previous = before.current;
      switchCurrent(folders, build);
      prune(folders, [before.placed, previous].filter(Boolean));
      return { built: true, tree: before.placed };
    }
    throw new Error('the place kept moving while its program was built');
  } finally {
    release();
  }
}

/** Start a builder on its own when the current build is not the place's and none is at work; answers the state. */
export function startBuildIfMoved({ folders = foldersOf(), program = fileURLToPath(import.meta.url) } = {}) {
  const now = stateOf({ folders });
  if (now.placed && !now.follows && !building(folders)) {
    mkdirSync(folders.builds, { recursive: true, mode: 0o700 });
    spawn(process.execPath, [program], { detached: true, stdio: 'ignore' }).unref();
  }
  return now;
}

/** Wait, up to `most` milliseconds, until a program is there to serve. False when no builder is at work and still none is (the
 *  build failed: its log says why), or the wait ran out. */
export async function waitForABuild({ folders = foldersOf(), most = 20 * 60_000, settle = 2000 } = {}) {
  const until = Date.now() + most;
  const started = Date.now();
  while (Date.now() < until) {
    if (existsSync(join(folders.current, 'live-namespace'))) return true;
    // A builder just started may not hold its lock yet.
    if (!building(folders) && Date.now() - started > settle) return false;
    await delay(500);
  }
  return false;
}

/** Wait, up to `most` milliseconds, while a build is under way; true when none is (any more). */
export async function waitWhileBuilding({ folders = foldersOf(), most = 20 * 60_000 } = {}) {
  const until = Date.now() + most;
  while (building(folders)) {
    if (Date.now() > until) return false;
    await delay(500);
  }
  return true;
}

// Run as a program when the file node was asked to run is this one, compared by real paths: started through the place, which
// can be a link to a tree, the two paths name one file differently, and a comparison of the strings did nothing (Dec 2 2026,
// 7:28 PM CST, as files-stream.mjs).
const isProgram = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isProgram()) {
  buildThePlaced().then(result => console.log(JSON.stringify(result)), error => {
    console.error('build-the-placed-program: ' + error.message);
    process.exit(1);
  });
}
