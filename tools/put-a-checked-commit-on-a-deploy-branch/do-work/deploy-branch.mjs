// tools/put-a-checked-commit-on-a-deploy-branch/do-work/deploy-branch.mjs  (stdin: the input; argv[2]: the granted folder)
//
// Moves a site's deploy branch (the branch its computer deploys on push) forward to one checked commit, never by force, and
// never past a commit the branch already held that the commit lacks. Two operations, both in one bare clone kept in the
// granted folder (use-git-in-a-folder), fetched from the repository each time:
//
// op "settle" finds the commit to check. The work branch's tip (`from`, where changes are made) is the candidate when it
// already holds every commit of the deploy branch (`onto`). When the deploy branch holds commits the work branch lacks (a
// change pushed straight to the deploy branch), it merges them in (git merge-tree, no checkout): a clean merge is committed
// with the given author and pushed to the work branch under a lease on the tip it read, and that merge is the candidate; a merge
// with conflicts is refused, naming each conflicted file. It answers the candidate, the deploy branch's tip it read (`onto_at`),
// and the commits only the deploy branch held.
// op "push" pushes the checked commit to the deploy branch under a lease on the tip settle read: refused when the branch moved
// since (branch-moved) or when the commit does not hold that tip (not-fast-forward). A branch already at the commit is
// answered already: true and nothing is pushed.
//
// The repository's login is the held value named by git_credential_name, on descriptor 3 (the shared Git road,
// tools/add-a-tool-to-a-project/read-data/git-access.ts); without one, git uses no login (a local repository in tests).
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { text } from 'node:stream/consumers';
import { gitEnv, runGit, withGitAccess } from '../../add-a-tool-to-a-project/read-data/git-access.ts';

const COMMIT = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/;
const HTTPS_REPO = /^https:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9_.-]+)+\.git$/;
const LOCAL_REPO = /^(?:\/[A-Za-z0-9_.-]+)+$/;
const NAME = /^[^<>\n\r\0]{1,100}$/;
const EMAIL = /^[^<>\s@]{1,64}@[a-z0-9.-]{1,190}$/;

export class Refused extends Error {
  constructor(why, said) { super(said); this.why = why; }
}

const branchOk = value => typeof value === 'string' && BRANCH.test(value) && !value.includes('..') && !value.endsWith('/') && !value.endsWith('.lock');

/** The input as given, checked: { op, repo, ... }, or a Refused naming the field to fix. */
export function checkedInput(input) {
  if (!input || typeof input !== 'object') throw new Refused('input-refused', 'The input is missing.');
  if (!['settle', 'push'].includes(input.op)) throw new Refused('input-refused', 'op is "settle" or "push".');
  if (typeof input.repo !== 'string' || !(HTTPS_REPO.test(input.repo) || LOCAL_REPO.test(input.repo)) || input.repo.includes('..')) {
    throw new Refused('input-refused', 'repo was refused: give the repository\'s https address ending in .git.');
  }
  if (input.op === 'settle') {
    for (const key of ['from', 'onto']) if (!branchOk(input[key])) throw new Refused('input-refused', `${key} was refused: give a branch name.`);
    if (input.from === input.onto) throw new Refused('input-refused', 'from and onto name the same branch.');
    const author = input.author;
    if (!author || typeof author.name !== 'string' || !NAME.test(author.name) || typeof author.email !== 'string' || !EMAIL.test(author.email)) {
      throw new Refused('input-refused', 'author was refused: give { name, email } for a merge commit this tool may make.');
    }
  } else {
    if (!branchOk(input.branch)) throw new Refused('input-refused', 'branch was refused: give the deploy branch\'s name.');
    for (const key of ['commit', 'branch_at']) if (typeof input[key] !== 'string' || !COMMIT.test(input[key])) throw new Refused('input-refused', `${key} was refused: give a full 40-character commit id.`);
  }
  return input;
}

/** One git call in the clone: its trimmed stdout, or a Refused carrying git's own words. */
function gitIn(clone) {
  return (args, { ok = [0], why = 'git-refused' } = {}) => {
    const done = runGit(['-C', clone, ...args], { env: gitEnv(), encoding: 'utf8', maxBuffer: 1 << 26 });
    if (done.error) throw done.error;
    if (!ok.includes(done.status)) throw new Refused(why, `git ${args[0]} answered ${done.status}: ${`${done.stderr}${done.stdout}`.trim().slice(-1200)}`);
    return { status: done.status, out: done.stdout.trim() };
  };
}

/** The bare clone in the granted folder: made there when the folder is empty, and fetched at the named branches. */
function fetched(folder, repo, branches, commits = []) {
  if (!existsSync(folder)) mkdirSync(folder, { recursive: true });
  const git = gitIn(folder);
  if (!existsSync(`${folder}/HEAD`)) {
    if (readdirSync(folder).length) throw new Refused('folder-refused', `The granted folder ${folder} holds files and is not a bare git clone; grant an empty folder or one this tool made.`);
    git(['init', '--bare', '--quiet']);
  }
  git(['fetch', '--quiet', '--no-tags', '--', repo, ...branches.map(branch => `+refs/heads/${branch}:refs/remotes/origin/${branch}`)], { why: 'fetch-refused' });
  for (const commit of commits) {
    if (git(['cat-file', '-e', `${commit}^{commit}`], { ok: [0, 1, 128] }).status !== 0) git(['fetch', '--quiet', '--no-tags', '--', repo, commit], { why: 'fetch-refused' });
  }
  return git;
}

const tipOf = (git, branch) => git(['rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`], { why: 'branch-missing' }).out;
const holds = (git, commit, older) => git(['merge-base', '--is-ancestor', older, commit], { ok: [0, 1] }).status === 0;

/** Pushes `commit` to `branch` under a lease on `at`, without force: { pushed } or a Refused with git's words. */
function pushed(git, repo, commit, branch, at) {
  git(['push', '--porcelain', '--no-verify', `--force-with-lease=refs/heads/${branch}:${at}`, '--', repo, `${commit}:refs/heads/${branch}`], { why: 'push-refused' });
}

export function settle(input, folder) {
  const git = fetched(folder, input.repo, [input.from, input.onto]);
  const from = tipOf(git, input.from), onto = tipOf(git, input.onto);
  const onlyOnto = git(['log', '--format=%H %s', `${from}..${onto}`]).out.split('\n').filter(Boolean).map(line => ({ commit: line.slice(0, 40), subject: line.slice(41, 241) }));
  const base = { op: 'settle', from: input.from, onto: input.onto, from_at: from, onto_at: onto, only_onto: onlyOnto };
  if (onlyOnto.length === 0) return { ...base, candidate: from, merged: false };
  const merge = git(['merge-tree', '--write-tree', '--name-only', '--messages', from, onto], { ok: [0, 1] });
  const [tree, ...rest] = merge.out.split('\n');
  if (merge.status === 1) {
    const files = rest.slice(0, rest.indexOf('') === -1 ? rest.length : rest.indexOf('')).filter(Boolean);
    throw new Refused('merge-conflict', `${input.onto} holds ${onlyOnto.length} commit(s) ${input.from} lacks, and merging them conflicts in ${files.join(', ') || 'the files git names'}; settle it in ${input.from} by hand.`);
  }
  const message = `Merge ${input.onto} into ${input.from}: the ${onlyOnto.length} commit(s) only ${input.onto} held\n\n${onlyOnto.map(one => `${one.commit.slice(0, 12)} ${one.subject}`).join('\n')}\n`;
  const env = { GIT_AUTHOR_NAME: input.author.name, GIT_AUTHOR_EMAIL: input.author.email, GIT_COMMITTER_NAME: input.author.name, GIT_COMMITTER_EMAIL: input.author.email };
  const made = runGit(['-C', folder, 'commit-tree', tree, '-p', from, '-p', onto, '-F', '-'], { env: gitEnv(env), input: message, encoding: 'utf8' });
  if (made.status !== 0) throw new Refused('git-refused', `git commit-tree answered ${made.status}: ${made.stderr.trim().slice(-600)}`);
  const candidate = made.stdout.trim();
  pushed(git, input.repo, candidate, input.from, from);
  return { ...base, candidate, merged: true };
}

export function push(input, folder) {
  const git = fetched(folder, input.repo, [input.branch], [input.commit]);
  const now = tipOf(git, input.branch);
  const base = { op: 'push', branch: input.branch, commit: input.commit, branch_at: input.branch_at };
  if (now === input.commit) return { ...base, pushed: false, already: true, before: now, after: now };
  if (now !== input.branch_at) throw new Refused('branch-moved', `${input.branch} is at ${now} now, not ${input.branch_at} as it was when the commit was checked; settle and check again.`);
  if (!holds(git, input.commit, now)) throw new Refused('not-fast-forward', `${input.commit} does not hold ${now}, the tip of ${input.branch}; pushing it would drop what the branch holds.`);
  pushed(git, input.repo, input.commit, input.branch, now);
  return { ...base, pushed: true, already: false, before: now, after: tipOf(fetched(folder, input.repo, [input.branch]), input.branch) };
}

/** Runs one operation: its answer, or { refused: { why, said } }. */
export function runDeployBranch(input, folder) {
  try {
    const checked = checkedInput(input);
    if (typeof folder !== 'string' || !folder.startsWith('/')) throw new Refused('folder-refused', 'No folder was granted: grant use-git-in-a-folder with the folder this tool keeps its clone in.');
    return checked.op === 'settle' ? settle(checked, folder) : push(checked, folder);
  } catch (error) {
    if (error instanceof Refused) return { op: input?.op ?? null, refused: { why: error.why, said: error.message } };
    throw error;
  }
}

const startedAsProgram = (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]));
if (startedAsProgram) {
  try {
    const input = JSON.parse((await text(process.stdin)) || '{}');
    let credential;
    if (input.git_credential_name) {
      try { credential = readFileSync(3, 'utf8'); } catch { throw new Error('The engine did not mount the named Git credential.'); }
    }
    const work = () => runDeployBranch(input, process.argv[2]);
    console.log(JSON.stringify({ result: credential === undefined ? work() : withGitAccess(credential, work) }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
