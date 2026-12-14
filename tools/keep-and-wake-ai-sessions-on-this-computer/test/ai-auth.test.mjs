// The logins one AI run uses (harness/ai-auth.mjs) and the vault command they read and write (harness/vault-value.mjs),
// against a fake vault command: a script that keeps each value as a file in a folder the test makes. No secret is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, utimesSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquireAiAuth, recoverAiAuth } from '../harness/ai-auth.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readVaultValue, writeVaultValue } from '../harness/vault-value.mjs';
import { mergeSettings, recoverOwnedRuns, startedRecords } from '../harness/take-open-work.mjs';

const FAKE_VAULT = `
const fs = require('node:fs');
const path = require('node:path');
const [store, verb, name, file] = process.argv.slice(2);
const kept = path.join(store, name);
// Like the engine: startup events first, and a read refused unless descriptor 3 is a real pipe (not a socket pair).
process.stderr.write('product-settings event=undeclared-sections count=1\\n');
if (verb === 'read') {
  if (!fs.fstatSync(3).isFIFO()) { process.stderr.write('descriptor 3 is not a pipe\\n'); process.exit(5); }
  if (!fs.existsSync(kept)) { process.stderr.write('no such value\\n'); process.exit(3); }
  fs.writeSync(3, fs.readFileSync(kept));
} else if (verb === 'put') {
  if (process.env.FAKE_PUT_FAILS) { process.stderr.write('put refused\\n'); process.exit(4); }
  fs.copyFileSync(file, kept);
  if (process.env.FAKE_PUT_REPLY_LOST) { process.stderr.write('reply lost after put\\n'); process.exit(7); }
}
`;

function fixture({ values = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ai-auth-test-'));
  const store = join(root, 'store');
  const state = join(root, 'state');
  mkdirSync(store);
  mkdirSync(state);
  for (const [name, text] of Object.entries(values)) writeFileSync(join(store, name), text);
  const script = join(root, 'fake-vault.cjs');
  writeFileSync(script, FAKE_VAULT);
  const vault = { command: [process.execPath, script, store], env: {} };
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { root, store, state, vault, cleanup };
}

// The fake command takes [store, verb, name, file]; readVaultValue and writeVaultValue pass the verb and name after the
// command's own leading words, so the store is one of those leading words.
const vaultOf = ({ vault, store }) => ({ command: [...vault.command.slice(0, 2), store] });

test('an AI with no login row runs on its own sign-in: no folder is made and no environment is added', () => {
  const f = fixture();
  try {
    const auth = acquireAiAuth(undefined, { folder: f.state, runId: 'r1', vault: vaultOf(f), staleMs: 1000 });
    assert.deepEqual(auth.env, {});
    auth.done();
    assert.equal(existsSync(join(f.state, 'auth-locks')), false);
  } finally { f.cleanup(); }
});

test('a Claude run takes the first free token into its environment, and the next run takes the next', () => {
  const f = fixture({ values: { 'claude-subscription-token-1': 'tok-one\n', 'claude-subscription-token-2': 'tok-two' } });
  try {
    const vault = vaultOf(f);
    const auth = { claude_token_names: ['claude-subscription-token-1', 'claude-subscription-token-2'] };
    const first = acquireAiAuth(auth, { folder: f.state, runId: 'a', vault, staleMs: 60000 });
    assert.deepEqual(first.env, { CLAUDE_CODE_OAUTH_TOKEN: 'tok-one' });
    const second = acquireAiAuth(auth, { folder: f.state, runId: 'b', vault, staleMs: 60000 });
    assert.deepEqual(second.env, { CLAUDE_CODE_OAUTH_TOKEN: 'tok-two' });
    assert.equal(acquireAiAuth(auth, { folder: f.state, runId: 'c', vault, staleMs: 60000 }), null, 'every token in use: no run starts');
    first.done();
    const again = acquireAiAuth(auth, { folder: f.state, runId: 'd', vault, staleMs: 60000 });
    assert.deepEqual(again.env, { CLAUDE_CODE_OAUTH_TOKEN: 'tok-one' }, 'a finished run frees its token');
    second.done();
    again.done();
  } finally { f.cleanup(); }
});

test('a Codex run gets a private CODEX_HOME with the login, and an unchanged login is not written back', () => {
  const login = JSON.stringify({ auth_mode: 'chatgpt', tokens: { refresh_token: 'r1' } });
  const f = fixture({ values: { 'codex-subscription-auth-1': login } });
  try {
    const vault = vaultOf(f);
    const auth = acquireAiAuth({ codex_login: 'codex-subscription-auth-1' }, { folder: f.state, runId: 'run-x', vault, staleMs: 60000 });
    const home = auth.env.CODEX_HOME;
    assert.equal(home, join(f.state, 'codex-homes', 'run-x'));
    assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), login);
    assert.equal((statSync(join(home, 'auth.json')).mode & 0o777), 0o600);
    assert.equal((statSync(home).mode & 0o777), 0o700);
    auth.done();
    assert.equal(existsSync(home), false, 'the run folder is removed');
    assert.equal(readFileSync(join(f.store, 'codex-subscription-auth-1'), 'utf8'), login);
  } finally { f.cleanup(); }
});

test('Codex takes the first free login from a pool, and each login is written back under its own name', () => {
  const f = fixture({ values: { 'codex-subscription-auth-1': '{"n":"one"}', 'codex-subscription-auth-2': '{"n":"two"}' } });
  try {
    const vault = vaultOf(f);
    const pool = { codex_logins: ['codex-subscription-auth-1', 'codex-subscription-auth-2'] };
    const first = acquireAiAuth(pool, { folder: f.state, runId: 'p1', vault, staleMs: 60000 });
    assert.equal(readFileSync(join(first.env.CODEX_HOME, 'auth.json'), 'utf8'), '{"n":"one"}');
    const second = acquireAiAuth(pool, { folder: f.state, runId: 'p2', vault, staleMs: 60000 });
    assert.equal(readFileSync(join(second.env.CODEX_HOME, 'auth.json'), 'utf8'), '{"n":"two"}');
    assert.equal(acquireAiAuth(pool, { folder: f.state, runId: 'p3', vault, staleMs: 60000 }), null, 'both logins in use');
    writeFileSync(join(second.env.CODEX_HOME, 'auth.json'), '{"n":"two-refreshed"}');
    second.done();
    assert.equal(readFileSync(join(f.store, 'codex-subscription-auth-2'), 'utf8'), '{"n":"two-refreshed"}');
    assert.equal(readFileSync(join(f.store, 'codex-subscription-auth-1'), 'utf8'), '{"n":"one"}', 'the other login is untouched');
    first.done();
  } finally { f.cleanup(); }
});

test('a Codex run keeps its chats in the AI\'s chats folder, so they outlive the run while its login does not', () => {
  const f = fixture({ values: { 'codex-subscription-auth-1': '{"n":"one"}' } });
  try {
    const vault = vaultOf(f);
    const chats = join(f.root, 'kept-chats');
    const run = acquireAiAuth({ codex_logins: ['codex-subscription-auth-1'], chats_folder: chats }, { folder: f.state, runId: 'c1', vault, staleMs: 60000 });
    mkdirSync(join(run.env.CODEX_HOME, 'sessions', '2026', '11', '22'), { recursive: true });
    writeFileSync(join(run.env.CODEX_HOME, 'sessions', '2026', '11', '22', 'rollout-x-s1.jsonl'), '{"type":"thread.started"}\n');
    run.done();
    assert.equal(existsSync(run.env.CODEX_HOME), false, 'the run\'s private home (its login) is removed');
    assert.equal(readFileSync(join(chats, '2026', '11', '22', 'rollout-x-s1.jsonl'), 'utf8'), '{"type":"thread.started"}\n', 'its chat is kept');
    const next = acquireAiAuth({ codex_logins: ['codex-subscription-auth-1'], chats_folder: chats }, { folder: f.state, runId: 'c2', vault, staleMs: 60000 });
    assert.equal(existsSync(join(next.env.CODEX_HOME, 'sessions', '2026', '11', '22', 'rollout-x-s1.jsonl')), true, 'the next run sees the chat to resume');
    next.done();
    const plain = acquireAiAuth({ codex_logins: ['codex-subscription-auth-1'] }, { folder: f.state, runId: 'c3', vault, staleMs: 60000 });
    assert.equal(existsSync(join(plain.env.CODEX_HOME, 'sessions')), false, 'with no chats folder nothing is linked');
    plain.done();
  } finally { f.cleanup(); }
});

test('a refreshed Codex login is written back to the vault before its lock is released', () => {
  const f = fixture({ values: { 'codex-subscription-auth-1': '{"tokens":{"refresh_token":"old"}}' } });
  try {
    const vault = vaultOf(f);
    const login = { codex_login: 'codex-subscription-auth-1' };
    const auth = acquireAiAuth(login, { folder: f.state, runId: 'refresh', vault, staleMs: 60000 });
    writeFileSync(join(auth.env.CODEX_HOME, 'auth.json'), '{"tokens":{"refresh_token":"new"}}');
    auth.done();
    assert.equal(readFileSync(join(f.store, 'codex-subscription-auth-1'), 'utf8'), '{"tokens":{"refresh_token":"new"}}');
    assert.equal(existsSync(join(f.state, 'auth-locks', 'codex-subscription-auth-1')), false, 'lock released after the write');
  } finally { f.cleanup(); }
});

test('one Codex login is used by one run at a time, and a failed write-back keeps the lock and the new token', () => {
  const f = fixture({ values: { 'codex-subscription-auth-1': '{"n":1}' } });
  try {
    const vault = vaultOf(f);
    const login = { codex_login: 'codex-subscription-auth-1' };
    const auth = acquireAiAuth(login, { folder: f.state, runId: 'one', vault, staleMs: 60000 });
    assert.equal(acquireAiAuth(login, { folder: f.state, runId: 'two', vault, staleMs: 60000 }), null);
    writeFileSync(join(auth.env.CODEX_HOME, 'auth.json'), '{"n":2}');
    process.env.FAKE_PUT_FAILS = '1';
    try { assert.throws(() => auth.done(), /did not keep codex-subscription-auth-1 \(exit 4: put refused\)/); }
    finally { delete process.env.FAKE_PUT_FAILS; }
    assert.equal(existsSync(join(f.state, 'auth-locks', 'codex-subscription-auth-1')), true, 'the lock stays');
    assert.equal(readFileSync(join(auth.env.CODEX_HOME, 'auth.json'), 'utf8'), '{"n":2}', 'the refreshed login stays for recovery');
  } finally { f.cleanup(); }
});

test('an old legacy lock without worker/writeback evidence remains held rather than guessed abandoned from its age', () => {
  const f = fixture({ values: { 'codex-subscription-auth-1': '{"n":1}' } });
  try {
    const vault = vaultOf(f);
    const lock = join(f.state, 'auth-locks', 'codex-subscription-auth-1');
    mkdirSync(lock, { recursive: true });
    const old = new Date(Date.now() - 3600_000);
    utimesSync(lock, old, old);
    const auth = acquireAiAuth({ codex_login: 'codex-subscription-auth-1' }, { folder: f.state, runId: 'after', vault, staleMs: 60000 });
    assert.equal(auth, null, 'age cannot establish that the worker ended or its refreshed login was kept');
    assert.deepEqual(recoverAiAuth({ folder: f.state, vault }), []);
    assert.equal(existsSync(lock), true);
  } finally { f.cleanup(); }
});

test('an old login remains exclusive while its recorded worker survives a killed coordinator, then its refresh is recovered before reuse', async t => {
  const f = fixture({ values: { 'codex-subscription-auth-1': '{"n":"original"}' } });
  t.after(f.cleanup);
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { worker.kill('SIGKILL'); } catch {} });
  const module = new URL('../harness/ai-auth.mjs', import.meta.url).href;
  const vault = vaultOf(f), login = { codex_login: 'codex-subscription-auth-1' };
  const coordinator = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { acquireAiAuth } from ${JSON.stringify(module)};
    import { writeFileSync } from 'node:fs';
    const auth = acquireAiAuth(${JSON.stringify(login)}, {folder:${JSON.stringify(f.state)},runId:'killed-owner',vault:${JSON.stringify(vault)}});
    auth.started(${worker.pid});
    writeFileSync(auth.env.CODEX_HOME+'/auth.json', '{"n":"refreshed"}');
    process.kill(process.pid,'SIGKILL');
  `], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(coordinator.signal, 'SIGKILL', coordinator.stderr);
  const lock = join(f.state, 'auth-locks', 'codex-subscription-auth-1');
  const old = new Date(Date.now() - 86400_000); utimesSync(lock, old, old);
  assert.deepEqual(recoverAiAuth({ folder: f.state, vault }), []);
  assert.equal(acquireAiAuth(login, { folder: f.state, runId: 'must-not-steal', vault, staleMs: 1 }), null);
  assert.equal(readFileSync(join(f.store, 'codex-subscription-auth-1'), 'utf8'), '{"n":"original"}');
  const exited = once(worker, 'close'); worker.kill('SIGTERM'); await exited;
  assert.deepEqual(recoverAiAuth({ folder: f.state, vault }), ['killed-owner']);
  assert.equal(readFileSync(join(f.store, 'codex-subscription-auth-1'), 'utf8'), '{"n":"refreshed"}');
  const next = acquireAiAuth(login, { folder: f.state, runId: 'after-recovery', vault });
  assert.equal(readFileSync(join(next.env.CODEX_HOME, 'auth.json'), 'utf8'), '{"n":"refreshed"}');
  next.done();
});

test('an ended durable receipt recovers failed login writeback without waiting for the still-live coordinator to disappear', () => {
  const f = fixture({ values: { 'codex-subscription-auth-1': '{"n":1}' } });
  try {
    const vault = vaultOf(f), login = { codex_login: 'codex-subscription-auth-1' };
    const auth = acquireAiAuth(login, { folder: f.state, runId: 'writeback-pending', vault });
    writeFileSync(join(auth.env.CODEX_HOME, 'auth.json'), '{"n":2}');
    const record = { auth_use: auth.receipt, ended_at: '2026-12-04T12:00:00Z' };
    process.env.FAKE_PUT_FAILS = '1';
    try {
      assert.throws(() => auth.done(), /did not keep/);
      assert.deepEqual(recoverAiAuth({ folder: f.state, vault, records: [record] }), []);
      assert.equal(acquireAiAuth(login, { folder: f.state, runId: 'blocked', vault }), null);
    } finally { delete process.env.FAKE_PUT_FAILS; }
    assert.deepEqual(recoverAiAuth({ folder: f.state, vault, records: [record] }), ['writeback-pending']);
    assert.equal(readFileSync(join(f.store, 'codex-subscription-auth-1'), 'utf8'), '{"n":2}');
    const next = acquireAiAuth(login, { folder: f.state, runId: 'successor', vault });
    assert.throws(() => auth.done(), /owner changed/);
    assert.equal(acquireAiAuth(login, { folder: f.state, runId: 'still-exclusive', vault }), null);
    next.done();
  } finally { f.cleanup(); }
});

test('a lost accepted login-writeback reply retains and replays the same refresh before another use', () => {
  const f = fixture({ values: { 'codex-subscription-auth-1': '{"n":1}' } });
  try {
    const vault = vaultOf(f), login = { codex_login: 'codex-subscription-auth-1' };
    const auth = acquireAiAuth(login, { folder: f.state, runId: 'lost-put', vault });
    writeFileSync(join(auth.env.CODEX_HOME, 'auth.json'), '{"n":2}');
    process.env.FAKE_PUT_REPLY_LOST = '1';
    try { assert.throws(() => auth.done(), /reply lost after put/); }
    finally { delete process.env.FAKE_PUT_REPLY_LOST; }
    assert.equal(readFileSync(join(f.store, 'codex-subscription-auth-1'), 'utf8'), '{"n":2}');
    assert.equal(acquireAiAuth(login, { folder: f.state, runId: 'must-wait', vault }), null);
    assert.deepEqual(recoverAiAuth({ folder: f.state, vault, records: [{ auth_use: auth.receipt, ended_at: '2026-12-04T12:00:00Z' }] }), ['lost-put']);
    assert.equal(readFileSync(join(f.store, 'codex-subscription-auth-1'), 'utf8'), '{"n":2}');
    assert.equal(existsSync(auth.env.CODEX_HOME), false);
  } finally { f.cleanup(); }
});

test('the existing recovery pass settles the exact original login obligation and clears only its pending receipt', async t => {
  const f = fixture({ values: { 'codex-subscription-auth-1': '{"n":1}' } });
  t.after(f.cleanup);
  const vault = vaultOf(f), pool = { codex_login: 'codex-subscription-auth-1' };
  const auth = acquireAiAuth(pool, { folder: f.state, runId: 'pending-original', vault });
  writeFileSync(join(auth.env.CODEX_HOME, 'auth.json'), '{"n":2}');
  const records = startedRecords(f.state), id = 'record:calendar-task:inert-login-obligation';
  records.claim({ handoff_id: id, auth_use: auth.receipt, ended_at: '2026-12-04T12:00:00Z',
    login_write_pending: true, login_finished: false });
  const call = async () => { throw new Error('No task ownership or account call is needed to settle this login.'); };
  process.env.FAKE_PUT_FAILS = '1';
  try {
    await recoverOwnedRuns({ settings: { state_folder: f.state, vault }, call });
    assert.equal(records.one(id).login_write_pending, true);
    assert.equal(records.one(id).login_finished, false);
    assert.equal(acquireAiAuth(pool, { folder: f.state, runId: 'must-wait', vault }), null);
  } finally { delete process.env.FAKE_PUT_FAILS; }
  await recoverOwnedRuns({ settings: { state_folder: f.state, vault }, call });
  assert.equal(records.one(id).auth_use.run_id, 'pending-original');
  assert.equal(records.one(id).login_write_pending, false);
  assert.equal(records.one(id).login_finished, true);
  assert.equal(readFileSync(join(f.store, 'codex-subscription-auth-1'), 'utf8'), '{"n":2}');
  assert.equal(existsSync(auth.env.CODEX_HOME), false);
  const successor = acquireAiAuth(pool, { folder: f.state, runId: 'following', vault });
  assert.equal(readFileSync(join(successor.env.CODEX_HOME, 'auth.json'), 'utf8'), '{"n":2}');
  successor.done();
});

test('a vault that does not answer names its status and the line that says why (not its startup event), and takes nothing', () => {
  const f = fixture();
  try {
    const vault = vaultOf(f);
    assert.throws(() => readVaultValue(vault, 'missing'), /did not give missing \(exit 3: no such value\)/);
    assert.throws(() => acquireAiAuth({ claude_token_names: ['missing'] }, { folder: f.state, runId: 'x', vault, staleMs: 60000 }), /did not give missing/);
    assert.equal(existsSync(join(f.state, 'auth-locks', 'missing')), false, 'a lock is not left behind when the read fails');
    assert.throws(() => writeVaultValue(vault, 'made', join(f.root, 'no-such-file')), /did not keep made/);
  } finally { f.cleanup(); }
});

test('a computer config overlays the shared settings: objects merge, arrays and values are replaced', () => {
  const shared = { use_ai: 'claude', account: { pins: ['f596fa0076f6c620'], timeout_seconds: 120 }, ais: [{ id: 'claude' }] };
  const own = { account: { pins: ['computer-two'] }, vault: { command: ['x'] }, ais: [{ id: 'codex' }] };
  const merged = mergeSettings(shared, own);
  assert.deepEqual(merged.account, { pins: ['computer-two'], timeout_seconds: 120 });
  assert.deepEqual(merged.vault, { command: ['x'] });
  assert.deepEqual(merged.ais, [{ id: 'codex' }]);
  assert.equal(merged.use_ai, 'claude');
  assert.deepEqual(mergeSettings(shared, {}), shared, 'no own config leaves the shared settings as they are');
});
