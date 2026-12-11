// The row apply runs from the Workshop place its computer keeps: an installed read-only tree with no .git (T18-14, Dec 9 2026).
// Its root comes from its own path and its commits from a bare copy of the Workshop repository, never from git inside the tree.
// On Dec 9 2026 it asked git for the tree's top folder and every move of Elestio was refused with "not a git repository".
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { archiveOfCommit, isAncestorIn, keptWorkshopRepository, workshopRootOf } from '../do-work/apply-a-computer-row.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Example', '-c', 'user.email=example', ...args], { encoding: 'utf8' }).trim();

test('the Workshop root is read from the program folder, in a tree that has no .git', () => {
  const tree = mkdtempSync(join(tmpdir(), 'installed-workshop-'));
  const program = join(tree, 'tools', 'start-a-computer', 'do-work');
  mkdirSync(program, { recursive: true });
  assert.equal(existsSync(join(tree, '.git')), false);
  assert.equal(resolve(workshopRootOf(program)), resolve(tree));
});

test('ancestry and a commit archive come from a kept bare copy, with no checkout of the Workshop beside it', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'apply-row-kept-'));
  const origin = join(folder, 'origin');
  execFileSync('git', ['init', '--quiet', origin]);
  git(origin, 'config', 'uploadpack.allowFilter', 'true');
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  writeFileSync(join(origin, 'one.txt'), 'first\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '--quiet', '-m', 'first');
  const first = git(origin, 'rev-parse', 'HEAD');
  writeFileSync(join(origin, 'two.txt'), 'second\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '--quiet', '-m', 'second');
  const second = git(origin, 'rev-parse', 'HEAD');

  const cache = join(folder, 'repositories');
  const kept = await keptWorkshopRepository(cache, origin);
  assert.equal(await keptWorkshopRepository(cache, origin), kept, 'the same repository keeps one folder');
  const isAncestor = isAncestorIn(kept);
  const results = await Promise.all([isAncestor(first, second), isAncestor(second, first)]);
  assert.deepEqual(results, [true, false]);
  assert.equal(await isAncestor('f'.repeat(40), second), null);
  assert.equal(git(kept, 'for-each-ref'), '', 'ancestry fetches leave the shared ref namespace alone');
  assert.equal(existsSync(join(kept, 'FETCH_HEAD')), false, 'ancestry fetches leave no shared FETCH_HEAD');

  assert.equal(git(kept, 'config', 'remote.origin.partialclonefilter'), 'blob:none', 'ancestry reads commits only, never the Workshop\'s file contents');

  const listing = execFileSync('tar', ['-t'], { input: await archiveOfCommit(cache, first, origin), encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.deepEqual(listing, ['one.txt'], 'a commit is archived from its own shallow fetch, not from the whole history');
  const again = execFileSync('tar', ['-t'], { input: await archiveOfCommit(cache, first, origin), encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.deepEqual(again, ['one.txt']);
});
