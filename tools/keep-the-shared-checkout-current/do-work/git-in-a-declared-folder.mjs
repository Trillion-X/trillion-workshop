// tools/keep-the-shared-checkout-current/do-work/git-in-a-declared-folder.mjs
//
// The one way a Workshop tool runs git in a folder the person granted (its change-a-folder or read-a-folder folder):
// the environment is cleaned of inherited GIT_* repository variables, a refusal state is read, paths are classified by
// blob id, and nothing here writes a file. Keep-the-shared-checkout-current and keep-package-files-current both use it.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

const RECENT_MS = 120_000;

export const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') || key.includes('SSH')));

// How long a call waits for another git process's index.lock before it fails: a shared checkout has editors, hooks and
// lanes running short git commands all the time, and a pass writes hundreds of paths one by one (Dec 4 2026, 12:40 PM
// CST: two passes in a row died at the first collision, half moved, and the checkout stayed behind).
const LOCK_WAIT_MS = 30_000;
// How long one git call may run before it is stopped and the pass ends with an error that names it (Dec 9 2026: one `git add` held a
// pass for 19 minutes, and every later pass waited behind it).
export const GIT_CALL_LIMIT_MS = 1_200_000;
// How long a whole pass may run (Dec 9 2026: a pass that started at 3:49 PM sat at 0% CPU for 70 minutes and every later pass waited
// behind it). The clock starts when keepCurrent starts; every git call after that is given no more than the time left, and a call
// made after the limit throws PassLimitReached, which keepCurrent turns into a pass that ended with the outcome 'stopped'.
export const PASS_LIMIT_MS = 600_000;
export class PassLimitReached extends Error {}
let passEndsAt = null;
export const startPassClock = (limitMs = PASS_LIMIT_MS) => {
  passEndsAt = Date.now() + limitMs;
};
export const stopPassClock = () => {
  passEndsAt = null;
};
// The time one call may take: its own limit, or what is left of the pass when that is less.
export function callLimitMs(timeoutMs) {
  if (passEndsAt === null) return timeoutMs;
  const left = passEndsAt - Date.now();
  if (left <= 0) throw new PassLimitReached(`the pass limit of ${PASS_LIMIT_MS / 1000} s passed`);
  return Math.min(timeoutMs, left);
}
const LOCK_RETRY_MS = 200;
const lockHeld = (stderr) => /index\.lock': File exists/.test(stderr);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Runs git in the folder with stdin closed (no pipe a child can exit under). A call that finds another git process's
// index.lock waits and asks again, for at most LOCK_WAIT_MS. A failure throws with the arguments and git's own stderr,
// so the pass's `why` names the call that failed and the words git gave.
export function git(root, args, { env = {}, timeoutMs = GIT_CALL_LIMIT_MS } = {}) {
  const started = Date.now();
  const spawn = () => spawnSync('git', ['-C', root, ...args], { env: { ...BASE_ENV, ...env }, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'], timeout: callLimitMs(timeoutMs) });
  let run = spawn();
  while (run.status !== 0 && lockHeld(run.stderr || '') && Date.now() - started < LOCK_WAIT_MS) {
    pause(LOCK_RETRY_MS);
    run = spawn();
  }
  if (run.error?.code === 'ETIMEDOUT') {
    callLimitMs(timeoutMs);
    throw new Error(`git ${args.join(' ')} timed out after ${Math.round(timeoutMs / 1000)} s and was stopped`);
  }
  if (run.error || run.status !== 0) {
    const stderr = (run.stderr || run.error?.message || '').trim();
    throw new Error(`git ${args.join(' ')} failed (status ${run.status ?? run.signal}): ${stderr}`);
  }
  return run.stdout;
}

// Returns null instead of throwing: a missing ref, a detached HEAD or a failed command is an answer here.
export function gitOrNull(root, args, options) {
  try {
    return git(root, args, options);
  } catch (error) {
    if (error instanceof PassLimitReached) throw error;
    return null;
  }
}

// path -> blob id of every file in a commit (directories and submodules are not files here).
export function blobsAt(root, rev) {
  const blobs = new Map();
  for (const entry of git(root, ['ls-tree', '-r', '-z', rev]).split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [, type, oid] = entry.slice(0, tab).split(' ');
    if (type === 'blob') blobs.set(entry.slice(tab + 1), oid);
  }
  return blobs;
}

// Blob ids of regular files, in order, by path argument in chunks (no stdin). A file git cannot read, or one that vanished,
// is 'unreadable' and is kept by the pass; the rest of its chunk is hashed one file at a time.
function hashRegularFiles(root, paths) {
  const oids = [];
  for (let i = 0; i < paths.length; i += 200) {
    const chunk = paths.slice(i, i + 200);
    try {
      oids.push(...git(root, ['hash-object', '--no-filters', '--', ...chunk]).trim().split('\n'));
    } catch {
      oids.push(...chunk.map((p) => gitOrNull(root, ['hash-object', '--no-filters', '--', p])?.trim() ?? 'unreadable'));
    }
  }
  return oids;
}

// The git blob id of a symbolic link's target text, computed here (no git call, no pipe).
function linkBlobId(target) {
  const body = Buffer.from(target);
  return createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body])).digest('hex');
}

// Blob ids of the bytes on disk, hashed as they are (no clean filters). A symlink is hashed as its target text. `cached` is
// what an earlier pass learned, path -> [size, modification time in ms, blob id]: a file whose size and time are the same, and
// whose time is older than the cache itself by more than a clock tick, keeps its blob id and is not read again. Each entry
// answers {oid, recent, size, mtimeMs} so the caller can keep the cache for the next pass.
export function workingState(root, paths, now, cached = new Map()) {
  const state = new Map();
  const regular = [];
  for (const p of paths) {
    const full = join(root, p);
    let info;
    try {
      info = lstatSync(full);
    } catch {
      state.set(p, { oid: null, recent: false });
      continue;
    }
    const recent = now.getTime() - info.mtimeMs < RECENT_MS;
    if (info.isFile()) {
      const before = cached.get(p);
      if (before && before[0] === info.size && before[1] === info.mtimeMs && !recent) {
        state.set(p, { oid: before[2], recent, size: info.size, mtimeMs: info.mtimeMs });
        continue;
      }
      regular.push(p);
      state.set(p, { oid: null, recent, size: info.size, mtimeMs: info.mtimeMs });
    } else if (info.isSymbolicLink()) {
      state.set(p, { oid: linkBlobId(readlinkSync(full)), recent });
    } else {
      state.set(p, { oid: 'not-a-file', recent });
    }
  }
  if (regular.length) {
    const oids = hashRegularFiles(root, regular);
    regular.forEach((p, i) => state.set(p, { ...state.get(p), oid: oids[i] }));
  }
  return state;
}

export function dirtyPaths(root) {
  const out = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  return out.split('\0').filter(Boolean).map((entry) => entry.slice(3));
}

// The git state that makes a pass refuse (a lock, or a merge, rebase, cherry-pick or revert in progress), or null.
export function refusingState(root) {
  const gitPath = (name) => resolve(root, git(root, ['rev-parse', '--git-path', name]).trim());
  if (existsSync(gitPath('index.lock'))) return '.git/index.lock exists: a git command is running in this checkout';
  const state = ['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply'].find((name) => existsSync(gitPath(name)));
  return state ? `${state} exists: a merge, rebase, cherry-pick or revert is in progress` : null;
}

// The identity a pass commits its rescue refs under.
export const GIT_AUTHOR = { GIT_AUTHOR_NAME: 'keep-the-shared-checkout-current', GIT_AUTHOR_EMAIL: 'keep-current@localhost', GIT_COMMITTER_NAME: 'keep-the-shared-checkout-current', GIT_COMMITTER_EMAIL: 'keep-current@localhost' };

// Adds every readable file to the index `env` names (a private one). A file git cannot read (a permission the sandbox refuses)
// is left out and named in `result.unsaved`; it is never touched. Any other failure stops the pass, since a rescue that misses
// bytes it could have saved is not a rescue.
// The folders under untracked folders that hold a repository of their own (a `.git` entry), as paths from the root. `git add` asks
// each one for its state by starting `git status` in it, one after the other, and a clone with a large history took minutes
// each (Dec 9 2026: four of them kept one pass inside `add -A` for 19 minutes). Their content is another repository's, and
// the working state a rescue saves has no use for it.
export function nestedRepositories(root) {
  const found = [];
  const walk = (folder) => {
    let entries;
    try {
      entries = readdirSync(join(root, folder), { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.name === '.git')) {
      found.push(folder.replace(/\/$/, ''));
      return;
    }
    for (const entry of entries) if (entry.isDirectory()) walk(`${folder}${entry.name}/`);
  };
  git(root, ['ls-files', '-z', '-o', '--directory', '--exclude-standard']).split('\0').filter((path) => path.endsWith('/')).forEach(walk);
  return found;
}

export function addWorkingState(root, env, result) {
  // A file that disappears between git's listing and its read (a build folder being rewritten) stops `git add` with "unable to
  // stat"; that file no longer exists, so the add is run again and the next listing no longer names it.
  const nested = nestedRepositories(root);
  for (let attempt = 1; ; attempt += 1) {
    // diff.ignoreSubmodules=all: an untracked folder that holds a whole repository of its own (a lane's clone left in the
    // checkout) is added as one entry, and by default git then runs `git status` inside it for every pass (702 s of a 719 s
    // pass on Dec 9 2026, four nested Workshop clones); the repository's own state is not what this rescue saves.
    const added = spawnSync('git', ['-C', root, '-c', 'diff.ignoreSubmodules=all', 'add', '-A', '--ignore-errors', '--', '.', ...nested.map((path) => `:(exclude,literal)${path}`)], { env: { ...BASE_ENV, ...env }, encoding: 'utf8', maxBuffer: 1 << 28, timeout: callLimitMs(GIT_CALL_LIMIT_MS) });
    if (added.error?.code === 'ETIMEDOUT') {
      callLimitMs(GIT_CALL_LIMIT_MS);
      throw new Error(`git add -A timed out after ${GIT_CALL_LIMIT_MS / 1000} s and was stopped`);
    }
    if (added.status === 0) return;
    const lines = (added.stderr ?? '').split('\n').filter(Boolean);
    const vanished = lines.length > 0 && lines.every((line) => /^(fatal|error): unable to stat '/.test(line) || line === 'fatal: adding files failed');
    if (vanished && attempt < 4) continue;
    const readFailures = /^error: (open|unable to index file|unable to read)/;
    if (lines.length === 0 || !lines.every((line) => readFailures.test(line) || line === 'fatal: adding files failed')) {
      throw new Error(`git add failed: ${lines.join(' | ')}`);
    }
    result.unsaved = lines.map((line) => line.match(/^error: open\("(.*)"\)/)?.[1]).filter(Boolean);
    return;
  }
}

export const gitPathIn = (root, name) => resolve(root, git(root, ['rev-parse', '--git-path', name]).trim());
