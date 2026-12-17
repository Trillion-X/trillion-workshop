// A start waits on the memory pressure level the operating system itself acts on (macOS kern.memorystatus_vm_pressure_level:
// 1 normal, 2 warn, 4 critical), kept as DATA in take-open-work.json headroom.start_at_memory_pressure: a run starts only
// while the level is one named there, read once a pass before any run is admitted, and each start held back is left with
// the level ('memory pressure warn'), never skipped silently. Why (Dec 17 2026, the coordinator): least_free_memory_bytes
// stays 0 on the Mac, and a fixed byte number is a guess; the pressure level is the signal the system uses itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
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

// A fixture state folder whose footprint file holds one learned sample (footprintAfter), so plan admits by it.
const learnedFootprint = folder => writeFileSync(join(folder, 'footprint.json'), JSON.stringify({ samples: [{ rise_per_run: RUN.load_per_core, runs: 1, at: NOW }], memory_bytes: RUN.memory_bytes }));
const fixtureCall = (FIXTURE, takes) => {
  let tasks = batch(3, FIXTURE);
  return Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') return { work: tasks, agents: [], next_after: null };
    if (path === '/handoffs/take') {
      takes.push(body?.handoff_id ?? body?.id);
      tasks = tasks.map(task => task.handoff_id === (body?.handoff_id ?? body?.id) ? { ...task, state: 'taken', status: 'In progress', taken_by: FIXTURE, taken_at: NOW } : task);
    }
    if (path === '/handoffs/consumer-progress' || path === '/handoffs/keep-progress') return { progress: null };
    return { handoff: tasks.find(task => task.handoff_id === (body?.handoff_id ?? body?.id)) ?? tasks[0] };
  }, { tasks: true });
};
const passIn = (folder, call, measure, lines) => runPass({ settings: { ...settings, state_folder: folder, tasks_store: 'fixture-store', use_ai: 'codex',
  ai_order: ['codex'], ais: [{ id: 'codex', label: 'fixture', command: [process.execPath, '-e', ''] }], chats: [], ai_auth: null, working_folder: folder,
  work_mcp: null, triage: null }, call, computer: 'Fixture', now: () => new Date(NOW), locate: () => process.execPath, measure,
  measureRun: () => RUN.memory_bytes, log: line => lines.push(line) });

test('the headroom is read once a pass, before any run is admitted, never again inside the starts that run at once', async t => {
  // Dec 17 2026: with a read inside each start of the Promise.all, all 66 starts read 1.42 per core before any had begun.
  const folder = tempFolder(join(tmpdir(), 'memory-pressure-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  learnedFootprint(folder);
  const takes = [], lines = [];
  let reads = 0;
  const pass = await passIn(folder, fixtureCall('ai:take-open-work-fixture', takes), () => { reads += 1; return at(1); }, lines);
  assert.equal(reads, 1, 'one headroom read for the whole pass');
  assert.equal(pass.started.length, 3, 'all three admitted by the plan started');
  assert.equal(lines.filter(line => line.did === 'start held back').length, 0);
  await Promise.allSettled(pass.runs);
});

test('a pass that reads warn, or a 1-minute load at most_load_per_core, admits none and says why for each', async t => {
  assert.equal(startHeldBy(at(1, LIMITS.most_load_per_core - 0.01), LIMITS), null);
  assert.equal(startHeldBy(at(1, LIMITS.most_load_per_core), LIMITS), 'the computer has no headroom now');
  assert.equal(startHeldBy(at(2, LIMITS.most_load_per_core), LIMITS), 'memory pressure warn', 'the pressure is named first');
  for (const [measured, words] of [[at(2), 'memory pressure warn'], [at(1, LIMITS.most_load_per_core), 'the computer has no headroom now']]) {
    const folder = tempFolder(join(tmpdir(), 'load-knee-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    learnedFootprint(folder);
    const takes = [], lines = [];
    const pass = await passIn(folder, fixtureCall('ai:take-open-work-fixture', takes), () => measured, lines);
    assert.equal(pass.started.length, 0);
    assert.equal(takes.length, 0, 'a held pass never claims');
    assert.equal(lines.find(line => line.did === 'planned').left[words], 3);
    await Promise.allSettled(pass.runs);
  }
});
