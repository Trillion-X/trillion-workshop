// Real, separate processes share inert test logins. No production credential or worker is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { acquireAiAuth, recoverAiAuth } from '../harness/ai-auth.mjs';
import { keepRunValues } from '../harness/vault-value.mjs';

const recoverySource = `
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const [folder, lock, paused, proceed, module] = process.argv.slice(1);
  const rename = fs.renameSync;
  let stopped = false;
  fs.renameSync = function(source, destination) {
    if (!stopped && destination === lock && JSON.parse(fs.readFileSync(source, 'utf8')).settled) {
      stopped = true;
      fs.writeFileSync(paused, 'the original was validated before this rename');
      const until = Date.now() + 10000;
      while (!fs.existsSync(proceed)) {
        if (Date.now() > until) throw new Error('Recovery fixture coordination timed out.');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    return rename(source, destination);
  };
  syncBuiltinESMExports();
  const { recoverAiAuth } = await import(module);
  process.stdout.write(JSON.stringify(recoverAiAuth({ folder, vault: { from: 'run mounts' } })));
`;

async function pausedRecovery(t) {
  const folder = mkdtempSync(join(tmpdir(), 'auth-concurrent-recovery-'));
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const ended = once(child, 'close'); child.kill('SIGKILL'); await ended;
      }
    }
    rmSync(folder, { recursive: true, force: true });
  });
  const login = 'inert-concurrent-login', otherLogin = 'another-inert-login';
  keepRunValues({ [login]: 'test-only-value', [otherLogin]: 'other-test-only-value' });
  const vault = { from: 'run mounts' }, pool = { claude_token_names: [login] };
  const original = acquireAiAuth(pool, { folder, runId: 'original', vault });
  const oldWorker = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 20)'], { stdio: 'ignore' });
  children.push(oldWorker); original.started(oldWorker.pid); await once(oldWorker, 'close');
  const paused = join(folder, 'paused'), proceed = join(folder, 'proceed');
  const lock = join(folder, 'auth-locks', login);
  const delayed = spawn(process.execPath, ['--input-type=module', '--eval', recoverySource,
    folder, lock, paused, proceed, new URL('../harness/ai-auth.mjs', import.meta.url).href],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(delayed);
  let stderr = '', stdout = '';
  delayed.stderr.on('data', value => { stderr += value; });
  delayed.stdout.on('data', value => { stdout += value; });
  const until = Date.now() + 10000;
  while (!existsSync(paused)) {
    assert.equal(delayed.exitCode, null, stderr);
    assert.ok(Date.now() < until, 'the delayed recovery reaches its real rename');
    await wait(5);
  }
  return { folder, login, otherLogin, vault, pool, original, lock, delayed, proceed, children,
    output: () => ({ stdout, stderr }),
    finish: async () => {
      const ended = once(delayed, 'close'); writeFileSync(proceed, 'continue the original recovery');
      const [code] = await ended; assert.equal(code, 0, stderr);
      assert.deepEqual(JSON.parse(stdout), ['original']);
    },
  };
}

async function assertLiveSuccessor(f) {
  const successor = acquireAiAuth(f.pool, { folder: f.folder, runId: 'successor', vault: f.vault });
  assert.ok(successor, 'only completed recovery makes the original login available');
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  f.children.push(worker); successor.started(worker.pid);
  assert.equal(JSON.parse(readFileSync(f.lock, 'utf8')).run_id, 'successor');
  assert.deepEqual(recoverAiAuth({ folder: f.folder, vault: f.vault }), []);
  assert.throws(() => f.original.done(), /owner changed/);
  assert.equal(worker.exitCode, null, 'the actual successor worker remains alive');
  assert.equal(JSON.parse(readFileSync(f.lock, 'utf8')).run_id, 'successor', 'stale recovery retains the live owner');
  assert.equal(acquireAiAuth(f.pool, { folder: f.folder, runId: 'overlapping', vault: f.vault }), null,
    'the same login is not admitted while the successor worker lives');
}

test('concurrent recovery cannot overwrite or release a newer live login owner', async t => {
  const f = await pausedRecovery(t);
  assert.deepEqual(recoverAiAuth({ folder: f.folder, vault: f.vault }), [], 'a second recovery cannot enter unfinished settlement');
  assert.equal(JSON.parse(readFileSync(f.lock, 'utf8')).run_id, 'original');
  assert.equal(acquireAiAuth(f.pool, { folder: f.folder, runId: 'too-soon', vault: f.vault }), null);
  await f.finish();
  await assertLiveSuccessor(f);
});

test('the OS releases a killed recovery mutex without expiring its unfinished login owner', async t => {
  const f = await pausedRecovery(t);
  const guard = join(f.folder, 'auth-guards', f.login), inode = statSync(guard).ino;
  assert.deepEqual(recoverAiAuth({ folder: f.folder, vault: f.vault }), []);
  const ended = once(f.delayed, 'close'); f.delayed.kill('SIGKILL');
  const [, signal] = await ended; assert.equal(signal, 'SIGKILL');
  assert.equal(JSON.parse(readFileSync(f.lock, 'utf8')).run_id, 'original', 'crash retains the original durable obligation');
  assert.equal(acquireAiAuth(f.pool, { folder: f.folder, runId: 'unsettled', vault: f.vault }), null);
  assert.deepEqual(recoverAiAuth({ folder: f.folder, vault: f.vault }), ['original']);
  assert.equal(statSync(guard).ino, inode, 'a later caller locks the same permanent inode');
  await assertLiveSuccessor(f);
  assert.equal(statSync(guard).ino, inode);
});

test('one login undergoing recovery does not serialize an independent login', async t => {
  const f = await pausedRecovery(t);
  const other = acquireAiAuth({ claude_token_names: [f.otherLogin] },
    { folder: f.folder, runId: 'independent', vault: f.vault });
  assert.ok(other);
  assert.deepEqual(other.env, { CLAUDE_CODE_OAUTH_TOKEN: 'other-test-only-value' });
  other.done();
  assert.equal(JSON.parse(readFileSync(f.lock, 'utf8')).run_id, 'original');
  await f.finish();
  await assertLiveSuccessor(f);
});
