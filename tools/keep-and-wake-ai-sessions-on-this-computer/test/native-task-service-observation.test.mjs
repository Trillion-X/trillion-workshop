import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observeNativeTaskService } from '../checks/observe-native-task-service.mjs';
import { readProcessSnapshotSync } from '../../running-programs/read-data/process-snapshot.mjs';

const NOW = new Date('2026-12-05T20:00:00.000Z');
const RESET = '2026-12-10T07:50:00.000Z';
const writeJson = (file, value) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
function fixture(t) {
  const personHome = mkdtempSync(join(tmpdir(), 'task-service-observation-'));
  t.after(() => rmSync(personHome, { recursive: true, force: true }));
  const harness = join(personHome, 'copy/tools/keep-and-wake-ai-sessions-on-this-computer/harness');
  mkdirSync(harness, { recursive: true });
  writeJson(join(harness, 'take-open-work.json'), { state_folder: '~/.trillion/take-open-work',
    ai_auth: { codex: { codex_logins: ['private-pool-name-a', 'private-pool-name-b'] } } });
  writeJson(join(harness, 'wake-sessions.json'), { folder: '~/.trillion/wake-sessions', settings_file: 'settings.json' });
  writeFileSync(join(harness, 'wake-sessions.mjs'), 'setInterval(() => {}, 1000);\n');
  writeFileSync(join(harness, 'take-open-work.mjs'), '// Fixture worker, never imported.\n');
  writeFileSync(join(harness, 'chosen-ai.mjs'), '// Fixture settings owner, never imported.\n');
  const row = join(personHome, '.trillion/take-open-work/take-open-work.computer.json');
  const local = join(personHome, '.trillion/wake-sessions/settings.json');
  const resting = join(personHome, '.trillion/take-open-work/resting.json');
  writeJson(row, { chosen_ai: 'codex', then_ai: [], tasks_store: 'fixture-tasks-connection', account: { secret: 'PRIVATE_JSON' } });
  writeJson(local, { chosen_ai: 'claude', then_ai: ['codex'], token: 'PRIVATE_JSON' });
  writeJson(resting, { codex: { until: RESET, because: 'PRIVATE_REASON' },
    'private-pool-name-a': { until: RESET, because: 'PRIVATE_REASON' }, unrelated: 'PRIVATE_JSON' });
  const program = { pid: 12, name: 'node', executable: process.execPath, started_at_ms: NOW.getTime() - 5000,
    argv: [process.execPath, join(harness, 'wake-sessions.mjs'), '--token', 'PRIVATE_ARG'], command_complete: true };
  return { personHome, harness, row, local, resting, program,
    options: { personHome, now: NOW, snapshot: { list_complete: true, programs: [program] } } };
}

test('the canonical reader observes a real inert service and returns only its bounded projection', async t => {
  const f = fixture(t);
  const child = spawn(process.execPath, f.program.argv.slice(1), { stdio: 'ignore' });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } });
  await once(child, 'spawn');
  const snapshot = readProcessSnapshotSync();
  const result = observeNativeTaskService({ personHome: f.personHome, now: NOW, snapshot });
  assert.equal(result.process_list_complete, true);
  assert.equal(result.loaded_module_bytes_observed, false);
  const service = result.services.find(one => one.pid === child.pid);
  assert.ok(service, 'the actual child command is observed through the existing process owner');
  const started = snapshot.programs.find(one => one.pid === child.pid).started_at_ms;
  assert.equal(service.started_at_ms, Number.isFinite(started) ? started : null, 'an unavailable canonical start time stays unknown');
  assert.deepEqual(service.command, f.program.argv.slice(0, 2));
  assert.equal(service.omitted_argument_count, 2);
  assert.equal(service.settings.chosen_ai, 'claude', 'the local provider choice overrides the computer row');
  assert.deepEqual(service.settings.then_ai, ['codex']);
  assert.equal(service.settings.tasks_store_credential_name, 'fixture-tasks-connection', 'the unoverridden held name comes from the row');
  assert.deepEqual(service.settings.resting.codex, { provider_until: RESET, configured_pool_size: 2, pooled_login_until: [RESET, null] });
  assert.equal(service.copied_sources['take-open-work.mjs'].sha256,
    createHash('sha256').update(readFileSync(join(f.harness, 'take-open-work.mjs'))).digest('hex'));
  assert.equal(service.copied_sources['take-open-work.mjs'].mtime_ms, statSync(join(f.harness, 'take-open-work.mjs')).mtimeMs);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|private-pool-name/);
});

test('a failed or incomplete process observation never becomes a proved absence or a partial command', t => {
  const f = fixture(t);
  assert.equal(observeNativeTaskService(f.options).services[0].started_at_ms, f.program.started_at_ms);
  for (const started_at_ms of [undefined, null, NaN, Infinity, '1234']) {
    const unknown = observeNativeTaskService({ ...f.options, snapshot: { list_complete: true,
      programs: [{ ...f.program, started_at_ms }] } });
    assert.equal(unknown.services[0].started_at_ms, null, 'only a finite canonical number is returned');
  }
  for (const snapshot of [{ list_complete: false, programs: [f.program] }, { programs: [] }]) {
    const result = observeNativeTaskService({ ...f.options, snapshot });
    assert.equal(result.process_list_complete, false);
    assert.deepEqual(result.services, []);
    assert.equal(result.loaded_module_bytes_observed, false);
  }
  const result = observeNativeTaskService({ ...f.options, snapshot: { list_complete: true,
    programs: [{ ...f.program, command_complete: false }, { ...f.program, pid: 13, zombie: true }] } });
  assert.equal(result.unreadable_command_count, 1);
  assert.deepEqual(result.services, []);
});

test('settings paths and sensitive-looking values are refused without returning their contents', t => {
  const f = fixture(t);
  writeJson(f.local, { chosen_ai: 'PRIVATE_PROVIDER', then_ai: ['codex', 'PRIVATE_PROVIDER'],
    tasks_store: 'postgres://person:PRIVATE_PASSWORD@host/database' });
  let result = observeNativeTaskService(f.options);
  assert.equal(result.services[0].settings.status, 'incomplete');
  assert.deepEqual(result.services[0].settings.invalid_fields, ['chosen_ai', 'then_ai', 'tasks_store']);
  assert.equal(result.services[0].settings.tasks_store_credential_name, null);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|postgres:/);
  writeJson(f.row, { state_folder: '~/credential-folder' });
  result = observeNativeTaskService(f.options);
  assert.deepEqual(result.services[0].settings, { status: 'unsupported-state-folder' });
  writeJson(join(f.harness, 'wake-sessions.json'), { folder: '~/.codex', settings_file: 'auth.json' });
  result = observeNativeTaskService(f.options);
  assert.deepEqual(result.services[0].settings, { status: 'unsupported-or-unreadable-settings-layout' });
});

test('the committed native step runs the fixed observer and creates one private JSON report', t => {
  const folder = mkdtempSync(join(tmpdir(), 'task-service-observation-cli-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const declaration = JSON.parse(readFileSync(new URL('../checks/observe-native-task-service.json', import.meta.url), 'utf8'));
  assert.equal(declaration.steps.length, 2);
  assert.deepEqual(declaration.steps[0].run, ['node', '--test', 'tools/keep-and-wake-ai-sessions-on-this-computer/test/native-task-service-observation.test.mjs']);
  const step = declaration.steps[1];
  const args = step.run.slice(1).map(word => word.replaceAll('{out}', folder));
  const run = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, run.stderr);
  const output = join(folder, 'native-task-service-observation.json');
  assert.equal(JSON.parse(readFileSync(output, 'utf8')).schema, 'native-task-service-observation/v1');
  assert.equal(statSync(output).mode & 0o777, 0o600);
  assert.doesNotMatch(run.stdout, /PRIVATE_|credential_value|account_key/);
});

test('Claude settings project route origins and hook hashes without credentials or raw commands', t => {
  const f = fixture(t);
  const project = join(f.personHome, 'dev');
  const explicit = join(f.personHome, '.trillion/claude-proxy-settings.json');
  const command = 'node /private/PRIVATE_HOOK --key PRIVATE_COMMAND_KEY';
  writeJson(f.row, { chosen_ai: 'codex', working_folder: project, ais: [{ id: 'claude',
    env: { ANTHROPIC_BASE_URL: 'http://user:PRIVATE_PROVIDER_PASSWORD@127.0.0.1:8123/PRIVATE_PROVIDER_PATH?key=PRIVATE_QUERY',
      ANTHROPIC_API_KEY: 'PRIVATE_PROVIDER_KEY', ENABLE_TOOL_SEARCH: 'true' } }] });
  writeJson(f.local, { claude_settings_file: explicit });
  writeJson(join(f.personHome, '.claude/settings.json'), { env: {
    ANTHROPIC_BASE_URL: 'https://user:PRIVATE_PASSWORD@proxy.example.test/PRIVATE_PATH?key=PRIVATE_QUERY#PRIVATE_FRAGMENT',
    ANTHROPIC_AUTH_TOKEN: 'PRIVATE_TOKEN', ENABLE_TOOL_SEARCH: true }, apiKeyHelper: 'echo PRIVATE_HELPER',
    hooks: { PreToolUse: [{ matcher: 'PRIVATE_MATCHER', hooks: [{ type: 'command', command }] }] } });
  writeJson(join(project, '.claude/settings.json'), { env: { ENABLE_TOOL_SEARCH: 'false' }, disableAllHooks: false });
  writeJson(join(project, '.claude/settings.local.json'), { env: { ANTHROPIC_API_KEY: 'PRIVATE_LOCAL_KEY' } });
  writeJson(explicit, { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8082/v1' }, apiKeyHelper: 'PRIVATE_HELPER' });
  const before = [f.row, f.local, explicit].map(file => readFileSync(file, 'utf8'));
  const result = observeNativeTaskService(f.options);
  const route = result.services[0].settings.claude_route;
  assert.equal(route.availability_tested, false);
  assert.equal(route.process_environment_observed, false);
  assert.equal(route.effective_route_proved, false);
  assert.equal(route.explicit_settings_configured, true);
  assert.equal(route.working_folder_status, 'inside-home');
  assert.equal(route.provider_rows[0].env.anthropic_base_url.origin, 'http://127.0.0.1:8123');
  const files = Object.fromEntries(route.files.map(file => [file.role, file]));
  assert.equal(files.user.env.anthropic_base_url.origin, 'https://proxy.example.test');
  assert.equal(files.user.env.enable_tool_search, 'true');
  assert.equal(files.user.api_key_helper_present, true);
  assert.deepEqual(files.user.hooks.events[0].command_sha256, [createHash('sha256').update(command).digest('hex')]);
  assert.equal(files['project-local'].status, 'read');
  assert.equal(files.project.env.enable_tool_search, 'false');
  assert.equal(files.explicit.env.anthropic_base_url.origin, 'http://127.0.0.1:8082');
  // The hook command's own folder is what must not leak (/private/PRIVATE_HOOK); the fixture itself sits under the test's temp
  // folder, whose real path on macOS starts /private/tmp (test-helpers/own-tmpdir.mjs), and is reported as the observed process.
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|\/private\/PRIVATE|user:|apiKeyHelper/);
  assert.deepEqual([f.row, f.local, explicit].map(file => readFileSync(file, 'utf8')), before);
});

test('an explicit settings file cannot escape the home or name a credential file', t => {
  const f = fixture(t);
  const outside = mkdtempSync(join(tmpdir(), 'outside-claude-route-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const outsideSettings = join(outside, 'settings.json');
  writeJson(outsideSettings, { env: { ANTHROPIC_BASE_URL: 'https://private.example.test' } });
  for (const [file, expected] of [[outsideSettings, 'outside-home-refused'],
    ['relative/settings.json', 'relative-path-refused'],
    [join(f.personHome, '.claude/.credentials.json'), 'non-settings-path-refused'],
    [join(f.personHome, '.codex/auth.json'), 'non-settings-path-refused'],
    [join(f.personHome, '.trillion/vault.json'), 'non-settings-path-refused'],
    [join(f.personHome, 'settings.txt'), 'non-settings-path-refused']]) {
    writeJson(f.local, { claude_settings_file: file });
    const route = observeNativeTaskService(f.options).services[0].settings.claude_route;
    assert.equal(route.files.find(one => one.role === 'explicit').status, expected);
    assert.doesNotMatch(JSON.stringify(route), /private\.example|credentials\.json|auth\.json|vault\.json/);
  }
  const linked = join(f.personHome, 'linked');
  symlinkSync(outside, linked, 'dir');
  writeJson(f.local, { claude_settings_file: join(linked, 'settings.json') });
  assert.equal(observeNativeTaskService(f.options).services[0].settings.claude_route.files.at(-1).status, 'outside-home-refused');
  const leaf = join(f.personHome, 'settings.json');
  symlinkSync(outsideSettings, leaf);
  writeJson(f.local, { claude_settings_file: leaf });
  assert.equal(observeNativeTaskService(f.options).services[0].settings.claude_route.files.at(-1).status, 'unreadable');
});

test('fixed project settings also refuse outside-home working folders and ancestor symlinks', t => {
  const f = fixture(t);
  const outside = mkdtempSync(join(tmpdir(), 'outside-project-route-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeJson(join(outside, '.claude/settings.json'), { env: { ANTHROPIC_BASE_URL: 'https://private.example.test' } });
  writeJson(f.row, { working_folder: outside });
  let route = observeNativeTaskService(f.options).services[0].settings.claude_route;
  assert.equal(route.working_folder_status, 'outside-or-invalid');
  assert.deepEqual(route.files.map(file => file.role), ['user']);
  const project = join(f.personHome, 'dev');
  symlinkSync(outside, project, 'dir');
  writeJson(f.row, { working_folder: project });
  route = observeNativeTaskService(f.options).services[0].settings.claude_route;
  assert.equal(route.files.find(file => file.role === 'project').status, 'outside-home-refused');
  assert.doesNotMatch(JSON.stringify(route), /private\.example/);
});

test('invalid and oversized Claude settings never become defaults or expose their contents', t => {
  const f = fixture(t);
  const user = join(f.personHome, '.claude/settings.json');
  writeJson(user, { env: { ANTHROPIC_BASE_URL: 'file:///PRIVATE_PATH', ENABLE_TOOL_SEARCH: 'PRIVATE_FLAG' },
    hooks: 'PRIVATE_HOOK', disableAllHooks: 'PRIVATE_FLAG' });
  let file = observeNativeTaskService(f.options).services[0].settings.claude_route.files[0];
  assert.equal(file.env.anthropic_base_url.status, 'unsupported-scheme');
  assert.equal(file.env.anthropic_base_url.origin, null);
  assert.equal(file.env.enable_tool_search, 'other');
  assert.equal(file.hooks.status, 'invalid');
  assert.doesNotMatch(JSON.stringify(file), /PRIVATE_/);
  writeFileSync(user, '{"secret":"PRIVATE_JSON",');
  file = observeNativeTaskService(f.options).services[0].settings.claude_route.files[0];
  assert.deepEqual(file, { role: 'user', status: 'invalid-json' });
  writeFileSync(user, 'PRIVATE_BIG'.repeat(200000));
  file = observeNativeTaskService(f.options).services[0].settings.claude_route.files[0];
  assert.deepEqual(file, { role: 'user', status: 'over-byte-bound' });
});
