// tools/keep-the-shared-checkout-current/test/git-waits-for-index-lock.test.mjs
//
// A pass writes hundreds of paths one git call at a time, while editors, hooks and lanes run short git commands in the same
// checkout. A call that finds another process's index.lock waits for it (git-in-a-declared-folder.mjs `git`), so a pass is
// not stopped half way by the first collision (Dec 4 2026, 12:40 PM CST: two passes died that way and the checkout stayed
// behind). A lock that is never let go still fails, naming git's own words.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git } from '../do-work/git-in-a-declared-folder.mjs';

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'index-lock-'));
  const run = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore', env: { ...process.env, GIT_INDEX_FILE: '' } });
  run('init', '-q');
  writeFileSync(join(root, 'a.txt'), 'a\n');
  return { root, run };
}

test('a call waits for an index.lock another process lets go, then runs', async () => {
  const { root } = repository();
  const lock = join(root, '.git', 'index.lock');
  writeFileSync(lock, '');
  // The waiting call runs in a child process, so this test's own timer can let the lock go while it waits.
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { git } from ${JSON.stringify(new URL('../do-work/git-in-a-declared-folder.mjs', import.meta.url).href)}; git(${JSON.stringify(root)}, ['add', 'a.txt']); console.log('added');`],
  { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_INDEX_FILE: '' } });
  let said = '';
  child.stdout.on('data', (bytes) => { said += bytes; });
  setTimeout(() => rmSync(lock), 600);
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.equal(said.trim(), 'added');
  assert.match(git(root, ['status', '--porcelain']), /^A {2}a\.txt/m);
  rmSync(root, { recursive: true, force: true });
});
