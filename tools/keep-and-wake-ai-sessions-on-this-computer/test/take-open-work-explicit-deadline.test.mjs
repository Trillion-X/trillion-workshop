// The dedicated worker is retired. Its former positive execution cases remain in Git history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { recoverOwnedRuns, runPass } from '../harness/take-open-work.mjs';
import { acquireAiAuth } from '../harness/ai-auth.mjs';
import { keepRunValues } from '../harness/vault-value.mjs';

test('retired pass and recovery refuse before inspecting input, with or without a deadline', async () => {
  for (const deadline of [null, 0.002]) {
    const input = new Proxy({ settings: { run_timeout_minutes: deadline } }, {
      get() { assert.fail('retired coordinator inspected caller input'); }
    });
    await assert.rejects(runPass(input), /Dedicated task taker retired/);
    await assert.rejects(recoverOwnedRuns(input), /Dedicated task taker retired/);
  }
});

test('no requested deadline does not turn an occupied login into a reusable lock', t => {
  const folder = tempFolder(join(tmpdir(), 'explicit-original-deadline-'));
  const login = 'deadline-test-inert-login';
  keepRunValues({ [login]: 'test-only-inert-value' });
  const pool = { claude_token_names: [login] }, vault = { from: 'run mounts' };
  const held = acquireAiAuth(pool, { folder, runId: 'existing-use', vault, staleMs: Infinity });
  assert.ok(held);
  t.after(() => held.done());
  const lock = join(folder, 'auth-locks', login);
  const old = new Date('2000-01-01T00:00:00.000Z');
  utimesSync(lock, old, old);
  assert.equal(acquireAiAuth(pool, { folder, runId: 'another-use', vault, staleMs: Infinity }), null);
  assert.ok(existsSync(lock), 'the earlier use retains the same login');
});
