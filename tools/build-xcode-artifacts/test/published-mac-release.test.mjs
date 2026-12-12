import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { requestOf, makeUnder, sourceOrigin, admissionCommand, releaseInput, checkedRelease, runRelease, retainOwnerOutput } from '../build/release-a-mac-app.mjs';

const request = () => ({ operation: 'plan', app_commit: 'a'.repeat(40), engine_commit: 'b'.repeat(40),
  workshop_commit: 'c'.repeat(40), actor: 'ai:test-release', prior_run: 'prior-native-run' });

test('remote input selects exact published commits, never commands, executable paths or identities to borrow', () => {
  assert.equal(requestOf(request()).actor, 'ai:test-release');
  for (const addition of [{ command: 'sh' }, { script: 'echo' }, { wf: '/tmp/wf' }, { app_repository: '/tmp/repo' }, { env: {} }, { operation: 'install-anything' }]) {
    assert.throws(() => requestOf({ ...request(), ...addition }));
  }
  for (const value of ['main', 'a'.repeat(39), 'A'.repeat(40), '../main']) assert.throws(() => requestOf({ ...request(), engine_commit: value }));
  for (const actor of ['person:jibran', '', 'ai:x\nother']) assert.throws(() => requestOf({ ...request(), actor }));
});

test('each source must be the declared GitHub repository without an embedded credential or another host', () => {
  assert.equal(sourceOrigin('app', 'https://github.com/Trillion-X/trillion-apps.git'), true);
  assert.equal(sourceOrigin('engine', 'git@github.com:Trillion-X/trillion-x.git'), true);
  for (const origin of ['https://token@github.com/Trillion-X/trillion-apps.git', 'https://github.com.evil.test/Trillion-X/trillion-apps.git',
    'https://github.com/other/trillion-apps.git', '/some/local/source']) assert.equal(sourceOrigin('app', origin), false);
});

test('release-owned folders reject traversal and symlinked existing ancestors before creating children', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mac-release-test-')));
  try {
    assert.equal(makeUnder(home, 'owned/release'), join(home, 'owned/release'));
    const outside = join(home, 'outside'); mkdirSync(outside);
    symlinkSync(outside, join(home, 'alias'));
    assert.throws(() => makeUnder(home, 'alias/no-write'), /physical/);
    for (const bad of ['../outside', '/tmp', 'a//b', '.', 'a/../b']) assert.throws(() => makeUnder(home, bad));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('heavy phases use the existing committed-loader admission without a replacement slot or shell command', () => {
  const argv = ['node', '/owned/scripts/macos-keychain-state.mjs', 'held-release', '--', '/bin/sh', '/owned/scripts/build-from-main.sh', 'b'.repeat(40), 'a'.repeat(40)];
  const [program, args] = admissionCommand({ admission: '/home/dev/ai-command-center/.claude/hooks/native-heavy-work.py' }, argv);
  assert.equal(program, '/usr/bin/python3');
  assert.deepEqual(args.slice(0, 4), ['-I', '-S', '-B', '/home/dev/ai-command-center/.claude/hooks/native-heavy-work.py']);
  assert.equal(args.includes('--admission-slots-at-most'), false);
  assert.deepEqual(args.slice(args.indexOf('--') + 1), argv);
});

function context() {
  const input = request(), app = '/owned/trillion-apps';
  return { protocol: 'native-workflow-context/1', workflow: 'workflow:release-a-mac-app-with-apples-own-tools',
    input: releaseInput(input, app, '/owned/trillion-workshop', { engine: '/owned/trillion', host_events: '/owned/events.json' }),
    state: { status: 'completed', steps: { 'check-the-release': 'completed' } },
    answers: { selected: { 'check-the-release': { present: true, answer: { commit: input.app_commit,
      app_path: app + '/.build/release/Trillion.app', checks: Array.from({ length: 7 }, (_, i) => ({ check: String(i), held: true })) } } } } };
}

test('the release stays in the existing native workflow with the actual preceding attempt and paired sources', () => {
  const input = request();
  const value = releaseInput(input, '/owned/app', '/owned/workshop', { engine: '/owned/engine', host_events: '/owned/events' });
  assert.equal(value.continues_run, input.prior_run);
  assert.equal(value.work_place, '/owned/app');
  assert.equal(value.app_commit, input.app_commit);
  assert.equal(value.engine_commit, input.engine_commit);
  assert.deepEqual(value.expect_entitlements['Contents/Helpers/trillion'], ['com.apple.security.cs.allow-unsigned-executable-memory']);
  assert.equal(Object.hasOwn(value, 'answers'), false);
});

test('staging requires the fresh accepted native check of this exact app and engine', () => {
  assert.equal(checkedRelease(request(), context(), '/owned/trillion-apps').commit, request().app_commit);
  for (const change of [
    c => c.state.status = 'paused', c => c.state.steps['check-the-release'] = 'stale',
    c => c.input.engine_commit = 'd'.repeat(40), c => c.input.app_commit = 'e'.repeat(40),
    c => c.answers.selected['check-the-release'].present = false,
    c => c.answers.selected['check-the-release'].answer.checks[0].held = false,
    c => c.answers.selected['check-the-release'].answer.checks.pop(),
    c => c.answers.selected['check-the-release'].answer.app_path = '/unrelated/Trillion.app',
    c => c.protocol = 'made-up', c => c.workflow = 'workflow:another',
  ]) { const value = context(); change(value); assert.throws(() => checkedRelease(request(), value, '/owned/trillion-apps')); }
});

test('inspect has no release side effects and a different platform is refused before a build', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mac-release-platform-')));
  try {
    await assert.rejects(runRelease(request(), { home, platform: 'linux' }), /macOS/);
    const shown = await runRelease({ ...request(), operation: 'inspect' }, { home, platform: 'darwin' });
    assert.deepEqual(shown.receipts, {});
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('the current Mac resolves the declared release, native config, admission and exact published sources', {
  skip: !process.env.TRILLION_PROVE_MAC_RELEASE_INPUT,
}, async () => {
  const result = await runRelease(JSON.parse(process.env.TRILLION_PROVE_MAC_RELEASE_INPUT));
  assert.equal(result.operation, 'plan');
  assert.equal(result.workflow, 'workflow:release-a-mac-app-with-apples-own-tools');
  for (const role of ['app', 'engine', 'workshop']) assert.match(result.sources[role].commit, /^[0-9a-f]{40}$/);
});

// This is an output-transport test, with no release, signing key, or admission claim.
test('a large successful owner log is streamed fully without terminating work or retaining it all in memory', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'mac-release-log-')));
  try {
    const log = join(folder, 'owner.log'), count = 9 * 1024 * 1024;
    const script = "process.stdout.write(Buffer.alloc(" + count + ",120));process.stderr.write(Buffer.alloc(" + count + ",121));process.stdout.write('finished-successfully');";
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    const result = await retainOwnerOutput(child, { log });
    assert.equal(result.code, 0);
    assert.equal(result.signal, null);
    assert.equal(statSync(log).size, 2 * count + Buffer.byteLength('finished-successfully'));
    assert.equal(result.stdout_truncated, true);
    assert.equal(result.stderr_truncated, true);
    assert.equal(Buffer.byteLength(result.stdout), 64 * 1024);
    assert.equal(Buffer.byteLength(result.stderr), 64 * 1024);
    assert.ok(result.stdout.endsWith('finished-successfully'));
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
