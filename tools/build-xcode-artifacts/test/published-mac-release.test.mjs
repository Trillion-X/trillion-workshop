import { deploymentInputs } from '../build/release-a-mac-app.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync, statSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { requestOf, makeUnder, sourceOrigin, admissionCommand, releaseInput, checkedRelease, runRelease, retainOwnerOutput, keepNativeInput, placesOf, admitted, command } from '../build/release-a-mac-app.mjs';

test('managed release binds the Apple spec and checks signed destination bytes', { skip: process.platform !== 'darwin' }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'managed-mac-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'applications/apple');
  const signed = join(root, 'Contents/Resources');
  for (const folder of [source, signed]) mkdirSync(folder, { recursive: true });
  const spec = join(source, 'macos.yml');
  writeFileSync(spec, 'managed');
  writeFileSync(join(source, 'share-goes-to.json'), 'profile');
  const resource = join(signed, 'share-goes-to.json');
  const selected = await deploymentInputs(root);
  assert.equal(selected.spec, spec);
  assert.notEqual(selected.spec_blake3, selected.resource_blake3);
  await assert.rejects(deploymentInputs(root, root), /physical path/);
  writeFileSync(resource, 'needs-setup');
  await assert.rejects(deploymentInputs(root, root), /signed share destination/);
  writeFileSync(resource, 'profile');
  assert.deepEqual(await deploymentInputs(root, root), selected);
  assert.throws(() => requestOf({ ...request(), spec }), /no field/);
});

const request = () => ({ operation: 'plan', app_commit: 'a'.repeat(40), engine_commit: 'b'.repeat(40),
  workshop_commit: 'c'.repeat(40), actor: 'ai:test-release', prior_run: 'prior-native-run' });

test('a real failed release command retains its actual exit and bounded output without changing the deadline', async () => {
  const script = "process.stdout.write('x'.repeat(70000)); process.stderr.write('real command refusal'); process.exitCode = 23;";
  await assert.rejects(command(process.execPath, ['-e', script]), error => {
    const detail = JSON.parse(error.message.slice('The release command failed: '.length));
    assert.equal(detail.program, process.execPath);
    assert.deepEqual(detail.args, ['-e', script]);
    assert.ok(Number.isInteger(detail.pid) && detail.pid > 0);
    assert.equal(detail.code, 23);
    assert.equal(detail.signal, null);
    assert.equal(detail.killed, false);
    assert.equal(detail.timeout_ms, 60000);
    assert.ok(detail.elapsed_ms >= 0);
    assert.deepEqual(detail.stdout, { bytes: 70000, tail: 'x'.repeat(65536), truncated: true });
    assert.deepEqual(detail.stderr, { bytes: 20, tail: 'real command refusal', truncated: false });
    assert.equal(error.cause.code, 23);
    return true;
  });
});

test('a real timed-out release command retains its actual termination and elapsed time', async () => {
  await assert.rejects(command(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 500 }), error => {
    const detail = JSON.parse(error.message.slice('The release command failed: '.length));
    assert.ok(Number.isInteger(detail.pid) && detail.pid > 0);
    assert.equal(detail.code, null);
    assert.equal(detail.signal, 'SIGTERM');
    assert.equal(detail.killed, true);
    assert.equal(detail.timeout_ms, 500);
    assert.ok(detail.elapsed_ms >= 500);
    assert.deepEqual(detail.stdout, { bytes: 0, tail: '', truncated: false });
    assert.deepEqual(detail.stderr, { bytes: 0, tail: '', truncated: false });
    assert.equal(error.cause.signal, 'SIGTERM');
    return true;
  });
});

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
  assert.match(value.request, /preceding native attempt prior-native-run; retain its recorded outcome/);
  assert.doesNotMatch(value.request, /failed before its first step/);
  assert.equal(value.work_place, '/owned/app');
  assert.equal(value.app_commit, input.app_commit);
  assert.equal(value.engine_commit, input.engine_commit);
  assert.deepEqual(value.expect_entitlements['Contents/Helpers/trillion'], ['com.apple.security.cs.allow-unsigned-executable-memory']);
  assert.equal(Object.hasOwn(value, 'answers'), false);
});

test('native input is kept once in the physical owner folder and never placed in command arguments', () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mac-release-input-')));
  try {
    const value = releaseInput(request(), '/owned/app', '/owned/workshop', { engine: '/owned/engine', host_events: '/owned/events' });
    const argument = keepNativeInput(work, value);
    assert.equal(argument, '@' + join(work, 'release-input.json'));
    assert.deepEqual(JSON.parse(readFileSync(argument.slice(1), 'utf8')), value);
    assert.equal(statSync(argument.slice(1)).mode & 0o777, 0o600);
    assert.throws(() => keepNativeInput(work, { changed: true }), /EEXIST/);
    assert.deepEqual(JSON.parse(readFileSync(argument.slice(1), 'utf8')), value);
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test('the real admission supervisor and installed wf read the kept @FILE before refusing a fixture input schema', {
  skip: !process.env.TRILLION_PROVE_MAC_RELEASE_INPUT,
}, async () => {
  const input = JSON.parse(process.env.TRILLION_PROVE_MAC_RELEASE_INPUT);
  const paths = placesOf(input);
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mac-release-supervised-input-')));
  try {
    // A local fixture is deliberately impossible to start with this input. The
    // real wf input-schema refusal precedes make_run, so this proves its actual
    // supervised parser without making a native run, answer, build or release.
    const definition = join(work, 'input-schema-fixture.json');
    writeFileSync(definition, JSON.stringify({ id: 'workflow:test-supervised-release-file-input',
      input_schema: { type: 'object', properties: { transport_probe: { type: 'string', const: 'expected-schema-value' } },
        required: ['transport_probe'], additionalProperties: false }, steps: [], edges: [] }), { mode: 0o600 });
    const argument = keepNativeInput(work, { transport_probe: 'deliberately-refused-value' });
    const log = join(work, 'supervised-input.log'), nativeHome = join(work, 'native-state');
    await assert.rejects(admitted(paths, [paths.wf, 'start', definition, argument], {
      cwd: process.cwd(), env: { ...process.env, WF_ACTOR: input.actor, WF_CONFIG: paths.config,
        WF_HOME: nativeHome, WF_WORKSHOP_PLACE: process.cwd(),
        WF_WORKSHOP_COMMIT: execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() }, log,
    }), /existing release owner ended with 1/);
    const evidence = readFileSync(log, 'utf8');
    assert.match(evidence, /input\.transport_probe/);
    assert.match(evidence, /no run folder was written/);
    assert.match(evidence, /worker_exit=1 process_group_stopped=true/);
    assert.doesNotMatch(evidence, /the input is a JSON object/);
    assert.ok(!existsSync(join(nativeHome, 'runs')) || readdirSync(join(nativeHome, 'runs')).length === 0);
  } finally { rmSync(work, { recursive: true, force: true }); }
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
