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
//   4. Git owns whether edits merge. An unresolved region stays a conflict even when one side's text appears in the
//      other: duplicate lines, moved lines and delete-versus-edit regions do not prove that both edits were preserved.
//      Only Git's clean result is returned. A resolution is an explicit later edit, never an inferred ours/theirs choice.
//   5. These are byte comparisons, not repository operations. Machine and user Git configuration is unnecessary, and
//      the caller's current repository must not supply settings or an external diff program. Both commands run in the
//      operation's own temp folder with Git's documented empty configuration and discovery boundary; no configuration
//      is edited, and inherited repository or command-config selectors do not turn a byte comparison into a repo read.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export type Merged = { ok: true; bytes: Uint8Array } | { ok: false; diff: string };

const hasNul = (bytes: Uint8Array): boolean => bytes.includes(0);

/** Only the supplied bytes and explicit command options govern these repository-independent Git operations. */
const gitEnvironment = (folder: string): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_CONFIG_SYSTEM: devNull,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_COUNT: '0',
  GIT_CONFIG_PARAMETERS: '',
  GIT_DIR: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_CEILING_DIRECTORIES: dirname(folder),
});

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
  const done = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--text', '--no-prefix', '--', from, to], { cwd: folder, env: gitEnvironment(folder), maxBuffer: 1 << 28 });
  if (done.error || (done.status !== 0 && done.status !== 1)) throw gitFailed('diff', done);
  return done.stdout.toString('utf8').split(`base-for-${label}/`).join('base/');
}

/** What each side changed in `path` since the base, as two unified diffs (project first, then upstream). */
export function threeWayDiff(path: string, base: Uint8Array | null, ours: Uint8Array | null, theirs: Uint8Array | null): string {
  return inTempFolder(folder => sideDiff(folder, path, base, ours, 'project') + sideDiff(folder, path, base, theirs, 'upstream'));
}

/** The merge of `ours` (the project) and `theirs` (upstream) from `base`; ok:false with both diffs when Git reports a conflict. */
export function mergeText(ours: Uint8Array, base: Uint8Array, theirs: Uint8Array, path = 'file'): Merged {
  if (hasNul(ours) || hasNul(base) || hasNul(theirs)) return { ok: false, diff: threeWayDiff(path, base, ours, theirs) };
  return inTempFolder(folder => {
    const names = (['ours', 'base', 'theirs'] as const).map((name, index) => {
      const at = join(folder, name);
      writeFileSync(at, [ours, base, theirs][index]);
      return at;
    });
    const done = spawnSync('git', ['merge-file', '-p', ...names], { cwd: folder, env: gitEnvironment(folder), maxBuffer: 1 << 28 });
    if (done.error || done.status === null || done.status < 0 || done.status > 127) throw gitFailed('merge-file', done);
    if (done.status !== 0) {
      // Git's default conflict output brackets every conflict. Apple's git launcher can instead exit 1 before Git
      // starts, so the number alone is not evidence of a conflict. No favor/union option is used by this call.
      const output = done.stdout.toString('utf8');
      if (!/^<<<<<<<(?: |$)/m.test(output) || !/^=======$/m.test(output) || !/^>>>>>>>(?: |$)/m.test(output)) {
        throw gitFailed('merge-file', done);
      }
      return { ok: false, diff: threeWayDiff(path, base, ours, theirs) };
    }
    return { ok: true, bytes: new Uint8Array(done.stdout) };
  });
}


