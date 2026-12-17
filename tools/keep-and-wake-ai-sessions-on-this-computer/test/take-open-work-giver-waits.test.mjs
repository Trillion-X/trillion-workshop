// A task whose giver waits on it now (giver_waits_until, kept by tools/plan-tasks-and-todo-lists from a give with --wait)
// is taken on its own lane (take-open-work.json tasks.giver_waits): first in the taking order, and started in the same pass
// as the one batch run, without the batch run's place. Every other task keeps the order it had (workflow_order, priority,
// age). Why (Dec 17 2026): a spoken turn waited To do behind 428 say-each-rule steps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { giverWaits, plan, takingOrderOf } from '../harness/take-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-17T12:34:11.000Z';
const LATER = '2026-12-17T12:40:51.000Z';
const EARLIER = '2026-12-17T12:30:00.000Z';
const ME = 'ai:take-open-work-server';
const REPLY = { type: 'object', required: ['reply'], properties: { reply: { type: 'string', minLength: 1 } } };
const CORRECTION = 'workflow:make-a-correction-hold-everywhere';
// As on the Mac whose turn waited (its own take-open-work.computer.json, Dec 17 2026): correction steps are listed work too.
const settings = { ...settingsFile, headroom: { most_load_per_core: Infinity, least_free_memory_bytes: 0 }, use_ai: 'claude',
  working_folder: '/work', triage: undefined, work_mcp: undefined,
  tasks: { ...settingsFile.tasks, workflow_order: { ...settingsFile.tasks.workflow_order, first: [...settingsFile.tasks.workflow_order.first, CORRECTION] } } };
const MEASURED = { load_per_core: 0, free_memory_bytes: Infinity };
const base = { agents: [], settings, started: new Map(), headroom: MEASURED, chats: new Map(), agent_id: ME, computer: 'server', now: NOW };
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

test('a waiting turn starts in the same pass as the one batch run, though 400 batch steps were queued first', () => {
  const queued = batch(400);
  const { start, left } = plan({ ...base, open: [...queued, turn('record:calendar-task:turn-1')] });
  assert.deepEqual(ids(start), ['record:calendar-task:turn-1', queued[399].handoff_id], 'the turn and the oldest batch step');
  assert.equal(start[0].mode, 'turn');
  assert.equal(start[0].giver_waits, true);
  assert.equal(start[1].giver_waits, undefined, 'the batch run is the ordinary one');
  assert.equal(left['one run starts per pass'], 399, 'the rest of the batch waits exactly as before');
});

test('a turn whose wait has passed is ordinary work again: it keeps its place behind the listed workflows', () => {
  const queued = batch(3);
  const expired = turn('record:calendar-task:turn-old', { giver_waits_until: EARLIER });
  assert.equal(giverWaits(expired, NOW), false);
  const { start, ready } = plan({ ...base, open: [expired, ...queued] });
  assert.deepEqual(ids(start), [queued[2].handoff_id], 'only the one batch run starts');
  assert.equal(ids(ready).at(-1), expired.handoff_id, 'the expired turn is ordered as any other task');
  assert.ok(ready.every(job => !job.giver_waits));
  // No wait at all, a wait that is not a time, and a wait ending now are not waits either.
  for (const until of [undefined, null, 'soon', 42, NOW]) assert.equal(giverWaits(turn('t', { giver_waits_until: until }), NOW), false, String(until));
});

test('two turns at once both start, beside the one batch run; more than most_per_pass wait for the next pass', () => {
  const queued = batch(5);
  const two = plan({ ...base, open: [...queued, turn('record:calendar-task:turn-a'), turn('record:calendar-task:turn-b')] });
  assert.deepEqual(ids(two.start), ['record:calendar-task:turn-a', 'record:calendar-task:turn-b', queued[4].handoff_id]);
  const most = settings.tasks.giver_waits.most_per_pass;
  const many = Array.from({ length: most + 2 }, (_, n) => turn(`record:calendar-task:turn-${n}`));
  const crowded = plan({ ...base, open: [...queued, ...many] });
  assert.equal(crowded.start.filter(job => job.giver_waits).length, most);
  assert.equal(crowded.left['more waited-on tasks than one pass starts'], 2);
  assert.equal(crowded.start.filter(job => !job.giver_waits).length, 1, 'the batch run still starts');
});

test('a turn and a high-priority batch step both start: the turn on its lane, the step in the batch run', () => {
  const queued = batch(10);
  const high = step(99, { handoff_id: 'record:calendar-task:batch-high', priority: 3 });
  const { start } = plan({ ...base, open: [...queued, high, turn('record:calendar-task:turn-1')] });
  assert.deepEqual(ids(start), ['record:calendar-task:turn-1', high.handoff_id]);
});

test('with only batch work the order and the one run per pass are as they were', () => {
  const own = step(7, { handoff_id: 'record:calendar-task:batch-own', workflow: undefined, priority: 100, input: { arrived: { from_person: true } } });
  const content = step(8, { handoff_id: 'record:calendar-task:batch-content', workflow: 'workflow:make-one-piece-of-content-from-audience-to-publish' });
  const other = step(9, { handoff_id: 'record:calendar-task:batch-other', workflow: undefined, priority: 4 });
  const open = [other, ...batch(4), content, own];
  const { start, ready, left } = plan({ ...base, open });
  // The order the rules gave before this lane, written out: the person's own words, then content steps, then correction
  // steps oldest first (workflow_order.first), then an urgent task of no listed workflow.
  assert.deepEqual(ids(ready), [own.handoff_id, content.handoff_id, 'record:calendar-task:batch-0003', 'record:calendar-task:batch-0002',
    'record:calendar-task:batch-0001', 'record:calendar-task:batch-0000', other.handoff_id]);
  assert.deepEqual(ids([...open].sort(takingOrderOf(settings, NOW))), ids(ready), 'the comparator alone gives the same order');
  assert.equal(start.length, 1, 'one run per pass');
  assert.equal(left['one run starts per pass'], ready.length - 1);
  assert.equal(left['more waited-on tasks than one pass starts'], undefined);
});

test('a waited-on run holds no batch place, and with no headroom nothing starts on either lane', () => {
  const capped = { ...settings, max_concurrent: 1 };
  const runningTurn = new Map([['record:calendar-task:turn-0', { handoff_id: 'record:calendar-task:turn-0', mode: 'turn', giver_waits: true, started_at: NOW }]]);
  const withTurn = plan({ ...base, settings: capped, started: runningTurn, open: batch(2) });
  assert.equal(withTurn.start.length, 1, 'the running turn does not fill the one batch place');
  const runningBatch = new Map([['record:calendar-task:batch-x', { handoff_id: 'record:calendar-task:batch-x', mode: 'claim', started_at: NOW }]]);
  const full = plan({ ...base, settings: capped, started: runningBatch, open: [...batch(2), turn('record:calendar-task:turn-1')] });
  assert.deepEqual(ids(full.start), ['record:calendar-task:turn-1'], 'a full batch lane leaves the waiting turn its own lane');
  const busy = plan({ ...base, headroom: { load_per_core: Infinity, free_memory_bytes: 0 }, settings: { ...settings, headroom: { most_load_per_core: 1, least_free_memory_bytes: 1 } }, open: [...batch(2), turn('record:calendar-task:turn-1')] });
  assert.deepEqual(busy.start, []);
  assert.equal(busy.left['the computer has no headroom now'], 3);
});
