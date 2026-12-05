import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  assert.equal(declaration.steps.length, 1);
  const step = declaration.steps[0];
  const args = step.run.slice(1).map(word => word.replaceAll('{out}', folder));
  const run = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, run.stderr);
  const output = join(folder, 'native-task-service-observation.json');
  assert.equal(JSON.parse(readFileSync(output, 'utf8')).schema, 'native-task-service-observation/v1');
  assert.equal(statSync(output).mode & 0o777, 0o600);
  assert.doesNotMatch(run.stdout, /PRIVATE_|credential_value|account_key/);
});
