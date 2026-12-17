// A start waits on the memory pressure level the operating system itself acts on (macOS kern.memorystatus_vm_pressure_level:
// 1 normal, 2 warn, 4 critical), kept as DATA in take-open-work.json headroom.start_at_memory_pressure: a run starts only
// while the level is one named there, the level is read again before each start, and each start held back is logged with
// the level ('memory pressure warn'), never skipped silently. Why (Dec 17 2026, the coordinator): least_free_memory_bytes
// stays 0 on the Mac, and a fixed byte number is a guess; the pressure level is the signal the system uses itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { measureHeadroom, memoryPressureHolds, plan, readMemoryPressure, runPass, startHeldBy } from '../harness/take-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-17T15:10:00.000Z';
const ME = 'ai:take-open-work-server';
const GB = 1024 ** 3, MB = 1024 ** 2;
const LIMITS = { ...settingsFile.headroom, least_free_memory_bytes: 0 };
const settings = { ...settingsFile, headroom: LIMITS, use_ai: 'claude', working_folder: '/work', triage: undefined, work_mcp: undefined };
const RUN = { memory_bytes: 400 * MB, load_per_core: 0.2 / 18 };
const at = (level, load_per_core = 0) => ({ load_per_core, free_memory_bytes: 128 * GB, memory_pressure: level });
const base = { agents: [], settings, started: new Map(), footprint: RUN, chats: new Map(), agent_id: ME, computer: 'server', now: NOW };
const step = (n, to = ME) => ({ handoff_id: `record:calendar-task:step-${n}`, task: true, state: 'open', status: 'To do', assignees: [to],
  priority: 2, sent_at: NOW, sent_by: 'ai:giver', input: {}, title: `step ${n}`, description: 'write one rule',
  asks: { do: 'write one rule', submit: { type: 'object' }, checks: [] }, handed_at: NOW, hold_until: null });
const batch = (count, to = ME) => Array.from({ length: count }, (_, n) => step(n, to));

test('the rules keep the allowed levels and their names as DATA: start at 1 (normal) only', () => {
  assert.deepEqual(settingsFile.headroom.start_at_memory_pressure, [1]);
  assert.deepEqual(settingsFile.headroom.memory_pressure_levels, { 1: 'normal', 2: 'warn', 4: 'critical' });
});

test('the level is read from the system, and a system that reports none (or garbage) reads null', () => {
  assert.equal(readMemoryPressure({ read: () => '1\n' }), 1);
  assert.equal(readMemoryPressure({ read: () => '4' }), 4);
  assert.equal(readMemoryPressure({ read: () => { throw new Error('sysctl: unknown oid'); } }), null);
  assert.equal(readMemoryPressure({ read: () => '' }), null);
  const measured = measureHeadroom();
  assert.ok(measured.memory_pressure === null || Number.isInteger(measured.memory_pressure), 'measureHeadroom carries the level');
});

test('only an allowed level lets a start through; warn and critical are named by the rules', () => {
  assert.equal(memoryPressureHolds(1, LIMITS), null);
  assert.equal(memoryPressureHolds(2, LIMITS), 'memory pressure warn');
  assert.equal(memoryPressureHolds(4, LIMITS), 'memory pressure critical');
  assert.equal(memoryPressureHolds(3, LIMITS), 'memory pressure level 3', 'a level the rules do not name is still held and said');
  assert.equal(memoryPressureHolds(null, LIMITS), null, 'no level read: judged by load and memory alone');
  assert.equal(memoryPressureHolds(2, { ...LIMITS, start_at_memory_pressure: undefined }), null, 'a computer whose rules name no level is not gated');
  assert.equal(memoryPressureHolds(2, { ...LIMITS, start_at_memory_pressure: [1, 2] }), null, 'a computer may allow warn as its own setting');
});

test('at normal pressure a pass starts what the headroom holds; at warn or critical it starts none and says why for each', () => {
  assert.equal(plan({ ...base, headroom: at(1), open: batch(5) }).start.length, 5);
  for (const [level, words] of [[2, 'memory pressure warn'], [4, 'memory pressure critical']]) {
    const held = plan({ ...base, headroom: at(level), open: batch(5) });
    assert.deepEqual(held.start, []);
    assert.equal(held.left[words], 5, `each of the 5 is left as "${words}"`);
  }
});

test('a pass re-reads the pressure before each start: once it reads warn, no further run starts and each held start is logged', async t => {
  const folder = tempFolder(join(tmpdir(), 'memory-pressure-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  // The taker of a computer named Fixture is ai:take-open-work-fixture.
  const FIXTURE = 'ai:take-open-work-fixture';
  let tasks = batch(3, FIXTURE);
  const takes = [];
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') return { work: tasks, agents: [], next_after: null };
    if (path === '/handoffs/take') {
      takes.push(body?.handoff_id ?? body?.id);
      tasks = tasks.map(task => task.handoff_id === (body?.handoff_id ?? body?.id) ? { ...task, state: 'taken', status: 'In progress', taken_by: FIXTURE, taken_at: NOW } : task);
    }
    if (path === '/handoffs/consumer-progress' || path === '/handoffs/keep-progress') return { progress: null };
    return { handoff: tasks.find(task => task.handoff_id === (body?.handoff_id ?? body?.id)) ?? tasks[0] };
  }, { tasks: true });
  // The plan reads normal; the first start reads normal; then the runs it started push the level to warn.
  const levels = [1, 1, 2, 2];
  const measure = () => at(levels.length > 1 ? levels.shift() : levels[0]);
  const command = [process.execPath, '-e', ''];
  const lines = [];
  const pass = await runPass({ settings: { ...settings, state_folder: folder, tasks_store: 'fixture-store', use_ai: 'codex', ai_order: ['codex'],
    ais: [{ id: 'codex', label: 'fixture', command }], chats: [], ai_auth: null, working_folder: folder, work_mcp: null, triage: null },
  call, computer: 'Fixture', now: () => new Date(NOW), locate: () => process.execPath, measure, measureRun: () => RUN, log: line => lines.push(line) });
  const planned = lines.find(line => line.did === 'planned');
  assert.equal(planned.starting.length, 3, 'the plan, at normal, starts all three');
  assert.equal(pass.started.length, 1, 'only the start read at normal went');
  const held = lines.filter(line => line.did === 'start held back');
  assert.equal(held.length, 2);
  assert.ok(held.every(line => line.because === 'memory pressure warn' && line.handoff_id), 'each held start names the level and its task');
  assert.equal(takes.length, 1, 'a held start never claims its task');
  await Promise.allSettled(pass.runs);
});

test('the same re-read holds a start when the 1-minute load reaches most_load_per_core, and says so', async t => {
  assert.equal(startHeldBy(at(1, LIMITS.most_load_per_core - 0.01), LIMITS), null);
  assert.equal(startHeldBy(at(1, LIMITS.most_load_per_core), LIMITS), 'the computer has no headroom now');
  assert.equal(startHeldBy(at(2, LIMITS.most_load_per_core), LIMITS), 'memory pressure warn', 'the pressure is named first');
  const folder = tempFolder(join(tmpdir(), 'load-knee-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const FIXTURE = 'ai:take-open-work-fixture';
  let tasks = batch(3, FIXTURE);
  const takes = [];
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') return { work: tasks, agents: [], next_after: null };
    if (path === '/handoffs/take') {
      takes.push(body?.handoff_id);
      tasks = tasks.map(task => task.handoff_id === body?.handoff_id ? { ...task, state: 'taken', status: 'In progress', taken_by: FIXTURE, taken_at: NOW } : task);
    }
    if (path === '/handoffs/consumer-progress' || path === '/handoffs/keep-progress') return { progress: null };
    return { handoff: tasks.find(task => task.handoff_id === body?.handoff_id) ?? tasks[0] };
  }, { tasks: true });
  // The plan reads a load well below the limit; by the second start the runs going pushed the 1-minute load to it.
  const loads = [1, 1, LIMITS.most_load_per_core, LIMITS.most_load_per_core];
  const lines = [];
  const command = [process.execPath, '-e', ''];
  const pass = await runPass({ settings: { ...settings, state_folder: folder, tasks_store: 'fixture-store', use_ai: 'codex', ai_order: ['codex'],
    ais: [{ id: 'codex', label: 'fixture', command }], chats: [], ai_auth: null, working_folder: folder, work_mcp: null, triage: null },
  call, computer: 'Fixture', now: () => new Date(NOW), locate: () => process.execPath, measure: () => at(1, loads.length > 1 ? loads.shift() : loads[0]),
  measureRun: () => RUN, log: line => lines.push(line) });
  assert.equal(pass.started.length, 1);
  const held = lines.filter(line => line.did === 'start held back');
  assert.equal(held.length, 2);
  assert.ok(held.every(line => line.because === 'the computer has no headroom now' && line.headroom.load_per_core === LIMITS.most_load_per_core));
  assert.equal(takes.length, 1);
  await Promise.allSettled(pass.runs);
});
