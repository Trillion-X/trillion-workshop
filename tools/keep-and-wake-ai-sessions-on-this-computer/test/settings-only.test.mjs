// The existing settings writer can update a running worker without starting one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keepRunSettings, keepSettingsOnly } from '../harness/take-open-work-in-a-run.mjs';

const ENTRY = fileURLToPath(new URL('../harness/take-open-work-in-a-run.mjs', import.meta.url));
const DATA = fileURLToPath(new URL('../harness/take-open-work.json', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const BEFORE = { computer_name: 'Fixture computer', chosen_ai: 'first', then_ai: [], ais: [{ id: 'first', command: ['a-program', '{prompt}'] }], nested: { retained: ['one', 'two'] } };
const AFTER = { ...BEFORE, then_ai: ['second'], ais: [...BEFORE.ais, { id: 'second', command: ['another-program', '{prompt}'] }] };
const fixture = t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'task-settings-only-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = keepRunSettings(BEFORE, folder);
  return { folder, path, before: readFileSync(path), expected_sha256: sha(readFileSync(path)) };
};
const run = (entry, folder, request, more = []) => spawnSync(process.execPath,
  [entry, '--keep-settings-only', '--home', folder, ...more],
  { input: typeof request === 'string' ? request : JSON.stringify(request), encoding: 'utf8', timeout: 5000 });
const answer = child => JSON.parse(child.stdout.trim());

test('the actual settings-only entry exits without run arguments or any login and handler modules', t => {
  const f = fixture(t), isolated = join(f.folder, 'isolated-owner');
  mkdirSync(isolated);
  const entry = join(isolated, 'take-open-work-in-a-run.mjs');
  copyFileSync(ENTRY, entry); copyFileSync(DATA, join(isolated, 'take-open-work.json'));
  // No vault-value, chosen-ai or wake-handler modules exist here. Reaching normal startup cannot pass this check.
  const child = run(entry, f.folder, { settings: AFTER, expected_sha256: f.expected_sha256 });
  assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr);
  const result = answer(child);
  assert.equal(result.worker_started, false); assert.equal(result.kept, true);
  assert.equal(result.path, f.path); assert.equal(result.previous_sha256, f.expected_sha256);
  assert.equal(result.sha256, sha(readFileSync(f.path))); assert.equal(result.readback_sha256, result.sha256);
  assert.deepEqual(JSON.parse(readFileSync(f.path)), AFTER);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dirname(f.path)), ['take-open-work.computer.json']);
  assert.equal(child.stdout.includes('another-program'), false, 'the answer never contains settings or commands');
});

test('a stale expected digest refuses without changing settings or retained state', t => {
  const f = fixture(t), resting = join(dirname(f.path), 'resting.json'), claims = join(dirname(f.path), 'started.json');
  writeFileSync(resting, '{"first":{"until":"2030-01-01T00:00:00Z"}}');
  writeFileSync(claims, '{"original":{"taken_by":"existing-owner"}}');
  const retained = [readFileSync(resting), readFileSync(claims)];
  const child = run(ENTRY, f.folder, { settings: AFTER, expected_sha256: '0'.repeat(64) });
  assert.equal(child.status, 3); assert.equal(answer(child).code, 'settings_changed');
  assert.equal(answer(child).outcome, 'not_changed');
  assert.deepEqual(readFileSync(f.path), f.before);
  assert.deepEqual([readFileSync(resting), readFileSync(claims)], retained);
  assert.equal(existsSync(f.path + '.write-lock'), false);
});

test('the existing writer and the conditional mode respect the same active lock', t => {
  const f = fixture(t), lock = f.path + '.write-lock';
  writeFileSync(lock, 'another writer');
  assert.throws(() => keepRunSettings(AFTER, f.folder), error => error.code === 'settings_write_busy');
  assert.throws(() => keepSettingsOnly({ settings: AFTER, expected_sha256: f.expected_sha256 }, f.folder), error => error.code === 'settings_write_busy');
  assert.deepEqual(readFileSync(f.path), f.before); assert.equal(readFileSync(lock, 'utf8'), 'another writer');
});

test('two native conditional writers cannot both accept the same old file', async t => {
  const f = fixture(t);
  const start = settings => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY, '--keep-settings-only', '--home', f.folder], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
    child.on('error', reject).on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify({ settings, expected_sha256: f.expected_sha256 }));
  });
  const alternate = { ...AFTER, chosen_ai: 'second', then_ai: ['first'] };
  const results = await Promise.all([start(AFTER), start(alternate)]);
  assert.equal(results.filter(row => row.status === 0).length, 1);
  const refused = results.find(row => row.status !== 0);
  assert.equal(refused.status, 3); assert.ok(['settings_changed', 'settings_write_busy'].includes(answer(refused).code));
  const final = JSON.parse(readFileSync(f.path));
  assert.ok([AFTER, alternate].some(settings => JSON.stringify(settings) === JSON.stringify(final)));
  assert.equal(existsSync(f.path + '.write-lock'), false);
});

test('missing or malformed digests, non-object settings and run-only input are refused before writes', t => {
  const f = fixture(t);
  for (const request of [
    { settings: AFTER }, { settings: AFTER, expected_sha256: 'bad' },
    { settings: [], expected_sha256: f.expected_sha256 }, { settings: null, expected_sha256: f.expected_sha256 },
    { settings: AFTER, expected_sha256: f.expected_sha256, logins: [{ name: 'unused' }] },
    { settings: AFTER, expected_sha256: f.expected_sha256, context: { invented: true } },
  ]) {
    const child = run(ENTRY, f.folder, request);
    assert.equal(child.status, 2); assert.equal(answer(child).outcome, 'not_changed');
    assert.deepEqual(readFileSync(f.path), f.before);
  }
  const extra = run(ENTRY, f.folder, { settings: AFTER, expected_sha256: f.expected_sha256 }, ['--program', 'must-not-start']);
  assert.equal(extra.status, 2); assert.equal(answer(extra).code, 'settings_arguments');
  assert.deepEqual(readFileSync(f.path), f.before);
});

test('malformed JSON is reported without echoing its input and no existing settings are created', t => {
  const f = fixture(t), child = run(ENTRY, f.folder, '{private_fixture_value');
  assert.equal(child.status, 2); assert.equal(child.stdout.includes('private_fixture_value'), false);
  assert.deepEqual(readFileSync(f.path), f.before);
  const absent = join(f.folder, 'absent');
  assert.throws(() => keepSettingsOnly({ settings: AFTER, expected_sha256: f.expected_sha256 }, absent));
  assert.equal(existsSync(absent), false);
});

test('a malformed kept file and symbolic links are refused without replacing their targets', t => {
  const f = fixture(t), malformed = '{broken';
  writeFileSync(f.path, malformed);
  assert.throws(() => keepSettingsOnly({ settings: AFTER, expected_sha256: sha(malformed) }, f.folder), error => error.code === 'settings_unreadable');
  assert.equal(readFileSync(f.path, 'utf8'), malformed); assert.equal(existsSync(f.path + '.write-lock'), false);
  const external = join(f.folder, 'other.json'); writeFileSync(external, JSON.stringify(BEFORE));
  rmSync(f.path); symlinkSync(external, f.path);
  assert.throws(() => keepSettingsOnly({ settings: AFTER, expected_sha256: sha(readFileSync(external)) }, f.folder), error => error.code === 'settings_not_regular');
  assert.deepEqual(JSON.parse(readFileSync(external)), BEFORE);
  rmSync(f.path); keepRunSettings(BEFORE, f.folder);
  const alias = join(f.folder, 'alias'); symlinkSync(f.folder, alias);
  assert.throws(() => keepSettingsOnly({ settings: AFTER, expected_sha256: sha(readFileSync(f.path)) }, alias), error => error.code === 'settings_path');
  assert.deepEqual(JSON.parse(readFileSync(f.path)), BEFORE);
});

test('an unchanged request reads back the same bytes and leaves no lock or temporary file', t => {
  const f = fixture(t), before = statSync(f.path);
  const result = keepSettingsOnly({ settings: BEFORE, expected_sha256: f.expected_sha256 }, f.folder);
  assert.equal(result.changed, false); assert.equal(result.readback_sha256, f.expected_sha256);
  assert.equal(statSync(f.path).ino, before.ino);
  assert.deepEqual(readdirSync(dirname(f.path)), ['take-open-work.computer.json']);
});

test('an exclusive temporary-file collision preserves the file this writer did not create', t => {
  const f = fixture(t), hook = join(f.folder, 'collision.mjs');
  writeFileSync(hook, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.openSync, write = fs.writeFileSync, close = fs.closeSync;
fs.openSync = (path, flags, ...rest) => {
  if (typeof path === 'string' && path.endsWith('.part') && flags === 'wx') {
    const fd = open(path, 'wx', 0o600);
    try { write(fd, 'another writer owns this file'); } finally { close(fd); }
  }
  return open(path, flags, ...rest);
};
syncBuiltinESMExports();
`);
  const child = spawnSync(process.execPath, ['--import', hook, ENTRY, '--keep-settings-only', '--home', f.folder],
    { input: JSON.stringify({ settings: AFTER, expected_sha256: f.expected_sha256 }), encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 1); assert.equal(answer(child).code, 'EEXIST');
  assert.equal(answer(child).outcome, 'not_changed');
  assert.deepEqual(readFileSync(f.path), f.before);
  const parts = readdirSync(dirname(f.path)).filter(name => name.endsWith('.part'));
  assert.equal(parts.length, 1); assert.equal(readFileSync(join(dirname(f.path), parts[0]), 'utf8'), 'another writer owns this file');
  assert.equal(existsSync(f.path + '.write-lock'), false);
});

test('a failed lock cleanup after publication reports written_needs_readback without claiming no write', t => {
  const f = fixture(t), hook = join(f.folder, 'cleanup.mjs');
  writeFileSync(hook, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const unlink = fs.unlinkSync;
fs.unlinkSync = path => {
  if (typeof path === 'string' && path.endsWith('.write-lock')) throw Object.assign(new Error('Fixture lock cleanup failed.'), { code: 'EACCES' });
  return unlink(path);
};
syncBuiltinESMExports();
`);
  const child = spawnSync(process.execPath, ['--import', hook, ENTRY, '--keep-settings-only', '--home', f.folder],
    { input: JSON.stringify({ settings: AFTER, expected_sha256: f.expected_sha256 }), encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 1); assert.equal(answer(child).code, 'EACCES');
  assert.equal(answer(child).kept, false); assert.equal(answer(child).outcome, 'written_needs_readback');
  assert.equal(answer(child).worker_started, false);
  assert.deepEqual(JSON.parse(readFileSync(f.path)), AFTER);
  assert.equal(existsSync(f.path + '.write-lock'), true, 'a failed cleanup is retained for review');
  assert.equal(readdirSync(dirname(f.path)).some(name => name.endsWith('.part')), false);
});
