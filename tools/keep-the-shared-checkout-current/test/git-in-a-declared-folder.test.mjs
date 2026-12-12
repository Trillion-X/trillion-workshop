import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, nestedRepositories, workingState } from '../do-work/git-in-a-declared-folder.mjs';

function repo() {
  const root = tempFolder(join(tmpdir(), 'git-declared-'));
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, 'a.txt'), 'a\n');
  writeFileSync(join(root, 'b.txt'), 'b\n');
  execFileSync('git', ['-C', root, 'add', '-A']);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@l', 'commit', '-q', '-m', 'first']);
  return root;
}

test('a failed git call names its arguments and git stderr', () => {
  const root = repo();
  assert.throws(() => git(root, ['rev-parse', '--verify', 'no-such-ref^{commit}']), (error) => {
    assert.match(error.message, /rev-parse --verify no-such-ref\^\{commit\} failed/);
    assert.match(error.message, /fatal|Needed a single revision/);
    return true;
  });
});

test('a path that vanished between the listing and the hash is kept as unreadable; the others hash', () => {
  const root = repo();
  const state = workingState(root, ['a.txt', 'gone.txt', 'b.txt'], new Date(Date.now() + 600_000));
  assert.notEqual(state.get('a.txt').oid, null);
  assert.equal(state.get('gone.txt').oid, null);
  assert.equal(state.get('b.txt').oid, git(root, ['hash-object', 'b.txt']).trim());
});

test('a symbolic link hashes as git hashes its target text', () => {
  const root = repo();
  execFileSync('ln', ['-s', 'a.txt', join(root, 'link')]);
  const state = workingState(root, ['link'], new Date(Date.now() + 600_000));
  assert.equal(state.get('link').oid, execFileSync('git', ['hash-object', '--stdin'], { input: 'a.txt', encoding: 'utf8' }).trim());
});

test('a file whose size and time match the cache keeps the cached blob id; a changed one is hashed again', () => {
  const root = repo();
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(join(root, 'a.txt'), old, old);
  utimesSync(join(root, 'b.txt'), old, old);
  const first = workingState(root, ['a.txt', 'b.txt'], new Date());
  const cache = new Map([...first].map(([p, e]) => [p, [e.size, e.mtimeMs, e.oid]]));
  cache.set('a.txt', [first.get('a.txt').size, first.get('a.txt').mtimeMs, 'cached-id-not-a-real-hash']);
  writeFileSync(join(root, 'b.txt'), 'bb\n');
  utimesSync(join(root, 'b.txt'), old, old);
  const second = workingState(root, ['a.txt', 'b.txt'], new Date(), cache);
  assert.equal(second.get('a.txt').oid, 'cached-id-not-a-real-hash', 'an unchanged file is not read again');
  assert.notEqual(second.get('b.txt').oid, first.get('b.txt').oid, 'a file whose size changed is hashed again');
  assert.match(second.get('b.txt').oid, /^[0-9a-f]{40}$/);
});

test('a git call that runs past its time limit is stopped and the error says so', () => {
  const root = repo();
  assert.throws(() => git(root, ['status'], { timeoutMs: 1 }), /git status timed out after 0 s and was stopped/);
});

test('nested repositories are found under untracked folders, at any depth, and not searched inside', () => {
  const root = repo();
  for (const where of ['clone', 'lane/work/deeper/clone']) {
    mkdirSync(join(root, where, 'inner'), { recursive: true });
    execFileSync('git', ['init', '-q', join(root, where)]);
    execFileSync('git', ['init', '-q', join(root, where, 'inner')]);
  }
  mkdirSync(join(root, 'plain/folder'), { recursive: true });
  writeFileSync(join(root, 'plain/folder/file.txt'), 'x\n');
  assert.deepEqual(nestedRepositories(root).sort(), ['clone', 'lane/work/deeper/clone']);
});
