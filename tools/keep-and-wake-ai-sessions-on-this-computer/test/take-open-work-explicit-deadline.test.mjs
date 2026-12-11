// A useful original may outlive the old guessed duration. Its exact claim and explicit caller deadline still govern it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { recoverOwnedRuns, runPass, startedRecords } from '../harness/take-open-work.mjs';
import { acquireAiAuth } from '../harness/ai-auth.mjs';
import { keepRunValues } from '../harness/vault-value.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const ID = 'record:calendar-task:productive-original', ME = 'ai:take-open-work-fixture';
const NOW = '2026-12-04T12:00:00.000Z';
async function fixture(t, extra = {}, { expectStart = true, beforeRun = () => {} } = {}) {
  const folder = tempFolder(join(tmpdir(), 'explicit-original-deadline-'));
  const records = startedRecords(folder), ready = join(folder, 'actual-worker.json'), finish = join(folder, 'finish');
  t.after(() => { const pid = records.one(ID)?.pid; try { if (pid) process.kill(pid, 'SIGKILL'); } catch {} rmSync(folder, { recursive: true, force: true }); });
  let task = { handoff_id: ID, task: true, state: 'open', status: 'To do', assignees: [ME],
    source: { kind: 'chat', ref: 'fixture:new' }, description: 'Complete the original consumer.', outcome: 'The real consumer works.',
    obligations: [{ id: 'verify', outcome: 'Verify the consumer.' }], input: {}, priority: 4 };
  const calls = [];
  const call = Object.assign(async (path, body) => {
    calls.push({ path, body });
    if (path === '/handoffs/open-page') return { work: [task], agents: [], next_after: null };
    if (path === '/handoffs/take') task = { ...task, state: 'taken', status: 'In progress', taken_by: ME, taken_at: NOW };
    if (path === '/handoffs/consumer-progress' || path === '/handoffs/keep-progress') return { progress: null };
    if (path === '/handoffs/release') task = { ...task, state: 'open', status: 'To do', taken_by: null, taken_at: null };
    return { handoff: task };
  }, { tasks: true });
  const script = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({pid:process.pid}));
    const poll=setInterval(()=>{if(fs.existsSync(${JSON.stringify(finish)})){clearInterval(poll);process.exit(0)}},10);`;
  const command = [process.execPath, '-e', script];
  const settings = { ...settingsFile, state_folder: folder, tasks_store: 'fixture-store', use_ai: 'codex', ai_order: ['codex'],
    ais: [{ id: 'codex', label: 'fixture', command }], chats: [{ id: 'fixture', ai: 'codex', source_prefix: 'fixture:', turn: { start: command, task_context: true } }],
    work_mcp: null, triage: null, ai_auth: null, working_folder: folder, ...extra };
  beforeRun({ folder, settings });
  const pass = await runPass({ settings, call, computer: 'Fixture', now: () => new Date(NOW), locate: () => process.execPath,
    measure: () => ({ load_per_core: 0, free_memory_bytes: Infinity }) });
  assert.deepEqual(pass.started, expectStart ? [ID] : []);
  // Up to 30 s for the worker to start and say so: at a load of 100 a node child took over the old 1 s (Dec 10 2026).
  for (let n = 0; expectStart && n < 6000 && !existsSync(ready) && !records.one(ID)?.ended_at; n++) await wait(5);
  return { folder, records, settings, call, calls, pass, finish, ready, task: () => task,
    stop: () => { task = { ...task, status: 'Not needed', state: 'finished', user_stop: true }; } };
}

test('the actual original worker survives the former 30-minute boundary and a replacement coordinator preserves its claim', async t => {
  assert.equal(settingsFile.run_timeout_minutes, null);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  const pid = JSON.parse(readFileSync(f.ready, 'utf8')).pid;
  t.mock.timers.tick(31 * 60_000);
  await wait(50);
  assert.doesNotThrow(() => process.kill(pid, 0));
  assert.equal(f.records.one(ID).ended_at, undefined);
  const replacementCalls = [];
  await recoverOwnedRuns({ settings: f.settings, call: Object.assign(async path => { replacementCalls.push(path); throw new Error('No new ownership call is needed.'); }, { tasks: true }) });
  assert.deepEqual(replacementCalls, []);
  assert.equal(f.records.one(ID).taken_at, NOW);
  writeFileSync(f.finish, 'complete');
  await Promise.all(f.pass.runs);
  assert.equal(f.records.one(ID).code, 0);
  assert.equal(f.records.one(ID).stopped_timeout, undefined);
  assert.equal(f.calls.filter(row => row.path === '/handoffs/take').length, 1);
});

test('a positive caller-supplied deadline still ends the actual worker and preserves its original unfinished claim', async t => {
  const f = await fixture(t, { run_timeout_minutes: 0.002 });
  const [result] = await Promise.all(f.pass.runs);
  assert.equal(result.timeout, true);
  assert.equal(f.records.one(ID).stopped_timeout, true);
  assert.equal(f.records.one(ID).taken_at, NOW);
  assert.equal(f.records.one(ID).executor_starts, 1);
  assert.equal(f.calls.filter(row => row.path === '/handoffs/take').length, 1);
});

test('removing the guessed deadline leaves the current-claim/intentional-stop watcher effective', async t => {
  const f = await fixture(t, { busy: { ...settingsFile.busy, check_every_seconds: 0.01 } });
  f.stop();
  await Promise.all(f.pass.runs);
  assert.equal(f.task().user_stop, true);
  assert.equal(f.task().status, 'Not needed');
  assert.equal(f.calls.some(row => row.path === '/handoffs/release'), false);
  assert.equal(f.records.one(ID).stopped_timeout, undefined);
});


test('no requested deadline does not turn an occupied legacy login into a zero-age reusable lock', async t => {
  const login = 'deadline-test-inert-login';
  keepRunValues({ [login]: 'test-only-inert-value' });
  const pool = { claude_token_names: [login] }, vault = { from: 'run mounts' };
  let held, lock;
  t.after(() => held?.done());
  const f = await fixture(t, { ai_auth: { codex: pool }, vault }, { expectStart: false, beforeRun({ folder }) {
    held = acquireAiAuth(pool, { folder, runId: 'existing-use', vault, staleMs: Infinity });
    lock = join(folder, 'auth-locks', login);
    const old = new Date('2000-01-01T00:00:00.000Z'); utimesSync(lock, old, old);
  } });
  assert.ok(held);
  assert.ok(existsSync(lock), 'the earlier use retains the same login');
  assert.equal(f.calls.some(row => row.path === '/handoffs/take'), false, 'no canonical task is claimed without a free login');
  assert.deepEqual(f.pass.runs, []);
});
