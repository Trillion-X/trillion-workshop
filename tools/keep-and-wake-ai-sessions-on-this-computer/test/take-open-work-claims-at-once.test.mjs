// A pass claims its planned starts at once (harness/take-open-work.mjs runPass), and the store's SQL readers it keeps are as many
// as the database's free connections hold (readersHeld). Why (Dec 17 2026): 186 planned starts were claimed one after another,
// about 15 s each, behind one reader that answers one request at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { readersHeld, runPass } from '../harness/take-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-17T17:20:00.000Z';
const FIXTURE = 'ai:take-open-work-fixture';
const POOL = settingsFile.sql_readers;

test('the readers are as many as the free connections hold, at two connections each, and never fewer than one', () => {
  assert.equal(readersHeld({ server_free: 68, this_computer_most: 48 }, POOL), 16, 'this computer\'s slots: (48 - 16) / 2');
  assert.equal(readersHeld({ server_free: 40, this_computer_most: 48 }, POOL), 10, 'the server\'s: (40 - 20) / 2');
  assert.equal(readersHeld({ server_free: 5, this_computer_most: 48 }, POOL), 1, 'a full server still leaves one');
  assert.equal(readersHeld({ server_free: 500, this_computer_most: 200 }, POOL), 92, 'no fixed count: more room, more readers');
});

test('a pass claims its planned starts at once, so it takes the time of one claim, not of each in turn', async t => {
  const folder = tempFolder(join(tmpdir(), 'claims-at-once-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  let tasks = Array.from({ length: 6 }, (_, n) => ({ handoff_id: `record:calendar-task:step-${n}`, task: true, state: 'open', status: 'To do',
    assignees: [FIXTURE], priority: 2, sent_at: NOW, sent_by: 'ai:giver', input: {}, title: `step ${n}`, description: 'write one rule',
    asks: { do: 'write one rule', submit: { type: 'object' }, checks: [] }, handed_at: NOW, hold_until: null }));
  let inFlight = 0, most = 0;
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') return { work: tasks, agents: [], next_after: null };
    if (path === '/handoffs/take') {
      inFlight += 1; most = Math.max(most, inFlight);
      await new Promise(resolve => setTimeout(resolve, 200));
      inFlight -= 1;
      tasks = tasks.map(task => task.handoff_id === body?.handoff_id ? { ...task, state: 'taken', status: 'In progress', taken_by: FIXTURE, taken_at: NOW } : task);
    }
    if (path === '/handoffs/consumer-progress' || path === '/handoffs/keep-progress') return { progress: null };
    return { handoff: tasks.find(task => task.handoff_id === body?.handoff_id) ?? tasks[0] };
  }, { tasks: true });
  // One learned sample of what a run costs (footprintAfter), so the plan admits by it.
  writeFileSync(join(folder, 'footprint.json'), JSON.stringify({ samples: [{ rise_per_run: 0.01, runs: 1, at: NOW }], memory_bytes: 400 * 1024 ** 2 }));
  const command = [process.execPath, '-e', ''];
  const lines = [];
  const began = Date.now();
  const pass = await runPass({ settings: { ...settingsFile, headroom: { ...settingsFile.headroom, least_free_memory_bytes: 0 }, state_folder: folder,
    tasks_store: 'fixture-store', use_ai: 'codex', ai_order: ['codex'], ais: [{ id: 'codex', label: 'fixture', command }], chats: [], ai_auth: null,
    working_folder: folder, work_mcp: null, triage: null },
  call, computer: 'Fixture', now: () => new Date(NOW), locate: () => process.execPath,
  measure: () => ({ load_per_core: 0, free_memory_bytes: 128 * 1024 ** 3, memory_pressure: 1 }),
  measureRun: () => 400 * 1024 ** 2, log: line => lines.push(line) });
  const took = Date.now() - began;
  assert.equal(pass.started.length, 6);
  assert.equal(most, 6, 'every planned claim was in flight together');
  assert.ok(took < 6 * 200, `six 200 ms claims took ${took} ms together, not one after another`);
  assert.equal(new Set(pass.started).size, 6, 'each task started once');
  await Promise.allSettled(pass.runs);
});
