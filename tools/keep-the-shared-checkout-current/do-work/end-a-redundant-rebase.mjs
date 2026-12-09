// tools/keep-the-shared-checkout-current/do-work/end-a-redundant-rebase.mjs
//
// Ends a rebase that is stuck in the shared checkout when nothing it still has to do is missing from origin/main: every
// remaining pick in rebase-merge/git-rebase-todo, and the commit it stopped on, has a patch that origin/main already holds
// (`git cherry` compares patch ids). Before the state goes, the index, the working tree (untracked files included), the
// commit HEAD is on and the rebase's autostash are each kept as a commit under refs/rescue/keeper-rebase-<time>/.
// The rebase state is removed from the git folder, the way `git rebase --quit` removes it, but without `git rebase --quit`:
// that writes refs/stash for an autostash, which the shared-checkout guard refuses. The working tree is never touched; no
// reset --hard, clean or stash runs. The branch the rebase was on is made HEAD again, and the keeper's normal pass moves it.
import { copyFileSync, existsSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { GIT_AUTHOR, addWorkingState, git, gitOrNull, gitPathIn } from './git-in-a-declared-folder.mjs';

const REBASE_STATE = 'rebase-merge';
const PRIVATE_INDEX = 'keep-the-shared-checkout-current.rebase.index';
// Todo commands that apply a commit; the first argument that is not a flag is its commit.
const APPLIES_A_COMMIT = new Set(['pick', 'p', 'reword', 'r', 'edit', 'e', 'squash', 's', 'fixup', 'f']);
// Todo commands that apply nothing and run nothing.
const APPLIES_NOTHING = new Set(['drop', 'd', 'noop', 'break', 'b']);
const HEX = /^[0-9a-f]{7,64}$/;

const readLines = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean) : []);

// The commits the todo still applies, or a reason the todo is not only that (an exec, a merge, a label, a reset).
function pendingCommits(todoPath) {
  const commits = [];
  for (const line of readLines(todoPath)) {
    if (line.startsWith('#')) continue;
    const [command, ...rest] = line.split(/\s+/);
    if (APPLIES_NOTHING.has(command)) continue;
    const commit = APPLIES_A_COMMIT.has(command) ? rest.find((word) => !word.startsWith('-')) : undefined;
    if (!commit || !HEX.test(commit)) return { reason: `the todo has a line that applies more than picks: "${line}"` };
    commits.push(commit);
  }
  return { commits };
}

// Whether the commit's patch is on origin/main: an ancestor of it, or the one commit `git cherry` marks "-" (same patch id as one
// origin/main has since they diverged). A merge commit or a root commit is never judged redundant.
function onOrigin(root, commit) {
  const full = gitOrNull(root, ['rev-parse', '--verify', '-q', `${commit}^{commit}`])?.trim();
  if (!full) return { reason: `commit ${commit} is not in this repository` };
  if (gitOrNull(root, ['merge-base', '--is-ancestor', full, 'origin/main']) !== null) return { full };
  const parents = git(root, ['rev-list', '--parents', '-n', '1', full]).trim().split(' ').length - 1;
  if (parents !== 1) return { reason: `commit ${full} has ${parents} parents` };
  const cherry = git(root, ['cherry', 'origin/main', full, `${full}^`]).trim();
  return cherry === `- ${full}` ? { full } : { reason: `the patch of ${full} is not on origin/main` };
}

// Index and working tree as two commits chained on HEAD, built in a private copy of the index (the real index is not written).
// Entries a conflict left unmerged are dropped from the copy; their bytes are in the working-tree commit.
function recordState(root, privateIndex, head, at) {
  const env = { GIT_INDEX_FILE: privateIndex };
  copyFileSync(gitPathIn(root, 'index'), privateIndex);
  const unmerged = [...new Set(git(root, ['ls-files', '-u', '-z']).split('\0').filter(Boolean).map((entry) => entry.slice(entry.indexOf('\t') + 1)))];
  for (let i = 0; i < unmerged.length; i += 200) git(root, ['update-index', '--force-remove', '--', ...unmerged.slice(i, i + 200)], { env });
  const commit = (message, parent) => git(root, ['commit-tree', git(root, ['write-tree'], { env }).trim(), '-p', parent, '-m', message], { env: { ...env, ...GIT_AUTHOR } }).trim();
  const index = commit(`The index of the shared checkout when its rebase was ended (${at}).${unmerged.length ? ` Unmerged paths left out: ${unmerged.join(', ')}.` : ''}`, head);
  const result = { unsaved: [] };
  addWorkingState(root, env, result);
  if (result.unsaved.length) return { reason: `files git cannot read were not saved: ${result.unsaved.join(', ')}` };
  return { index, tree: commit(`The working tree of the shared checkout, untracked files included, when its rebase was ended (${at}).`, index) };
}

// Returns null when the checkout's state is not a lone merge-backend rebase (the caller refuses as it always did),
// {refused} with the reason when this rebase is not safe to end, or {ended: {refs, commits, head}} after it was ended.
export function endRedundantRebase(root, { stamp }) {
  const path = (name) => gitPathIn(root, name);
  const otherStates = ['index.lock', 'MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'rebase-apply'];
  if (!existsSync(path(REBASE_STATE)) || otherStates.some((name) => existsSync(path(name)))) return null;
  const state = (name) => join(path(REBASE_STATE), name);
  const branchRef = readLines(state('head-name'))[0];
  if (branchRef !== 'refs/heads/main') return { refused: `the rebase is on ${branchRef ?? 'no branch'}, not refs/heads/main` };
  if (gitOrNull(root, ['fetch', '-q', 'origin']) === null) return { refused: 'git fetch origin failed' };

  const pending = pendingCommits(state('git-rebase-todo'));
  if (pending.reason) return { refused: pending.reason };
  const stopped = readLines(state('stopped-sha'))[0] ?? readLines(path('REBASE_HEAD'))[0];
  const commits = [...pending.commits, ...(stopped ? [stopped] : [])];
  const judged = commits.map((commit) => onOrigin(root, commit));
  const missing = judged.find((answer) => answer.reason);
  if (missing) return { refused: missing.reason };

  const autostash = readLines(state('autostash'))[0] ?? null;
  if (autostash !== null && gitOrNull(root, ['cat-file', '-e', `${autostash}^{commit}`]) === null) return { refused: `the autostash ${autostash} is not a commit in this repository` };

  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const privateIndex = path(PRIVATE_INDEX);
  const recorded = recordState(root, privateIndex, head, stamp);
  unlinkSync(privateIndex);
  if (recorded.reason) return { refused: recorded.reason };

  const base = `refs/rescue/keeper-rebase-${stamp}`;
  const refs = { head: `${base}/head`, index: `${base}/index`, tree: `${base}/tree` };
  git(root, ['update-ref', refs.head, head]);
  git(root, ['update-ref', refs.index, recorded.index]);
  git(root, ['update-ref', refs.tree, recorded.tree]);
  if (autostash !== null) {
    refs.autostash = `${base}/autostash`;
    git(root, ['update-ref', refs.autostash, autostash]);
  }
  // Every ref reads back to the commit it was made for before any state goes.
  for (const [name, ref] of Object.entries(refs)) {
    const expected = { head, index: recorded.index, tree: recorded.tree, autostash }[name];
    if (git(root, ['rev-parse', ref]).trim() !== expected) return { refused: `${ref} does not read back as ${expected}` };
  }

  rmSync(path(REBASE_STATE), { recursive: true });
  if (existsSync(path('REBASE_HEAD'))) unlinkSync(path('REBASE_HEAD'));
  git(root, ['symbolic-ref', 'HEAD', branchRef], { env: { REF_MOVER: 'keep-the-shared-checkout-current' } });
  return { ended: { refs, commits: judged.map((answer) => answer.full), head } };
}
