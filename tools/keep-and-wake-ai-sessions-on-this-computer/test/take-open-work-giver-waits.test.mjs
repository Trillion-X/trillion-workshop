// What a pass starts (harness/take-open-work.mjs plan): the ready jobs in taking order, each while the measured headroom
// holds one more run at the measured footprint (oneMoreFits), every run started this pass counted against what is left, and
// no number caps it. A task whose giver waits on it now (giver_waits_until, kept by tools/plan-tasks-and-todo-lists from a give
// with --wait) comes first and needs no max_concurrent place. Why (Dec 17 2026): a spoken turn waited To do behind 428
// say-each-rule steps while one run started per pass at a load of 0.3 to 0.6 per core of 4.5.
import test from 'node:test';
import assert from 'node:assert/strict';
import { giverWaits, measureFootprint, oneMoreFits, plan, takingOrderOf } from '../harness/take-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-17T12:34:11.000Z';
const LATER = '2026-12-17T12:49:11.000Z';
const EARLIER = '2026-12-17T12:30:00.000Z';
const ME = 'ai:take-open-work-server';
const REPLY = { type: 'object', required: ['reply'], properties: { reply: { type: 'string', minLength: 1 } } };
const CORRECTION = 'workflow:make-a-correction-hold-everywhere';
const CONTENT = 'workflow:make-one-piece-of-content-from-audience-to-publish';
const GB = 1024 ** 3, MB = 1024 ** 2;
// As on the Mac whose turn waited (its own take-open-work.computer.json, Dec 17 2026): correction steps are listed work too,
// and the memory guard is 0.
const LIMITS = { most_load_per_core: 4.5, least_free_memory_bytes: 0 };
const settings = { ...settingsFile, headroom: LIMITS, use_ai: 'claude', working_folder: '/work', triage: undefined, work_mcp: undefined,
  tasks: { ...settingsFile.tasks, workflow_order: { ...settingsFile.tasks.workflow_order, first: [...settingsFile.tasks.workflow_order.first, CORRECTION] } } };
// A simulated 128 GB, 18-core computer at rest, and the footprint measured on the Mac (about 400 MB; one run's CPU is small).
const IDLE = { load_per_core: 0, free_memory_bytes: 128 * GB };
const RUN = { memory_bytes: 400 * MB, load_per_core: 0.2 / 18 };
const base = { agents: [], settings, started: new Map(), headroom: IDLE, footprint: RUN, chats: new Map(), agent_id: ME, computer: 'server', now: NOW };
const turn = (id, extra = {}) => ({ handoff_id: id, task: true, state: 'open', status: 'To do', assignees: [ME], priority: 4,
  sent_at: NOW, sent_by: 'ai:someone', input: {}, asks: { submit: REPLY }, description: 'say you got this turn',
  source: { kind: 'chat', ref: 'claude-code:new' }, handed_at: NOW, hold_until: null, giver_waits_until: LATER, ...extra });
// Step n was handed n seconds before EARLIER, so the highest n is the oldest.
const step = (n, extra = {}) => {
  const at = new Date(Date.parse(EARLIER) - n * 1000).toISOString();
  return { handoff_id: `record:calendar-task:batch-${String(n).padStart(4, '0')}`, task: true, state: 'open',
    status: 'To do', assignees: [ME], priority: 2, sent_at: at, sent_by: 'ai:giver',
    input: {}, workflow: CORRECTION, title: `rule ${n}`, description: 'write one rule',
    asks: { do: 'write one rule', submit: { type: 'object' }, checks: [] }, handed_at: at, hold_until: null, ...extra };
};
const batch = count => Array.from({ length: count }, (_, n) => step(n));
const ids = jobs => jobs.map(job => job.handoff_id);
// What fits, worked out apart from plan: free memory and load after each start, until one more would not fit.
function fitting(headroom, footprint, limits) {
  let free = headroom.free_memory_bytes, load = headroom.load_per_core, count = 0;
  while (load + footprint.load_per_core < limits.most_load_per_core && free - footprint.memory_bytes >= Math.max(limits.least_free_memory_bytes, 0)) {
    free -= footprint.memory_bytes; load += footprint.load_per_core; count += 1;
  }
  return { count, free };
}

test('428 queued runs on an idle 128 GB, 18-core computer start exactly what fits at 400 MB each, and free memory never goes below zero', () => {
  const queued = batch(428);
  const { start, left } = plan({ ...base, open: queued });
  const fits = fitting(IDLE, RUN, LIMITS);
  assert.equal(fits.count, 327, '128 GB holds 327 runs of 400 MB');
  assert.equal(start.length, fits.count);
  assert.equal(left['the computer has no headroom for one more run now'], 428 - fits.count);
  let free = IDLE.free_memory_bytes;
  for (const _job of start) { free -= RUN.memory_bytes; assert.ok(free >= 0, 'free memory never below zero'); }
  assert.equal(free, fits.free);
  assert.ok(free < RUN.memory_bytes, 'the next run would not have fit');
  assert.deepEqual(ids(start), ids([...queued].reverse().slice(0, fits.count)), 'the oldest steps start first');
});

test('the memory guard holds while least_free_memory_bytes is 0, and a run larger than what is free never starts', () => {
  const big = { memory_bytes: 129 * GB, load_per_core: 0 };
  assert.equal(oneMoreFits(IDLE, big, LIMITS), false);
  assert.deepEqual(plan({ ...base, footprint: big, open: batch(3) }).start, []);
  const negative = { ...LIMITS, least_free_memory_bytes: -5 * GB };
  assert.equal(oneMoreFits({ load_per_core: 0, free_memory_bytes: 1 * GB }, { memory_bytes: 2 * GB, load_per_core: 0 }, negative), false, 'never below zero, whatever the setting');
});

test('load at its limit starts none; load near it starts only what the CPU left holds', () => {
  const atLimit = plan({ ...base, headroom: { load_per_core: 4.5, free_memory_bytes: 128 * GB }, open: [...batch(5), turn('record:calendar-task:turn-1')] });
  assert.deepEqual(atLimit.start, []);
  assert.equal(atLimit.left['the computer has no headroom now'], 6);
  const heavy = { memory_bytes: 400 * MB, load_per_core: 1 / 18 };
  const near = { load_per_core: 4.3, free_memory_bytes: 128 * GB };
  assert.equal(plan({ ...base, headroom: near, footprint: heavy, open: batch(20) }).start.length, fitting(near, heavy, LIMITS).count);
});

test('max_concurrent still holds for other work, counting the runs going now; a waited-on task needs no place', () => {
  const capped = { ...settings, max_concurrent: 3 };
  const one = new Map([['record:calendar-task:batch-x', { handoff_id: 'record:calendar-task:batch-x', mode: 'claim', started_at: NOW }]]);
  const planned = plan({ ...base, settings: capped, started: one, open: [...batch(10), turn('record:calendar-task:turn-1')] });
  assert.equal(planned.start.filter(job => !job.giver_waits).length, 2, 'three in all with the one going');
  assert.equal(planned.start.filter(job => job.giver_waits).length, 1);
  assert.equal(planned.left['this computer is already running its allowed tasks'], 8);
  const runningTurn = new Map([['record:calendar-task:turn-0', { handoff_id: 'record:calendar-task:turn-0', mode: 'turn', giver_waits: true, started_at: NOW }]]);
  assert.equal(plan({ ...base, settings: { ...settings, max_concurrent: 1 }, started: runningTurn, open: batch(2) }).start.length, 1, 'a running turn holds no place');
});

test('those started keep the workflow_order.first order: content steps, then correction steps, then other work', () => {
  const other = step(900, { handoff_id: 'record:calendar-task:other', workflow: undefined, priority: 4 });
  const content = [step(800, { handoff_id: 'record:calendar-task:content-a', workflow: CONTENT }), step(801, { handoff_id: 'record:calendar-task:content-b', workflow: CONTENT })];
  const open = [other, ...batch(3), ...content];
  const { start } = plan({ ...base, open });
  assert.deepEqual(ids(start), ['record:calendar-task:content-b', 'record:calendar-task:content-a',
    'record:calendar-task:batch-0002', 'record:calendar-task:batch-0001', 'record:calendar-task:batch-0000', other.handoff_id]);
});

test('a waiting turn is started first, even with 400 batch steps queued before it', () => {
  const { start } = plan({ ...base, open: [...batch(400), turn('record:calendar-task:turn-1')] });
  assert.equal(start[0].handoff_id, 'record:calendar-task:turn-1');
  assert.equal(start[0].mode, 'turn');
  assert.equal(start[0].giver_waits, true);
  assert.ok(start.slice(1).every(job => !job.giver_waits));
});

test('a turn whose wait has passed is ordinary work again: it keeps its place behind the listed workflows', () => {
  const expired = turn('record:calendar-task:turn-old', { giver_waits_until: EARLIER });
  assert.equal(giverWaits(expired, NOW), false);
  const { ready } = plan({ ...base, open: [expired, ...batch(3)] });
  assert.equal(ids(ready).at(-1), expired.handoff_id);
  assert.ok(ready.every(job => !job.giver_waits));
  for (const until of [undefined, null, 'soon', 42, NOW]) assert.equal(giverWaits(turn('t', { giver_waits_until: until }), NOW), false, String(until));
});

test('two turns at once both start, and a turn and a high-priority batch step both start', () => {
  const two = plan({ ...base, open: [...batch(5), turn('record:calendar-task:turn-a'), turn('record:calendar-task:turn-b')] });
  assert.deepEqual(ids(two.start).slice(0, 2), ['record:calendar-task:turn-a', 'record:calendar-task:turn-b']);
  const high = step(99, { handoff_id: 'record:calendar-task:batch-high', priority: 3 });
  const mixed = plan({ ...base, open: [...batch(10), high, turn('record:calendar-task:turn-1')] });
  assert.deepEqual(ids(mixed.start).slice(0, 2), ['record:calendar-task:turn-1', high.handoff_id]);
});

test('with only batch work the taking order is as it was', () => {
  const own = step(7, { handoff_id: 'record:calendar-task:batch-own', workflow: undefined, priority: 100, input: { arrived: { from_person: true } } });
  const content = step(8, { handoff_id: 'record:calendar-task:batch-content', workflow: CONTENT });
  const other = step(9, { handoff_id: 'record:calendar-task:batch-other', workflow: undefined, priority: 4 });
  const open = [other, ...batch(4), content, own];
  const { ready } = plan({ ...base, open });
  assert.deepEqual(ids(ready), [own.handoff_id, content.handoff_id, 'record:calendar-task:batch-0003', 'record:calendar-task:batch-0002',
    'record:calendar-task:batch-0001', 'record:calendar-task:batch-0000', other.handoff_id]);
  assert.deepEqual(ids([...open].sort(takingOrderOf(settings, NOW))), ids(ready));
});

test('a computer that never measured a run starts one, so the next pass can measure it', () => {
  const { start, left } = plan({ ...base, footprint: null, open: batch(5) });
  assert.equal(start.length, 1);
  assert.equal(left['no run is measured on this computer yet, so one starts and the next pass measures it'], 4);
});

test('the footprint is the mean of each running run with every descendant, from one ps table; none running is null', () => {
  const table = () => [
    '100 1 409600 10.0', '101 100 81920 5.0', '102 101 40960 0.0', // run 100: 400 + 80 + 40 MB, 15% CPU
    '200 1 204800 1.0', // run 200: 200 MB, 1% CPU
    '300 1 999999 99.0', // not a run of this taker
  ].join('\n');
  const measured = measureFootprint([100, 200], { table, cores: 18 });
  assert.equal(measured.runs, 2);
  assert.equal(measured.memory_bytes, ((400 + 80 + 40) * MB + 200 * MB) / 2);
  assert.equal(measured.load_per_core, (16 / 100 / 18) / 2);
  assert.equal(measureFootprint([], { table, cores: 18 }), null);
  assert.equal(measureFootprint([undefined, 999], { table, cores: 18 }), null);
});
