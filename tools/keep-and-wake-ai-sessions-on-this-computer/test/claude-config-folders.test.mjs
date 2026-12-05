import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeConfigFolders } from '../harness/claude-config-folders.mjs';
import { dispatchCloudSessions } from '../harness/read-cloud-sessions.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'claude-account-inventory-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = (name, marker = true) => {
    mkdirSync(join(home, name));
    // Deliberately invalid JSON: inventory must not parse or read account contents.
    if (marker) writeFileSync(join(home, name, '.claude.json'), 'not account data');
  };
  return { home, folder };
}

test('accounts includes normal and suffixed Claude folders, using the root marker for the default account', t => {
  const { home, folder } = fixture(t);
  folder('.claude', false);
  writeFileSync(join(home, '.claude.json'), 'not account data');
  folder('.claude-work');
  folder('.claude_personal');
  assert.deepEqual(claudeConfigFolders({ home }), { folders: ['.claude', '.claude-work', '.claude_personal'], count: 3 });
});

test('accounts requires a marker for each folder and excludes lookalikes, files and symlinked directories', t => {
  const { home, folder } = fixture(t);
  folder('.claude-good');
  folder('.claude-unconfigured', false);
  folder('xclaude-work');
  folder('\\xclaude-work');
  folder('.claudex');
  folder('.claude-');
  folder('.claude-deep.name');
  writeFileSync(join(home, '.claude-file'), '{}');
  symlinkSync(join(home, '.claude-good'), join(home, '.claude-link'), 'dir');
  assert.deepEqual(claudeConfigFolders({ home }), { folders: ['.claude-good'], count: 1 });
});

test('an existing credentials file alone is not an account marker', t => {
  const { home, folder } = fixture(t);
  folder('.claude', false);
  writeFileSync(join(home, '.claude', '.credentials.json'), 'synthetic private content');
  assert.deepEqual(claudeConfigFolders({ home }), { folders: [], count: 0 });
});

test('the real accounts dispatcher returns the inventory unchanged without authenticating or requesting a session', async t => {
  const { home, folder } = fixture(t);
  folder('.claude');
  const output = [];
  const noSecretRead = () => { throw new Error('accounts must not authenticate or send a request'); };
  const result = await dispatchCloudSessions(['accounts'], {
    accounts: () => claudeConfigFolders({ home }), authenticate: noSecretRead, request: noSecretRead,
    print: line => output.push(JSON.parse(line)),
  });
  assert.deepEqual(result, { folders: ['.claude'], count: 1 });
  assert.deepEqual(output, [result]);
  await assert.rejects(dispatchCloudSessions(['accounts', '.claude'], { accounts: noSecretRead }), /usage: accounts/);
});
