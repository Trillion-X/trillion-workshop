// tools/merge-changes-from-branches/read-data/merge-text.ts
//
// PURPOSE
//   The three-way text merge of one file changed on both sides, done by its real owner, git: `git merge-file -p ours base
//   theirs` over three files in a temp folder of this run's own. And the unified diff a refusal carries: what each side
//   changed from the base, written by `git diff --no-index` (the diff people read).
//
// NON-NEGOTIABLE INVARIANTS
//   1. git merge-file answers 0 for a clean merge, 1..127 for conflicts, and a negative error (255 as a process status).
//      A failed start, signal, fatal status, or launcher failure without conflict output is an operational error, never
//      evidence that the person's edits conflict. Its stderr is retained. Conflicted stdout is never returned or written.
//   2. A file holding a NUL byte on any side is binary: it is never merged, only refused with a diff.
//   3. The temp folder is made under the process's temp folder and removed before the answer returns.
//   4. A change one side already holds is not a conflict. Where git's merge stops on a region (read from its diff3 output),
//      the region is settled when every change the base-to-theirs edit makes there already appears in ours (ours is taken),
//      or every change base-to-ours makes already appears in theirs (theirs is taken): one side made the other's change and
//      more beside it, on neighbouring lines (Dec 4 2026: a sync stopped on a file whose source already held the copy's
//      change). A change appears in a side when the lines it writes stand there in the same order (the other side's own
//      lines may stand between them: it added lines inside the block) and the lines it removes stand there no more often
//      than in the side that removed them. Only a real disagreement, where each side changed the same
//      lines differently, stays a conflict.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export type Merged = { ok: true; bytes: Uint8Array } | { ok: false; diff: string };

const hasNul = (bytes: Uint8Array): boolean => bytes.includes(0);

/** Keep the program's actual failure visible; a missing or refused Git must not manufacture an editing conflict. */
function gitFailed(command: string, done: SpawnSyncReturns<Buffer>): Error {
  if (done.error) return done.error;
  const ended = done.signal ? `signal ${done.signal}` : `exit ${done.status}`;
  const why = done.stderr?.toString('utf8').trim();
  return new Error(`git ${command} failed (${ended})${why ? `: ${why}` : ''}`);
}

/** Runs `work` in a fresh temp folder that is removed afterwards. */
function inTempFolder<T>(work: (folder: string) => T): T {
  const folder = mkdtempSync(join(tmpdir(), 'merge-changes-'));
  try { return work(folder); } finally { rmSync(folder, { recursive: true, force: true }); }
}

/** The unified diff of one side against the base, labelled base/ and side/; an absent file is diffed against /dev/null. */
function sideDiff(folder: string, path: string, base: Uint8Array | null, side: Uint8Array | null, label: 'project' | 'upstream'): string {
  // Each version is written under a folder named for its side, and diffed from inside the temp folder, so the diff names
  // base/PATH and project/PATH (or upstream/PATH), never a temp path.
  const write = (top: string, bytes: Uint8Array | null): string => {
    if (bytes === null) return '/dev/null';
    const at = join(folder, top, ...path.split('/'));
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, bytes);
    return `${top}/${path}`;
  };
  const from = write(`base-for-${label}`, base);
  const to = write(label, side);
  const done = spawnSync('git', ['diff', '--no-index', '--no-color', '--text', '--no-prefix', '--', from, to], { cwd: folder, maxBuffer: 1 << 28 });
  if (done.error || (done.status !== 0 && done.status !== 1)) throw gitFailed('diff', done);
  return done.stdout.toString('utf8').split(`base-for-${label}/`).join('base/');
}

/** What each side changed in `path` since the base, as two unified diffs (project first, then upstream). */
export function threeWayDiff(path: string, base: Uint8Array | null, ours: Uint8Array | null, theirs: Uint8Array | null): string {
  return inTempFolder(folder => sideDiff(folder, path, base, ours, 'project') + sideDiff(folder, path, base, theirs, 'upstream'));
}

type Hunk = { removed: string[]; written: string[] };

/** The hunks that make `to` from `from`, by their longest common run of lines: each a block of lines removed and the block
 *  written in its place. */
export function hunksOf(from: string[], to: string[]): Hunk[] {
  const longest: number[][] = Array.from({ length: from.length + 1 }, () => new Array<number>(to.length + 1).fill(0));
  for (let a = from.length - 1; a >= 0; a -= 1) {
    for (let b = to.length - 1; b >= 0; b -= 1) {
      longest[a][b] = from[a] === to[b] ? longest[a + 1][b + 1] + 1 : Math.max(longest[a + 1][b], longest[a][b + 1]);
    }
  }
  const hunks: Hunk[] = [];
  let open: Hunk | null = null;
  let a = 0;
  let b = 0;
  while (a < from.length || b < to.length) {
    if (a < from.length && b < to.length && from[a] === to[b]) {
      if (open) { hunks.push(open); open = null; }
      a += 1; b += 1;
    } else if (b < to.length && (a === from.length || longest[a][b + 1] >= longest[a + 1][b])) {
      (open ??= { removed: [], written: [] }).written.push(to[b]); b += 1;
    } else {
      (open ??= { removed: [], written: [] }).removed.push(from[a]); a += 1;
    }
  }
  if (open) hunks.push(open);
  return hunks;
}

/** How often `block` stands in `lines` as consecutive lines. */
function timesIn(lines: string[], block: string[]): number {
  let times = 0;
  for (let at = 0; at + block.length <= lines.length; at += 1) {
    if (block.every((line, index) => lines[at + index] === line)) times += 1;
  }
  return times;
}

/** Whether `block` stands in `lines` in its own order, other lines allowed between. */
function inOrder(lines: string[], block: string[]): boolean {
  let at = 0;
  for (const line of lines) if (at < block.length && line === block[at]) at += 1;
  return at === block.length;
}

/** Whether every change that makes `changed` from `base` already appears in `other` (invariant 4). */
export function changeAppearsIn(base: string[], changed: string[], other: string[]): boolean {
  return hunksOf(base, changed).every(({ removed, written }) =>
    (!written.length || inOrder(other, written))
    && (!removed.length || timesIn(other, removed) <= timesIn(changed, removed)));
}

/** git's diff3 output with long markers, each conflict region settled by invariant 4; null when one is a real disagreement
 *  or the markers cannot be read. */
function settled(diff3: string, marker: string): string | null {
  const lines = diff3.split('\n');
  const out: string[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    if (!lines[at].startsWith(`${'<'.repeat(marker.length)} `)) { out.push(lines[at]); continue; }
    const parts: string[][] = [[], [], []];
    let part = 0;
    for (at += 1; at < lines.length; at += 1) {
      const line = lines[at];
      if (part === 0 && line.startsWith(`${'|'.repeat(marker.length)} `)) { part = 1; continue; }
      if (part === 1 && line === '='.repeat(marker.length)) { part = 2; continue; }
      if (part === 2 && line.startsWith(`${'>'.repeat(marker.length)} `)) break;
      parts[part].push(line);
    }
    if (part !== 2 || at === lines.length) return null;
    const [ours, base, theirs] = parts;
    if (changeAppearsIn(base, theirs, ours)) out.push(...ours);
    else if (changeAppearsIn(base, ours, theirs)) out.push(...theirs);
    else return null;
  }
  return out.join('\n');
}

/** The merge of `ours` (the project) and `theirs` (upstream) from `base`; ok:false with the diff when git does not merge it
 *  cleanly and invariant 4 does not settle every region it stops on. */
export function mergeText(ours: Uint8Array, base: Uint8Array, theirs: Uint8Array, path = 'file'): Merged {
  if (hasNul(ours) || hasNul(base) || hasNul(theirs)) return { ok: false, diff: threeWayDiff(path, base, ours, theirs) };
  return inTempFolder(folder => {
    const names = (['ours', 'base', 'theirs'] as const).map((name, index) => {
      const at = join(folder, name);
      writeFileSync(at, [ours, base, theirs][index]);
      return at;
    });
    const done = spawnSync('git', ['merge-file', '-p', ...names], { maxBuffer: 1 << 28 });
    if (done.error || done.status === null || done.status < 0 || done.status > 127) throw gitFailed('merge-file', done);
    if (done.status !== 0) {
      // Git's default conflict output brackets every conflict. Apple's git launcher can instead exit 1 before Git
      // starts, so the number alone is not evidence of a conflict. No favor/union option is used by this call.
      const output = done.stdout.toString('utf8');
      if (!/^<<<<<<<(?: |$)/m.test(output) || !/^=======$/m.test(output) || !/^>>>>>>>(?: |$)/m.test(output)) {
        throw gitFailed('merge-file', done);
      }
      // Markers longer than any line a file is likely to hold, so a file's own marker-like lines are never read as git's.
      const marker = '<'.repeat(41);
      const regions = spawnSync('git', ['merge-file', '-p', '--diff3', `--marker-size=${marker.length}`, ...names], { maxBuffer: 1 << 28 });
      if (regions.error || regions.status === null || regions.status < 0 || regions.status > 127) throw gitFailed('merge-file', regions);
      const text = regions.status > 0 ? settled(regions.stdout.toString('utf8'), marker) : null;
      if (text !== null) return { ok: true, bytes: new Uint8Array(Buffer.from(text, 'utf8')) };
      return { ok: false, diff: threeWayDiff(path, base, ours, theirs) };
    }
    return { ok: true, bytes: new Uint8Array(done.stdout) };
  });
}

