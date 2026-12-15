import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { plan, startedRecords } from '../../keep-and-wake-ai-sessions-on-this-computer/harness/take-open-work.mjs';
import settings from '../../keep-and-wake-ai-sessions-on-this-computer/harness/take-open-work.json' with { type: 'json' };
import cardFile from '../what-this-tool-does-and-how-to-run-it.json' with { type: 'json' };

const row = cardFile.records[0].payload;
const worker = fileURLToPath(new URL('../../keep-and-wake-ai-sessions-on-this-computer/harness/take-open-work.mjs', import.meta.url));
const here = fileURLToPath(new URL('../../../', import.meta.url));
const selected = 'record:calendar-task:one-existing-original';
const other = 'record:calendar-task:already-active-original';

async function fixture(t, { held = false, denied = false, taskId = selected } = {}) {
  const root = tempFolder(join(tmpdir(), 'one-native-task-'));
  const fixtureHome = join(root, 'home');
  const state = join(fixtureHome, '.trillion/take-open-work');
  mkdirSync(state, { recursive: true });
  const trace = join(root, 'account-calls.jsonl');
  const sender = join(root, 'account-fixture.mjs');
  const current = held ? { id: taskId, status: 'In progress', assignees: ['ai:another-owner'],
    taken_by: 'ai:another-owner', taken_at: new Date().toISOString(), description: 'Keep the other owner.',
    priority: 'medium', source: { kind: 'chat', ref: 'claude-code:new' } } : null;
  writeFileSync(sender, `import { appendFileSync, readFileSync } from 'node:fs';
const method = process.argv[3], input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ method, input })+'\\n');
if (method !== 'records:read' || input.id !== ${JSON.stringify(taskId)}) {
  process.stderr.write(JSON.stringify({code:'unexpected-operation',message:'Only the selected original may be read.'})); process.exit(1);
}
process.stdout.write(JSON.stringify(${JSON.stringify(current)}));
`);
  const forbidden = join(root, 'not-executable');
  writeFileSync(forbidden, '#!/bin/sh\nexit 0\n', { mode: 0o600 });
  chmodSync(forbidden, 0o600);
  writeFileSync(join(state, 'take-open-work.computer.json'), JSON.stringify({
    computer_name: 'BoundedFixture', chosen_ai: 'claude', then_ai: [], tasks_store: null,
    ais: [{ id: 'claude', label: 'Fixture', command: [process.execPath, '-e', 'process.exit(99)'] }],
    account: { credential: { from: 'kept sign-in', command: denied ? [forbidden] : [process.execPath, sender] },
      pins: ['fixture'], timeout_seconds: 5 },
    work_mcp: null, working_folder: root,
    tasks: { recover_inactive_owners: { kinds: [] } },
  }));
  writeFileSync(join(state, settings.card.file), JSON.stringify({ at: new Date().toISOString() }));
  const active = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(active, 'spawn');
  t.after(async () => { if (active.exitCode === null) { const ended = once(active, 'exit'); active.kill('SIGTERM'); await ended; } });
  const receipts = startedRecords(state);
  receipts.claim({ handoff_id: other, agent_id: 'ai:existing-other', request_key: 'existing-other-request',
    started_at: new Date().toISOString(), taken_at: new Date().toISOString(), mode: 'turn', pid: active.pid });
  const before = receipts.one(other);
  return { root, state, trace, active, receipts, before, taskId,
    run() {
      const declared = row.invoke.run.slice(1).map(value => typeof value === 'object' ? taskId
        : value === '/opt/keep-and-wake-ai-sessions-on-this-computer/harness/take-open-work.mjs' ? worker : value);
      return spawnSync(process.execPath, declared, { cwd: root, env: { ...process.env, HOME: fixtureHome },
        encoding: 'utf8', timeout: 30000, maxBuffer: 500000 });
    },
    unchanged() {
      assert.equal(active.exitCode, null, 'the existing child remains alive');
      assert.doesNotThrow(() => process.kill(active.pid, 0));
      assert.deepEqual(receipts.one(other), before, 'the active original receipt is byte-equivalent');
      assert.equal(receipts.one(taskId), null, 'no new receipt or replacement claim is invented');
    },
  };
}

test('the card invokes the existing named one-pass CLI with normal native authority and no automatic wake', () => {
  assert.equal(row.id, 'tool:take-one-given-task-on-this-computer');
  assert.deepEqual(row.invoke.run.slice(-3), ['--once', '--handoff-id', { fill: { from: 'input', field: 'task_id' } }]);
  assert.ok(row.invoke.run.includes('/opt/keep-and-wake-ai-sessions-on-this-computer/harness/take-open-work.mjs'));
  assert.ok(!row.invoke.run.some(value => typeof value === 'string' && /wake-sessions|take-open-work-in-a-run/.test(value)));
  assert.deepEqual(row.invoke.capabilities, ['use-this-computer-as-you', 'read-processes']);
  assert.equal(row.wakes, undefined);
  assert.equal(row.invoke.session.keep_open, true, 'the existing session keeps this one cancellable process alive until it exits');
  assert.deepEqual(Object.keys(row.input_schema.properties), ['task_id']);
  assert.equal(row.input_schema.additionalProperties, false);
  const pattern = new RegExp(row.input_schema.properties.task_id.pattern);
  assert.ok(pattern.test('record:calendar-task:one --literal-word ü'));
  for (const value of ['--once', 'one\ntwo', 'one\rtwo', 'one\0two']) assert.equal(pattern.test(value), false);
});

test('the card declares every existing helper file it stages and its own fetched Node and Noble dependencies', () => {
  for (const item of row.invoke.files.package_files) {
    if (!item.package) continue;
    for (const name of item.paths) assert.ok(existsSync(join(here, 'tools', item.package, name)), item.package+'/'+name);
  }
  assert.ok(row.invoke.programs.node.fetch['macos-aarch64'].blake3);
  assert.ok(row.invoke.packages['node_modules/@noble/hashes']);
});

test('Claude original-task starts and resumes retain their normal permission configuration', () => {
  const claude = settings.chats.find(item => item.id === 'claude-code');
  assert.deepEqual(claude.turn.start, ['claude', '-p', '--session-id', '{session}']);
  assert.deepEqual(claude.turn.resume, ['claude', '-p', '--resume', '{session}']);
  const configured = { ...settings, tasks_store: 'existing-fixture-store', use_ai: 'codex', ai_order: ['codex', 'claude'], working_folder: tmpdir(),
    headroom: { most_load_per_core: Infinity, least_free_memory_bytes: 0 } };
  const source = { kind: 'chat', ref: 'claude-code:new' };
  const original = { task: true, handoff_id: selected, state: 'open', status: 'To do', assignees: ['ai:worker'],
    priority: 'urgent', source, description: 'Install and verify the actual original outcome.', sent_at: new Date().toISOString() };
  const result = plan({ open: [original], agents: [], settings: configured, started: new Map(), chats: new Map(),
    headroom: { load_per_core: 0, free_memory_bytes: Infinity }, agent_id: 'ai:worker', computer: 'Fixture', now: new Date().toISOString() });
  assert.equal(result.start.length, 1);
  const run = result.start[0];
  assert.equal(run.command[0], 'claude', 'the explicitly selected original keeps its provider despite the default choice');
  assert.ok(!run.command.some(value => /bypass|skip-permissions|permission-mode/.test(value)));
  assert.equal(run.mode, 'turn');
});

test('the actual declared CLI reads one missing original, exits, and preserves a live unrelated child and receipt', async t => {
  const f = await fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.error, undefined, 'a service or repeat loop would time out');
  const calls = readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls, [{ method: 'records:read', input: { id: selected } }]);
  const last = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(last.did, 'pass done');
  assert.deepEqual(last.started, []);
  assert.deepEqual(last.ended, []);
  f.unchanged();
});

test('a task already held by another actor is read without a takeover, restart or completion write', async t => {
  const f = await fixture(t, { held: true });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const calls = readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls, [{ method: 'records:read', input: { id: selected } }]);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)).started, []);
  f.unchanged();
});

test('the task id remains one literal argument, including spaces and a flag-shaped suffix', async t => {
  const taskId = 'record:calendar-task:one --not-an-option ü';
  const f = await fixture(t, { taskId });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse), [{ method: 'records:read', input: { id: taskId } }]);
  f.unchanged();
});

test('a real operating-system permission refusal is reported and creates no claim or success', async t => {
  const f = await fixture(t, { denied: true });
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /EACCES/);
  assert.ok(!result.stdout.includes('"did":"pass done"'));
  assert.equal(existsSync(f.trace), false, 'the refused program did not execute');
  f.unchanged();
});

