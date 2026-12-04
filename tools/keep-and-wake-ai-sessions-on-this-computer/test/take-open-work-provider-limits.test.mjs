// The observed Dec 4 Codex failure must survive JSONL formatting and a helper restart without burning task attempts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { limitResetAt, plan, reachedLimit, runPass, startedRecords } from '../harness/take-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-04T06:49:55.000Z';
const LIMIT = 'You’ve hit your usage limit. Try again at Dec 10th, 2026 1:50 AM.';
const JSONL = [
  { type: 'thread.started', thread_id: 'observed-session' },
  { type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'Codex is ignoring 1 unrecognized configuration setting.' } },
  { type: 'turn.started' },
  { type: 'error', message: LIMIT },
  { type: 'turn.failed', error: { message: LIMIT } },
].map(row => JSON.stringify(row)).join('\n');
const settings = { ...settingsFile, use_ai: 'codex', ai_order: ['codex'], ais: settingsFile.ais.filter(row => row.id === 'codex'),
  ai_auth: undefined, headroom: { most_load_per_core: Infinity, least_free_memory_bytes: 0 },
  working_folder: '/work', triage: undefined, work_mcp: undefined };
const ME = 'ai:take-open-work-fixture';
const task = (id, ref = 'codex:new') => ({ handoff_id: id, task: true, state: 'open', status: 'To do', assignees: [ME],
  priority: 'medium', sent_at: NOW, sent_by: 'ai:coordinator', input: {}, description: 'Return the requested reply.',
  asks: { submit: { type: 'object', required: ['reply'], properties: { reply: { type: 'string' } } } },
  source: { kind: 'chat', ref }, handed_at: NOW, hold_until: null });
const planning = { agents: [], settings, started: new Map(), headroom: { load_per_core: 0, free_memory_bytes: Infinity },
  chats: new Map(), agent_id: ME, computer: 'Fixture', now: NOW };

test('provider error envelopes recognize the actual Codex quota refusal but assistant and tool quotes do not', () => {
  assert.equal(reachedLimit(settings, JSONL), true);
  assert.equal(reachedLimit(settings, LIMIT), true);
  assert.equal(reachedLimit(settings, JSON.stringify({ type: 'turn.failed', error: { codex_error_info: 'usage_limit_exceeded' } })), true);
  assert.equal(reachedLimit(settings, JSON.stringify({ type: 'result', is_error: true, result: "You've hit your weekly limit" })), true);
  for (const row of [
    { type: 'item.completed', item: { type: 'agent_message', text: LIMIT } },
    { type: 'item.completed', item: { type: 'command_execution', output: LIMIT } },
    { type: 'result', is_error: false, result: LIMIT },
    { type: 'error', message: 'A service error interrupted the turn.' },
  ]) assert.equal(reachedLimit(settings, JSON.stringify(row)), false, JSON.stringify(row));
});

test('Codex reset uses the native local clock and explicit date, with invalid and expired timestamps rejected', () => {
  const now = Date.parse(NOW);
  assert.equal(limitResetAt(settings, JSONL, now, 'America/Chicago'), '2026-12-10T07:50:00.000Z');
  assert.equal(limitResetAt(settings, JSONL, now, 'America/Los_Angeles'), '2026-12-10T09:50:00.000Z');
  assert.equal(limitResetAt(settings, 'Try again at 1:50 AM.', now, 'America/Chicago'), '2026-12-04T07:50:00.000Z');
  for (const text of ['Try again at Dec 3rd, 2026 1:50 AM.', 'Try again at Feb 30th, 2027 1:50 AM.', 'Try again at Dec 10th, 2026 1:99 AM.', 'Try again at 12:01 AM.']) {
    assert.equal(limitResetAt(settings, text, now, 'America/Chicago'), null, text);
  }
  assert.equal(limitResetAt(settings, JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: LIMIT } }), now, 'America/Chicago'), null);
});

test('own-sign-in cooldown blocks claims and named Codex turns, while an explicit Claude turn keeps its provider', () => {
  const resting = { ...settings, resting: { codex: '2026-12-10T07:50:00.000Z' } };
  const plain = { ...task('plain'), source: undefined };
  const held = plan({ ...planning, settings: resting, open: [task('codex'), plain] });
  assert.deepEqual(held.start, []);
  assert.equal(held.left['its AI is resting'], 2);
  const named = plan({ ...planning, settings: resting, open: [task('claude', 'claude-code:new')] }).start[0];
  assert.equal(named.mode, 'turn');
  assert.equal(named.command[0], 'claude');
  assert.equal(named.ai_id, 'claude');
  const bothRest = plan({ ...planning, settings: { ...resting, resting: { ...resting.resting, claude: '2026-12-05T07:50:00.000Z' } }, open: [task('claude', 'claude-code:new')] });
  assert.deepEqual(bothRest.start, []);
  assert.equal(bothRest.left['its AI is resting'], 1);
  const fallback = { ...resting, ais: settingsFile.ais, ai_order: ['codex', 'claude'] };
  assert.equal(plan({ ...planning, settings: fallback, open: [plain] }).start[0].ai_id, 'claude');
});

test('a real JSONL limit releases the exact claim, persists a cooldown across restart, and the original task completes after reset', async () => {
  const folder = tempFolder(join(tmpdir(), 'provider-limit-restart-'));
  const item = task('record:calendar-task:provider-limit-proof');
  let state = 'open';
  let at = NOW;
  let takes = 0;
  let spawns = 0;
  const calls = [];
  const call = Object.assign(async (path, body) => {
    calls.push({ path, body });
    if (path === '/handoffs/open-page') return { work: [{ ...item, state }], agents: [], next_after: null };
    if (path === '/handoffs/take') { state = 'taken'; takes += 1; }
    if (path === '/handoffs/release') { assert.equal(body.taken_at, at); state = 'open'; }
    if (path === '/handoffs/finish') state = 'finished';
    return { handoff: { ...item, state, taken_by: state === 'taken' ? ME : null, taken_at: at } };
  }, { tasks: true });
  const spawnRun = (_program, _args, options) => {
    spawns += 1;
    const code = spawns === 1 ? 1 : 0;
    writeSync(options.stdio[1], code ? JSONL : JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'The original requested outcome has been verified.' } }));
    const listeners = {};
    setTimeout(() => listeners.close?.(code), 5);
    return { pid: process.pid, stdin: { on() {}, end() {} }, on: (name, fn) => { listeners[name] = fn; } };
  };
  const pass = configured => runPass({ settings: { ...configured, state_folder: folder }, call, computer: 'Fixture',
    now: () => new Date(at), locate: name => `/fixture/${name}`, spawnRun,
    measure: () => planning.headroom });
  const first = await pass(settings);
  assert.equal((await Promise.all(first.runs))[0].limit, true);
  assert.equal(state, 'open');
  const original = startedRecords(folder).all().get(item.handoff_id);
  assert.equal(original.limit_hit, true);
  assert.equal(original.executor_starts, 0, 'quota refusal is not a work attempt');
  const kept = JSON.parse(readFileSync(join(folder, 'resting.json'), 'utf8'));
  assert.equal(kept.codex.until, limitResetAt(settings, JSONL, Date.parse(NOW)));
  assert.match(kept.codex.because, /hit your usage limit/);
  const restarted = { ...settings, resting: { codex: kept.codex.until } };
  at = new Date(Date.parse(NOW) + 10 * 60000).toISOString();
  const waiting = await pass(restarted);
  assert.deepEqual(waiting.started, []);
  assert.equal(takes, 1);
  assert.equal(spawns, 1);
  at = new Date(Date.parse(kept.codex.until) + 60000).toISOString();
  const continued = await pass(restarted);
  assert.equal((await Promise.all(continued.runs))[0].finished, true);
  assert.equal(state, 'finished');
  assert.equal(takes, 2);
  assert.equal(spawns, 2);
  assert.equal(calls.filter(row => row.path === '/handoffs/finish').length, 1);
});
