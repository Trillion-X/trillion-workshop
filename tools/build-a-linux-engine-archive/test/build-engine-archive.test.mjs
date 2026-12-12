import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { decide, embeddedCommitProblem, embeddedCommits, namesOf, plan } from '../do-work/build-engine-archive.mjs';

const run = promisify(execFile);
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const base = { commit: A, head: A, onMain: true, known: true, recorded: [], retry: false, busyWith: '' };

test('the head with no record is built', () => assert.equal(decide(base).action, 'build'));
test('the same commit twice is not built twice', () => assert.equal(decide({ ...base, recorded: [A] }).action, 'skip'));
test('a failed commit is built again only when asked to retry', () => {
  assert.equal(decide({ ...base, recorded: [A] }).action, 'skip');
  assert.equal(decide({ ...base, recorded: [A], retry: true }).action, 'build');
});
test('a commit not on main is refused', () => assert.equal(decide({ ...base, onMain: false }).action, 'refuse'));
test('a commit the repository does not have is refused', () => assert.equal(decide({ ...base, known: false, onMain: false }).action, 'refuse'));
test('a short or upper-case id is refused', () => {
  assert.equal(decide({ ...base, commit: 'acaf2d9' }).action, 'refuse');
  assert.equal(decide({ ...base, commit: A.toUpperCase() }).action, 'refuse');
});
test('a second commit while one builds waits', () => assert.equal(decide({ ...base, commit: B, busyWith: A }).action, 'busy'));
test('an older commit on main can be asked for', () => assert.equal(decide({ ...base, commit: B, head: A }).action, 'build'));

test('a binary built from another commit is refused', () => {
  const bytes = Buffer.from(`condition${B}x ${B} ${B} /rustc/${'c'.repeat(40)}/lib ${'c'.repeat(40)}`);
  assert.match(embeddedCommitProblem(bytes, A), /built from b+, not a+/);
});
test('a binary that names no commit is refused', () => assert.match(embeddedCommitProblem(Buffer.from('nothing'), A), /names no commit/));
test('a binary built from the asked commit passes, even when its words repeat', () => {
  const bytes = Buffer.from(`condition${A}x ${A} ${A} /rustc/${'c'.repeat(40)}/lib ${'c'.repeat(40)}`);
  assert.deepEqual(embeddedCommits(bytes), [A]);
  assert.equal(embeddedCommitProblem(bytes, A), null);
});
test('one stale name among right ones refuses', () => assert.ok(embeddedCommitProblem(Buffer.from(`${A}x ${A} ${A} ${B} ${B} ${B}`), A)));

test('the names a deployment gives come back as given, and a missing one is named', () => {
  const given = { package: 'fixture-host', binary: 'fixture', target: 'fixture-x86_64-unknown-linux-gnu', cache_folder: '.fixture/linux-engine', key_prefix: 'archive' };
  assert.deepEqual(namesOf(given, ['package', 'binary']), { package: 'fixture-host', binary: 'fixture' });
  assert.throws(() => namesOf({ ...given, binary: '' }, ['package', 'binary', 'target']), /must name binary$/);
  assert.throws(() => namesOf({}, ['store_address', 'target']), /must name store_address, target$/);
});

test('plan names the head of a fixture repository called fixture-engine and builds it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fixture-engine-'));
  const git = (...args) => run('git', args, { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  await git('init', '--quiet', '--bare', '--initial-branch=main', join(root, 'origin.git'));
  await git('clone', '--quiet', join(root, 'origin.git'), join(root, 'fixture-engine'));
  await git('-C', join(root, 'fixture-engine'), 'checkout', '--quiet', '-b', 'main');
  await git('-C', join(root, 'fixture-engine'), 'commit', '--quiet', '--allow-empty', '-m', 'one');
  await git('-C', join(root, 'fixture-engine'), 'push', '--quiet', 'origin', 'main');
  const head = (await git('-C', join(root, 'fixture-engine'), 'rev-parse', 'HEAD')).stdout.trim();
  const answer = await plan({ repository: join(root, 'fixture-engine'), recorded: [] }, { lockFolder: join(root, 'lock') });
  assert.deepEqual({ commit: answer.commit, action: answer.action }, { commit: head, action: 'build' });
  const again = await plan({ repository: join(root, 'fixture-engine'), recorded: [head] }, { lockFolder: join(root, 'lock') });
  assert.equal(again.action, 'skip');
});
