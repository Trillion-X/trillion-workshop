#!/usr/bin/env node
import { realpathSync } from 'node:fs';
// tools/keep-the-shared-checkout-current/do-work/keep-the-shared-checkout-current.mjs
//
// One pass that keeps a shared checkout on origin/main without losing anyone's work. The steps are in the tool's
// README: save the whole working state on a local rescue ref, keep every path someone changed, move HEAD and the
// index to origin/main, write the clean paths from origin, and move the clean paths origin deleted into the repository's git folder.
// Nothing is deleted: a file that cannot be moved stays where it is and is reported.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keepThePlace } from './keep-the-place-at-the-checkout.mjs';
import { BASE_ENV, blobsAt, dirtyPaths, git, gitOrNull, gitPathIn, refusingState, workingState } from './git-in-a-declared-folder.mjs';

const RECENT_MS = 120_000;
const DIFF_GROUP = 20;
// A checkout with few rescue refs prunes them on every pass. With many, judging them all costs minutes (each holds the working
// state it saved: ten thousand paths), so the judging is done at most once an hour and stops after PRUNE_BUDGET_MS, newest first;
// the refs it did not reach wait for the next one. The pass itself then ends inside the 120 s it is given and keeps its state.
const PRUNE_EVERY_FEW_REFS = 25;
const PRUNE_EVERY_MS = 3_600_000;
const PRUNE_BUDGET_MS = 20_000;
const STATE_FILE = 'keep-the-shared-checkout-current.json';
const INDEX_FILE = 'keep-the-shared-checkout-current.index';
const REMOVAL_FILE = 'keep-the-shared-checkout-current.removal.json';
const TIMING_FILE ='keep-the-shared-checkout-current.timing';
const RESCUE_PREFIX = 'refs/rescue/workshop-shared-';
const GIT_AUTHOR = { GIT_AUTHOR_NAME: 'keep-the-shared-checkout-current', GIT_AUTHOR_EMAIL: 'keep-current@localhost', GIT_COMMITTER_NAME: 'keep-the-shared-checkout-current', GIT_COMMITTER_EMAIL: 'keep-current@localhost' };

// Inherited GIT_* variables (an index or a repository a shell exported) would point git at the wrong files.
const pad = (n) => String(n).padStart(2, '0');
const stampFile = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const stampWords = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

function reasonToKeep({ head, origin, work, clash }) {
  const parts = [];
  if (head === null) parts.push('untracked here');
  else if (work === null) parts.push('deleted here');
  else if (origin === null) parts.push('changed here; origin deleted it');
  else if (head !== origin) parts.push('changed here; origin changed it too');
  else parts.push('changed here');
  if (clash) parts.push("origin adds this path too: its version is not written over this file");
  return parts.join('; ');
}

// The newest rescue ref holds this file with these bytes (an untracked file origin deleted is removed only when the
// rescue of this pass saved it first).
function rescueHolds(root, ref, p, oid) {
  return ref !== null && gitOrNull(root, ['rev-parse', '-q', '--verify', `${ref}:${p}`])?.trim() === oid;
}

function readMarker(stateFile) {
  if (!existsSync(stateFile)) return {};
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8')).skipped ?? {};
  } catch {
    return {};
  }
}

// path -> [size, modification time in ms, blob id] of the files the last full pass hashed.
function readHashes(stateFile) {
  if (!existsSync(stateFile)) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(stateFile, 'utf8')).hashes ?? {}));
  } catch {
    return new Map();
  }
}

// When rescue refs were last judged (milliseconds), or 0.
function readPrunedAt(stateFile) {
  if (!existsSync(stateFile)) return 0;
  try {
    return Number(JSON.parse(readFileSync(stateFile, 'utf8')).pruned_at_ms) || 0;
  } catch {
    return 0;
  }
}

// What the last full pass finished with: the HEAD it left and the fingerprint of the working state it left.
function readSeen(stateFile) {
  if (!existsSync(stateFile)) return null;
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8')).seen ?? null;
  } catch {
    return null;
  }
}

// One hash of the working state without reading a file: git status (which paths differ) plus each such path's size and
// modification time. A new edit, a new file, a deleted file or a changed index entry changes it.
function workingFingerprint(root) {
  const hash = createHash('sha256');
  const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  hash.update(status);
  for (const p of status.split('\0').filter(Boolean).map((entry) => entry.slice(3))) {
    try {
      const info = lstatSync(join(root, p));
      hash.update(`${p}\0${info.size}\0${info.mtimeMs}\0`);
    } catch {
      hash.update(`${p}\0-\0`);
    }
  }
  return hash.digest('hex');
}

// Rescue refs, newest first.
// The names carry the pass time, so the newest is the largest name (commit dates tie within a second).
function rescueRefs(root) {
  return git(root, ['for-each-ref', '--sort=-refname', '--format=%(refname)', 'refs/rescue/']).split('\n').filter((ref) => ref.startsWith(RESCUE_PREFIX));
}

// A second pass in the same second gets the next free name (-2, -3 ...), so no pass refuses for a name.
function uniqueRef(root, base) {
  let ref = base;
  for (let n = 2; gitOrNull(root, ['rev-parse', '--verify', '-q', ref]) !== null; n += 1) ref = `${base}-${n}`;
  return ref;
}

// One git process with the given lines on its standard input (the batch forms of diff-tree and rev-list read their work there).
function gitWithInput(root, args, input) {
  const run = spawnSync('git', ['-C', root, ...args], { env: BASE_ENV, encoding: 'utf8', maxBuffer: 1 << 30, input });
  if (run.error || run.status !== 0) throw new Error(`git ${args.join(' ')} failed (status ${run.status ?? run.signal}): ${(run.stderr || run.error?.message || '').trim()}`);
  return run.stdout;
}

// A rescue ref goes only when its commit is origin's own tip plus itself (no commit of its own that origin lacks, so its
// parent is a commit origin's history holds, with every byte that commit's tree has), and every file the working state added
// to that tree is already on origin or in a newer rescue ref that is kept. The newest ref is never removed.
// Removing a ref moves no bytes: git keeps the objects until a gc, and nothing here runs one.
// The refs are judged with a few git processes in all, not two per ref (hundreds of refs at one process each took the whole
// pass's time): `rev-list --parents` over all refs at once gives each ref's own commits, and `diff-tree --stdin` (a group of refs
// per process) gives the blob ids each ref adds to its parent's tree, which is the working state it saved.
function pruneRescueRefs(root, origin, { budgetMs = Infinity } = {}) {
  const deadline = Date.now() + budgetMs;
  const listed = git(root, ['for-each-ref', '--sort=-refname', '--format=%(objecttype) %(objectname) %(refname)', 'refs/rescue/']).split('\n').filter(Boolean)
    .map((line) => line.split(' ')).filter(([type, , ref]) => type === 'commit' && ref.startsWith(RESCUE_PREFIX)).map(([, commit, ref]) => [commit, ref]);
  if (listed.length === 0) return;
  const originCommit = git(root, ['rev-parse', `${origin}^{commit}`]).trim();
  const parents = new Map();
  for (const line of gitWithInput(root, ['rev-list', '--stdin', '--parents'], `${listed.map(([commit]) => commit).join('\n')}\n^${originCommit}\n`).split('\n').filter(Boolean)) {
    const [commit, ...parentIds] = line.split(' ');
    parents.set(commit, parentIds);
  }
  const ownCommits = (commit) => {
    const seen = new Set();
    const queue = [commit];
    while (queue.length) {
      const next = queue.pop();
      if (seen.has(next) || !parents.has(next)) continue;
      seen.add(next);
      queue.push(...parents.get(next));
    }
    return seen.size;
  };
  const known = new Set(blobsAt(root, origin).values());
  // A ref whose HEAD was far behind differs from origin in thousands of paths, so the refs are read and judged a group at a
  // time, newest first (one process per group): no group's answer is kept once its refs are judged.
  for (let from = 0; from < listed.length; from += DIFF_GROUP) {
    if (Date.now() > deadline) return;
    const group = listed.slice(from, from + DIFF_GROUP);
    const added = new Map(group.map(([commit]) => [commit, new Set()]));
    let current = null;
    for (const line of gitWithInput(root, ['diff-tree', '--stdin', '-r', '--no-renames'], `${group.map(([commit]) => commit).join('\n')}\n`).split('\n')) {
      const header = line.match(/^([0-9a-f]{40,64})$/);
      if (header) {
        current = added.get(header[1]) ?? null;
        continue;
      }
      if (!line.startsWith(':')) continue;
      const [meta] = line.slice(1).split('\t');
      const [, newMode, , newOid] = meta.split(' ');
      if ((newMode.startsWith('100') || newMode.startsWith('120')) && !/^0+$/.test(newOid) && current) current.add(newOid);
    }
    group.forEach(([commit, ref], offset) => {
      const blobs = [...added.get(commit)];
      if (from + offset === 0) {
        blobs.forEach((oid) => known.add(oid));
        return;
      }
      const removable = ownCommits(commit) === 1 && blobs.every((oid) => known.has(oid));
      if (removable) git(root, ['update-ref', '-d', ref]);
      else blobs.forEach((oid) => known.add(oid));
    });
  }
}

// Every blob id each path had in origin/main's history (each commit that changed it, both sides), as path -> Map of blob
// id -> a commit whose tree holds that blob at that path (the first one met, newest first). One raw log of the whole
// history: it is fast, and it is read once for every candidate.
function historyVersions(root, rev) {
  const versions = new Map();
  let commit = null;
  for (const line of git(root, ['log', '--raw', '--no-abbrev', '--no-renames', '--format=%H', rev]).split('\n')) {
    if (!line.startsWith(':')) {
      if (line) commit = line;
      continue;
    }
    const tab = line.indexOf('\t');
    const [, , oldOid, newOid] = line.slice(0, tab).split(' ');
    const p = line.slice(tab + 1);
    if (!versions.has(p)) versions.set(p, new Map());
    const known = versions.get(p);
    // The new side's blob is in this commit's tree; the old side's blob is in its parent's, which is not named here, so it is
    // known only when a later (older) commit names it as a new blob.
    if (!/^0+$/.test(newOid) && !known.get(newOid)) known.set(newOid, commit);
    if (!/^0+$/.test(oldOid) && !known.has(oldOid)) known.set(oldOid, null);
  }
  return versions;
}

// A removal entry for one file, in the shape disk-guard's removal list takes: its absolute path, its size, and the
// commit and path in this repository that hold its bytes. disk-guard reads that blob itself and compares it with the file
// before it removes anything; a proof the lister computed would only show the file unchanged.
function removalEntry(root, absolute, relative, oid, commit) {
  const size = Number(git(root, ['cat-file', '-s', oid]).trim());
  return { path: absolute, size, origin: { repo: root, commit, path: relative } };
}

// Adds every readable file to the private index. A file git cannot read (a permission the sandbox refuses) is left out
// and named in `unsaved`; it is never touched, and its path is kept by the classification below. Any other failure stops
// the pass, since a rescue that misses bytes it could have saved is not a rescue.
function addWorkingState(root, env, result) {
  // A file that disappears between git's listing and its read (a build folder being rewritten) stops `git add` with "unable to
  // stat"; that file no longer exists, so the add is run again and the next listing no longer names it.
  for (let attempt = 1; ; attempt += 1) {
    // diff.ignoreSubmodules=all: an untracked folder that holds a whole repository of its own (a lane's clone left in the
    // checkout) is added as one entry, and by default git then runs `git status` inside it for every pass (702 s of a 719 s
    // pass on Dec 9 2026, four nested Workshop clones); the repository's own state is not what this rescue saves.
    const added = spawnSync('git', ['-C', root, '-c', 'diff.ignoreSubmodules=all', 'add', '-A', '--ignore-errors', '--', '.'], { env: { ...BASE_ENV, ...env }, encoding: 'utf8', maxBuffer: 1 << 28 });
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

// The whole pass. Refusals and a moved HEAD return before anything in the working tree is written.
export function keepCurrent(root, { now = new Date(), beforeReset = () => {} } = {}) {
  const gitPath = (name) => gitPathIn(root, name);
  // Where a pass spends its time, one line per stage, for the pass in progress or the last one: a pass cut off at its limit leaves
  // the stage it was in as the last line.
  const startedAt = Date.now();
  writeFileSync(gitPath(TIMING_FILE), `${stampWords(now)} pass started\n`);
  const lap = (stage) => appendFileSync(gitPath(TIMING_FILE), `${Date.now() - startedAt} ms: ${stage}\n`);
  const result = { at: stampWords(now), outcome: 'ran', branch: null, head_before: null, head_after: null, origin: null, behind_before: null, behind_after: null, local_commits: [], rescue_ref: null, updated: [], removal_entries: [], unsaved: [], kept: [], skipped: [], why: null };
  const refuse = (why, outcome = 'refused') => ({ ...result, outcome, why });
  const refusal = refusingState(root);
  if (refusal) return refuse(refusal);
  const branch = gitOrNull(root, ['symbolic-ref', '-q', '--short', 'HEAD'])?.trim();
  if (branch !== 'main') return refuse(`HEAD is not on branch main (${branch ?? 'no branch or not a git checkout'})`);
  result.branch = branch;
  // Two cheap reads decide whether the pass has any work: origin's main (one ref read, no fetch) and the working state
  // (git status plus each dirty path's size and time, no file bytes read). When origin's main is the commit HEAD holds, no
  // path waits from an earlier pass, and the working state is the one the last full pass finished with, the pass would
  // fetch, rescue and classify nothing new.
  const remoteMain = gitOrNull(root, ['ls-remote', 'origin', 'refs/heads/main'])?.split('\t')[0]?.trim() ?? null;
  const localHead = git(root, ['rev-parse', 'HEAD']).trim();
  const stateFile = gitPath(STATE_FILE);
  if (remoteMain === localHead && Object.keys(readMarker(stateFile)).length === 0) {
    const seen = readSeen(stateFile);
    if (seen !== null && seen.head === localHead && seen.working === workingFingerprint(root)) {
      return { ...result, outcome: 'current', head_before: localHead, head_after: localHead, origin: remoteMain, behind_before: 0, behind_after: 0 };
    }
  }
  lap('origin read, gate not met');
  if (gitOrNull(root, ['fetch', '-q', 'origin']) === null) return refuse('git fetch origin failed');

  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const origin = git(root, ['rev-parse', 'origin/main']).trim();
  result.head_before = head;
  result.origin = origin;
  result.behind_before = Number(git(root, ['rev-list', '--count', 'HEAD..origin/main']).trim());
  result.local_commits = git(root, ['rev-list', 'origin/main..HEAD']).split('\n').filter(Boolean);

  // Step 1: the whole working state, as a local ref, only when it differs from the newest rescue ref. Working bytes win
  // over the real index. Rescue refs that hold nothing the others and origin lack are removed; the newest is always kept.
  lap('fetched');
  const dirty = dirtyPaths(root);
  const privateIndex = { GIT_INDEX_FILE: gitPath(INDEX_FILE) };
  if (dirty.length || result.local_commits.length) {
    // The private index is kept between passes: `git add -A` makes it mirror the working tree whatever it held, and its stat
    // cache is what lets the next pass skip reading every file that has not changed (ten thousand of them here).
    if (!existsSync(privateIndex.GIT_INDEX_FILE)) copyFileSync(gitPath('index'), privateIndex.GIT_INDEX_FILE);
    addWorkingState(root, privateIndex, result);
    const tree = git(root, ['write-tree'], { env: privateIndex }).trim();
    if (tree !== git(root, ['rev-parse', `${head}^{tree}`]).trim() || result.local_commits.length) {
      const newest = rescueRefs(root)[0] ?? null;
      if (newest !== null && git(root, ['rev-parse', `${newest}^{tree}`]).trim() === tree && gitOrNull(root, ['merge-base', '--is-ancestor', head, newest]) !== null) {
        result.rescue_ref = newest;
      } else {
        const ref = uniqueRef(root, `${RESCUE_PREFIX}${stampFile(now)}`);
        const message = `Rescue of the shared checkout at ${result.at}: its uncommitted and untracked files, and any commits not on origin/main. Local only.`;
        const commit = git(root, ['commit-tree', tree, '-p', head, '-m', message], { env: GIT_AUTHOR }).trim();
        git(root, ['update-ref', ref, commit]);
        result.rescue_ref = ref;
      }
    }
  }
  lap('working state saved as a rescue ref');
  const prunedAt = readPrunedAt(stateFile);
  const prune = rescueRefs(root).length <= PRUNE_EVERY_FEW_REFS || now.getTime() - prunedAt >= PRUNE_EVERY_MS;
  if (prune) pruneRescueRefs(root, origin, { budgetMs: PRUNE_BUDGET_MS });

  lap('rescue refs judged');
  // Step 2: classify every path that differs between HEAD, origin, the disk, or a skipped path from the last pass.
  const headBlobs = blobsAt(root, head);
  const originBlobs = blobsAt(root, origin);
  const marker = readMarker(stateFile);
  const incoming = git(root, ['diff', '--name-only', '--no-renames', '-z', head, origin]).split('\0').filter(Boolean);
  const candidates = [...new Set([...incoming, ...dirty, ...Object.keys(marker)])].sort();
  const disk = workingState(root, candidates, now, readHashes(stateFile));
  lap('files read');
  const versions = historyVersions(root, origin);
  lap('history read');
  const plan = { update: [], removal: [], keep: [], skip: [], marker: {} };
  for (const p of candidates) {
    const headOid = headBlobs.get(p) ?? null;
    const originOid = originBlobs.get(p) ?? null;
    const { oid: work, recent } = disk.get(p);
    if (work === originOid) continue;
    // Clean: the bytes are HEAD's, a skipped pass's, or an older version of this path that origin's history holds (a stale
    // copy left by a reset). Someone's edit is none of these.
    const known = work !== null && (versions.get(p)?.has(work) === true || work === headOid);
    const clean = work === headOid || (work !== null && marker[p] === work) || (headOid !== null && known);
    if (clean && recent) {
      plan.skip.push({ path: p, why: 'edited in the last 120 s; left for the next pass' });
      if (work !== null) plan.marker[p] = work;
    } else if (clean && originOid !== null) {
      plan.update.push({ path: p, was: work });
    } else if (originOid === null && work !== null && versions.get(p)?.has(work) === true && (clean || rescueHolds(root, result.rescue_ref, p, work))) {
      plan.removal.push({ path: p, was: work });
    } else {
      const clash = headOid === null && originOid !== null;
      plan.keep.push({ path: p, why: `${reasonToKeep({ head: headOid, origin: originOid, work, clash })}${recent ? ' (edited in the last 120 s)' : ''}` });
    }
  }
  result.kept.push(...plan.keep.map(({ path, why }) => ({ path, why })));
  result.skipped.push(...plan.skip);

  lap('paths classified');
  // Step 3: HEAD and the index move to origin/main; the working tree is not touched by this step.
  beforeReset();
  if (git(root, ['rev-parse', 'HEAD']).trim() !== head) return refuse('HEAD moved during the pass; nothing was reset, the next pass retries', 'stopped');
  // The git-level guard against destructive ref moves in a shared checkout (the control plane's git-ref-guard) lets this one move through
  // by the name it is given here.
  git(root, ['reset', '-q', '--mixed', 'origin/main'], { env: { REF_MOVER: 'keep-the-shared-checkout-current' } });

  // Step 4: a clean path takes origin's bytes, if it still holds the bytes classified above.
  for (const u of plan.update) {
    const now2 = workingState(root, [u.path], new Date()).get(u.path).oid;
    if (now2 !== u.was) {
      result.kept.push({ path: u.path, why: 'changed while the pass was running' });
      continue;
    }
    git(root, ['checkout', 'origin/main', '--', u.path]);
    result.updated.push(u.path);
  }

  // Step 5: a clean file origin deleted is not removed here: the pass names it with its removal proof, and disk-guard's
  // removal list removes it after reading the proof back. Nothing is moved or deleted by this pass.
  for (const r of plan.removal) {
    const now2 = workingState(root, [r.path], new Date()).get(r.path).oid;
    if (now2 !== r.was) {
      result.kept.push({ path: r.path, why: 'changed while the pass was running' });
      continue;
    }
    const commit = versions.get(r.path)?.get(r.was);
    if (!commit) {
      result.kept.push({ path: r.path, why: 'no commit of origin holds these bytes at this path' });
      continue;
    }
    result.removal_entries.push(removalEntry(root, join(root, r.path), r.path, r.was, commit));
  }
  // disk-guard reads this file for every shared checkout and removes each entry after proving it against origin itself.
  writeFileSync(gitPath(REMOVAL_FILE), `${JSON.stringify(result.removal_entries)}\n`);

  result.head_after = git(root, ['rev-parse', 'HEAD']).trim();
  lap('paths written');
  writeFileSync(stateFile, `${JSON.stringify({ at: result.at, skipped: plan.marker, pruned_at_ms: prune ? now.getTime() : prunedAt, hashes: Object.fromEntries([...disk].filter(([, entry]) => entry.size !== undefined && typeof entry.oid === 'string' && entry.oid !== 'unreadable' && !entry.recent).map(([path, entry]) => [path, [entry.size, entry.mtimeMs, entry.oid]])), seen: { head: result.head_after, working: workingFingerprint(root) } }, null, 2)}\n`);
  result.behind_after = Number(git(root, ['rev-list', '--count', 'HEAD..origin/main']).trim());
  return result;
}

// The value after a flag on the command line, or null.
const argument = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1] ?? null;
};

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const root = argument('--root');
  try {
    if (!root) throw new Error('--root <checkout folder> is required');
    const result = keepCurrent(root);
    // With --keep-place-command (the engine command) and --keep-place-entry (the file of the engine's kept entry for the
    // label), a pass that left the checkout on origin/main keeps the engine's place when nothing unmerged is in it.
    const command = argument('--keep-place-command');
    if (command && (result.outcome === 'ran' || result.outcome === 'current')) {
      try {
        result.place = keepThePlace(root, {
          command, entry: argument('--keep-place-entry'), label: argument('--keep-place-label') ?? undefined,
          packages: argument('--keep-place-packages') ?? undefined, pin: argument('--keep-place-pin'), origin: result.origin,
        });
      } catch (error) {
        // The pass itself is done and reported; a keeping that failed is its own answer, tried again by the next pass.
        result.place = { outcome: 'error', why: error.message };
      }
    }
    // The keeping's answer comes right after the outcome: a launcher that keeps only the first characters of the line still shows it.
    process.stdout.write(`${JSON.stringify(result.place ? { outcome: result.outcome, place: result.place, ...result } : result)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ outcome: 'error', why: error.message })}\n`);
    process.exitCode = 1;
  }
}
