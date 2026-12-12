import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keepCurrent } from '../do-work/keep-the-shared-checkout-current.mjs';

const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@localhost'];
const run = (cwd, args, env = {}) => execFileSync('git', [...IDENTITY, '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } }).trim();
const LATER = () => new Date(Date.now() + 10 * 60_000);

// A bare origin with one commit, a publisher that pushes to it, and the shared checkout cloned from it.
function setup() {
  const base = tempFolder(join(tmpdir(), 'end-rebase-'));
  const origin = join(base, 'origin.git');
  const publisher = join(base, 'publisher');
  const shared = join(base, 'shared');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, publisher], { stdio: 'pipe' });
  run(publisher, ['checkout', '-q', '-b', 'main']);
  writeFileSync(join(publisher, 'a.txt'), 'a one\n');
  writeFileSync(join(publisher, 'b.txt'), 'b one\n');
  run(publisher, ['add', '-A']);
  run(publisher, ['commit', '-q', '-m', 'first']);
  run(publisher, ['push', '-q', 'origin', 'main']);
  execFileSync('git', ['clone', '-q', origin, shared], { stdio: 'pipe' });
  run(shared, ['checkout', '-q', 'main']);
  // A sequence editor that puts the given todo line first, so the rebase stops before its picks.
  const editor = join(base, 'first-line.sh');
  writeFileSync(editor, '#!/bin/sh\n{ printf \'%s\\n\' "$FIRST_LINE"; cat "$1"; } > "$1.new" && mv "$1.new" "$1"\n');
  chmodSync(editor, 0o755);
  return { base, origin, publisher, shared, editor };
}

// The same one-line change to a.txt, committed in the publisher and pushed (so origin/main holds the patch) or committed in
// the shared checkout (so the checkout holds it as a local commit).
function commitChange(root, text, message, push) {
  writeFileSync(join(root, 'a.txt'), text);
  run(root, ['commit', '-q', '-am', message]);
  if (push) run(root, ['push', '-q', 'origin', 'main']);
}

// Starts `git rebase -i` of the checkout's commits onto origin/main and leaves it stopped on `firstLine`.
function stuckRebase(env, { firstLine = 'break', flags = [] } = {}) {
  run(env.shared, ['fetch', '-q', 'origin']);
  run(env.shared, ['rebase', '-i', '--reapply-cherry-picks', ...flags, 'origin/main'], { GIT_SEQUENCE_EDITOR: env.editor, FIRST_LINE: firstLine, GIT_EDITOR: 'true' });
  assert.ok(existsSync(join(env.shared, '.git', 'rebase-merge')), 'the rebase is stuck');
}

const refs = (env) => run(env.shared, ['for-each-ref', '--format=%(refname)', 'refs/rescue/keeper-rebase-*']).split('\n').filter(Boolean);
const showAt = (env, ref, path) => run(env.shared, ['show', `${ref}:${path}`]);
const holds = (env, ref, path) => { try { run(env.shared, ['cat-file', '-e', `${ref}:${path}`]); return true; } catch { return false; } };

test('every pick already on origin/main: the rebase is ended, the state is saved, other edits stay in the working tree', () => {
  const env = setup();
  commitChange(env.shared, 'a two\n', 'local a', false);
  commitChange(env.publisher, 'a two\n', 'published a', true);
  stuckRebase(env);

  writeFileSync(join(env.shared, 'mine.txt'), 'untracked work\n');
  writeFileSync(join(env.shared, 'b.txt'), 'b two\n');
  writeFileSync(join(env.shared, 'staged.txt'), 'staged work\n');
  run(env.shared, ['add', 'staged.txt']);

  const result = keepCurrent(env.shared, { now: LATER() });

  assert.equal(result.outcome, 'ran');
  assert.equal(existsSync(join(env.shared, '.git', 'rebase-merge')), false);
  assert.equal(run(env.shared, ['symbolic-ref', 'HEAD']), 'refs/heads/main');
  assert.equal(run(env.shared, ['rev-parse', 'HEAD']), run(env.shared, ['rev-parse', 'origin/main']));
  assert.equal(readFileSync(join(env.shared, 'mine.txt'), 'utf8'), 'untracked work\n');
  assert.equal(readFileSync(join(env.shared, 'b.txt'), 'utf8'), 'b two\n');
  assert.equal(run(env.shared, ['diff', '--name-only']), 'b.txt');
  assert.deepEqual(run(env.shared, ['ls-files', '--others', '--exclude-standard']).split('\n'), ['mine.txt', 'staged.txt']);

  const { index, tree, head } = result.rebase_ended.refs;
  assert.match(index, /^refs\/rescue\/keeper-rebase-\d{8}-\d{6}\/index$/);
  assert.equal(showAt(env, index, 'staged.txt'), 'staged work');
  assert.equal(holds(env, index, 'mine.txt'), false, 'the index commit holds the index, not the working tree');
  assert.equal(showAt(env, tree, 'mine.txt'), 'untracked work');
  assert.equal(showAt(env, tree, 'b.txt'), 'b two');
  assert.equal(showAt(env, tree, 'staged.txt'), 'staged work');
  assert.equal(run(env.shared, ['rev-parse', head]), result.rebase_ended.head);
  assert.equal(holds(env, head, 'a.txt'), true);
  assert.throws(() => run(env.shared, ['rev-parse', '--verify', '-q', 'refs/stash']));
});

test('a pick that is not on origin/main: the rebase is refused and nothing is saved or removed', () => {
  const env = setup();
  commitChange(env.shared, 'a mine\n', 'local a', false);
  writeFileSync(join(env.publisher, 'b.txt'), 'b published\n');
  run(env.publisher, ['commit', '-q', '-am', 'published b']);
  run(env.publisher, ['push', '-q', 'origin', 'main']);
  stuckRebase(env);
  const head = run(env.shared, ['rev-parse', 'HEAD']);

  const result = keepCurrent(env.shared, { now: LATER() });

  assert.equal(result.outcome, 'refused');
  assert.match(result.why, /rebase-merge exists.*not ended: the patch of [0-9a-f]{40} is not on origin\/main/);
  assert.equal(existsSync(join(env.shared, '.git', 'rebase-merge')), true);
  assert.equal(run(env.shared, ['rev-parse', 'HEAD']), head);
  assert.deepEqual(refs(env), []);
});

test('a todo line that is not a pick: the rebase is refused', () => {
  const env = setup();
  commitChange(env.shared, 'a two\n', 'local a', false);
  commitChange(env.publisher, 'a two\n', 'published a', true);
  stuckRebase(env, { firstLine: 'break\nexec true' });

  const result = keepCurrent(env.shared, { now: LATER() });

  assert.equal(result.outcome, 'refused');
  assert.match(result.why, /applies more than picks: "exec true"/);
  assert.deepEqual(refs(env), []);
});

test('an autostash: its commit is kept under refs/rescue and nothing goes to refs/stash', () => {
  const env = setup();
  commitChange(env.shared, 'a two\n', 'local a', false);
  commitChange(env.publisher, 'a two\n', 'published a', true);
  writeFileSync(join(env.shared, 'b.txt'), 'b stashed\n');
  stuckRebase(env, { flags: ['--autostash'] });
  const autostash = readFileSync(join(env.shared, '.git', 'rebase-merge', 'autostash'), 'utf8').trim();
  assert.equal(readFileSync(join(env.shared, 'b.txt'), 'utf8'), 'b one\n', 'the autostash took the edit out of the working tree');

  const result = keepCurrent(env.shared, { now: LATER() });

  assert.equal(result.outcome, 'ran');
  assert.equal(existsSync(join(env.shared, '.git', 'rebase-merge')), false);
  const ref = result.rebase_ended.refs.autostash;
  assert.match(ref, /^refs\/rescue\/keeper-rebase-\d{8}-\d{6}\/autostash$/);
  assert.equal(run(env.shared, ['rev-parse', ref]), autostash);
  assert.equal(showAt(env, ref, 'b.txt'), 'b stashed');
  assert.throws(() => run(env.shared, ['rev-parse', '--verify', '-q', 'refs/stash']));
  assert.equal(run(env.shared, ['rev-parse', 'HEAD']), run(env.shared, ['rev-parse', 'origin/main']));
});

test('a rebase on another branch than main is refused', () => {
  const env = setup();
  run(env.shared, ['checkout', '-q', '-b', 'other']);
  commitChange(env.shared, 'a two\n', 'local a', false);
  commitChange(env.publisher, 'a two\n', 'published a', true);
  stuckRebase(env);

  const result = keepCurrent(env.shared, { now: LATER() });

  assert.equal(result.outcome, 'refused');
  assert.match(result.why, /not ended: the rebase is on refs\/heads\/other, not refs\/heads\/main/);
  assert.deepEqual(refs(env), []);
});
