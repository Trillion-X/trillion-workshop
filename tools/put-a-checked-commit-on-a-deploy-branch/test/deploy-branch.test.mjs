// tools/put-a-checked-commit-on-a-deploy-branch/test/deploy-branch.test.mjs
//
// A made-up site repository (a local bare repository) with a work branch and a deploy branch: a candidate that already holds
// the deploy branch, a deploy branch with a commit of its own (merged in, or refused on a conflict), a push, a push after the
// branch moved, a push that would drop a commit, and refused inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDeployBranch } from '../do-work/deploy-branch.mjs';

const AUTHOR = { name: 'Deploy workflow', email: 'deploy@example.com' };
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Maker', GIT_AUTHOR_EMAIL: 'maker@example.com', GIT_COMMITTER_NAME: 'Maker', GIT_COMMITTER_EMAIL: 'maker@example.com' };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' }).trim();

test('the shipped row permits a public GitHub fetch when no credential is supplied', () => {
  const row = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records
    .map(record => record.payload).find(tool => tool.id === 'tool:put-a-checked-commit-on-a-deploy-branch');
  assert.equal(row.needs.network_egress, true);
  assert.deepEqual(row.invoke.may_reach, ['github.com']);
  assert.notEqual(row.invoke.public_read, true);
  assert.equal(row.invoke.key[0].only_when.input, 'git_credential_name');
});

/** A bare origin with `work` and `live` at one commit, and a working clone to make more commits in. */
function site() {
  const top = mkdtempSync(join(tmpdir(), 'deploy-branch-'));
  const origin = join(top, 'origin.git'), work = join(top, 'work'), kept = join(top, 'kept');
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'work', origin], { env });
  execFileSync('git', ['clone', '--quiet', origin, work], { env, stdio: ['ignore', 'ignore', 'ignore'] });
  const commit = (branch, file, words) => { git(work, 'checkout', '--quiet', '-B', branch, `origin/${branch}`); writeFileSync(join(work, file), words); git(work, 'add', file); git(work, 'commit', '--quiet', '-m', `${file} on ${branch}`); git(work, 'push', '--quiet', 'origin', `HEAD:${branch}`); git(work, 'fetch', '--quiet'); return git(work, 'rev-parse', 'HEAD'); };
  writeFileSync(join(work, 'page.txt'), 'one\n'); git(work, 'add', 'page.txt'); git(work, 'commit', '--quiet', '-m', 'first'); git(work, 'push', '--quiet', 'origin', 'HEAD:work', 'HEAD:live'); git(work, 'fetch', '--quiet');
  return { origin, kept, commit, tip: branch => git(origin, 'rev-parse', branch) };
}

test('a work branch that holds the deploy branch is the candidate as it is', () => {
  const s = site();
  const tip = s.commit('work', 'new.txt', 'new\n');
  const got = runDeployBranch({ op: 'settle', repo: s.origin, from: 'work', onto: 'live', author: AUTHOR }, s.kept);
  assert.equal(got.candidate, tip);
  assert.equal(got.merged, false);
  assert.deepEqual(got.only_onto, []);
  assert.equal(got.onto_at, s.tip('live'));
});

test('a commit only the deploy branch holds is merged in, and the merge is pushed to the work branch', () => {
  const s = site();
  const work = s.commit('work', 'new.txt', 'new\n');
  const live = s.commit('live', 'hotfix.txt', 'fix\n');
  const got = runDeployBranch({ op: 'settle', repo: s.origin, from: 'work', onto: 'live', author: AUTHOR }, s.kept);
  assert.equal(got.merged, true);
  assert.deepEqual(got.only_onto.map(one => one.commit), [live]);
  assert.equal(s.tip('work'), got.candidate, 'the merge is the work branch now');
  assert.equal(git(s.origin, 'rev-parse', `${got.candidate}^1`), work);
  assert.equal(git(s.origin, 'rev-parse', `${got.candidate}^2`), live);
  assert.equal(git(s.origin, 'log', '-1', '--format=%an <%ae>', got.candidate), 'Deploy workflow <deploy@example.com>');
});

test('a merge that conflicts is refused, naming the file, and nothing is pushed', () => {
  const s = site();
  const work = s.commit('work', 'page.txt', 'two\n');
  s.commit('live', 'page.txt', 'three\n');
  const got = runDeployBranch({ op: 'settle', repo: s.origin, from: 'work', onto: 'live', author: AUTHOR }, s.kept);
  assert.equal(got.refused.why, 'merge-conflict');
  assert.match(got.refused.said, /page\.txt/);
  assert.equal(s.tip('work'), work);
});

test('push moves the deploy branch to the checked commit, and again is already there', () => {
  const s = site();
  const tip = s.commit('work', 'new.txt', 'new\n');
  const { candidate, onto_at } = runDeployBranch({ op: 'settle', repo: s.origin, from: 'work', onto: 'live', author: AUTHOR }, s.kept);
  const got = runDeployBranch({ op: 'push', repo: s.origin, commit: candidate, branch: 'live', branch_at: onto_at }, s.kept);
  assert.deepEqual([got.pushed, got.before, got.after], [true, onto_at, tip]);
  assert.equal(s.tip('live'), tip);
  const again = runDeployBranch({ op: 'push', repo: s.origin, commit: candidate, branch: 'live', branch_at: onto_at }, s.kept);
  assert.deepEqual([again.pushed, again.already], [false, true]);
});

test('a deploy branch that moved since the check, or a commit that would drop what it holds, is refused', () => {
  const s = site();
  s.commit('work', 'new.txt', 'new\n');
  const { candidate, onto_at } = runDeployBranch({ op: 'settle', repo: s.origin, from: 'work', onto: 'live', author: AUTHOR }, s.kept);
  const moved = s.commit('live', 'hotfix.txt', 'fix\n');
  const late = runDeployBranch({ op: 'push', repo: s.origin, commit: candidate, branch: 'live', branch_at: onto_at }, s.kept);
  assert.equal(late.refused.why, 'branch-moved');
  const drops = runDeployBranch({ op: 'push', repo: s.origin, commit: candidate, branch: 'live', branch_at: moved }, s.kept);
  assert.equal(drops.refused.why, 'not-fast-forward');
  assert.equal(s.tip('live'), moved, 'nothing was pushed');
});

test('refused inputs name the field, and a folder that is not its clone is refused', () => {
  const s = site();
  const cases = [
    [{ op: 'merge', repo: s.origin }, /op is/],
    [{ op: 'settle', repo: 'git@github.com:a/b.git', from: 'work', onto: 'live', author: AUTHOR }, /repo was refused/],
    [{ op: 'settle', repo: s.origin, from: 'work', onto: 'work', author: AUTHOR }, /same branch/],
    [{ op: 'settle', repo: s.origin, from: '-x', onto: 'live', author: AUTHOR }, /from was refused/],
    [{ op: 'settle', repo: s.origin, from: 'work', onto: 'live' }, /author was refused/],
    [{ op: 'push', repo: s.origin, commit: 'main', branch: 'live', branch_at: 'a'.repeat(40) }, /commit was refused/],
  ];
  for (const [input, said] of cases) assert.match(runDeployBranch(input, s.kept).refused.said, said);
  const full = mkdtempSync(join(tmpdir(), 'deploy-branch-full-'));
  writeFileSync(join(full, 'notes.txt'), 'mine\n');
  assert.equal(runDeployBranch({ op: 'settle', repo: s.origin, from: 'work', onto: 'live', author: AUTHOR }, full).refused.why, 'folder-refused');
});
