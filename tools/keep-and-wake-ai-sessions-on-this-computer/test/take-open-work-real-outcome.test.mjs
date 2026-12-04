// A chat source selects an executor; its stdout does not establish the task's real outcome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { finishTurn, finishWithAnswer, plan, recoverOwnedRuns, runPass, startedRecords } from '../harness/take-open-work.mjs';
import shared from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-04T14:00:00.000Z';
const ME = 'ai:existing-worker';
const ID = 'record:calendar-task:real-outcome';
const OUTCOME = 'Install the published correction and verify the actual running consumer.';
const REPLY = 'The fix is built and tested but not deployed. The live consumer has not been checked.';
const REPLY_SHAPE = { type: 'object', required: ['reply'], properties: { reply: { type: 'string', minLength: 1 } } };
const settings = { ...shared, tasks_store: 'existing-fixture-store', use_ai: 'claude', ai_order: ['claude'],
  working_folder: tmpdir(), work_mcp: null, triage: null,
  headroom: { most_load_per_core: Infinity, least_free_memory_bytes: 0 } };
const task = extra => ({ task: true, handoff_id: ID, state: 'open', status: 'To do',
  assignees: [ME], source: { kind: 'chat', ref: 'claude-code:new' }, outcome: OUTCOME,
  description: OUTCOME, sent_at: NOW, sent_by: 'person:original-giver', ...extra });
const job = { handoff_id: ID, agent_id: ME, taken_at: NOW, source_id: 'claude-code:new', fresh: true, session: 'original-session' };
const planned = item => plan({ open: [item], agents: [], settings, started: new Map(), chats: new Map(),
  headroom: { load_per_core: 0, free_memory_bytes: Infinity }, agent_id: ME, computer: 'Fixture', now: NOW });
const answerAcceptance = () => ({ outcome: OUTCOME, target: { type: shared.tasks.kind, id: ID },
  rules: [{ id: 'outcome', path: 'answer', required: true }] });

test('a new task without an explicit answer schema uses the existing original-task route before any chat reply', () => {
  for (const source of [{ kind: 'chat', ref: 'claude-code:new' }, undefined]) {
    const original = task({ source });
    const before = structuredClone(original);
    const [run] = planned(original).start;
    assert.ok(run, 'the assigned work keeps its existing native execution route');
    assert.equal(run.mode, 'turn');
    assert.equal(run.worker_finishes, true);
    assert.match(run.prompt, /actual persisted consumer/);
    assert.match(run.prompt, /A chat reply or exit code does not finish/);
    assert.deepEqual(original, before, 'planning does not invent or change acceptance');
  }
});

test('an old answer-present acceptance does not turn a real task into an answer-only task', () => {
  const original = task({ acceptance: answerAcceptance() });
  assert.equal(planned(original).start[0].worker_finishes, true);
  assert.deepEqual(original.acceptance, answerAcceptance());
});

test('selecting an existing native executor does not grant unrelated or unassigned work to this computer', () => {
  const nobody = planned(task({ source: undefined, assignees: [] }));
  assert.deepEqual(nobody.start, []);
  assert.equal(nobody.left['handed to nobody'], 1);
  const other = planned(task({ source: undefined, assignees: ['ai:another-owner'] }));
  assert.deepEqual(other.start, []);
  assert.equal(other.left['handed to a named agent'], 1);
});

test('a retained reply never fabricates completion without an explicit answer schema, whatever the prose says', async () => {
  for (const out of [REPLY, 'Everything is done.']) for (const acceptance of [undefined, answerAcceptance()]) {
    const calls = [];
    const refusal = await finishTurn(async (...args) => calls.push(args), settings, {
      job: { ...job }, read: task({ acceptance }), out, outPath: '/original.out', logPath: '/original.log', computer: 'Fixture',
    });
    assert.match(refusal, /no submit shape/);
    assert.deepEqual(calls, [], 'no answer write, generated plan, or finish is allowed');
  }
});

test('the shared answer finisher cannot bypass the explicit answer contract', async () => {
  const calls = [];
  const refusal = await finishWithAnswer(async (...args) => calls.push(args), settings, {
    job: { ...job }, read: task(), answer: { reply: REPLY }, evidence: { ref: '/original.out', observation: 'The reply exists.' },
  });
  assert.match(refusal, /no submit shape/);
  assert.deepEqual(calls, []);
});

test('an explicitly requested reply is checked against its actual schema before it can finish', async () => {
  const calls = [];
  const call = async (path, input) => { calls.push({ path, input }); return {}; };
  const read = task({ outcome: 'Return the requested reply.', asks: { submit: REPLY_SHAPE } });
  assert.equal(await finishTurn(call, settings, { job: { ...job }, read, out: 'The requested reply.',
    outPath: '/answer.out', logPath: '/answer.log', computer: 'Fixture', at: new Date(NOW) }), null);
  assert.deepEqual(calls.map(row => row.path), ['/handoffs/answer', '/handoffs/plan', '/handoffs/finish']);
  assert.equal(calls[0].input.answer.reply, 'The requested reply.');
  const before = calls.length;
  const refused = await finishTurn(call, settings, { job: { ...job },
    read: { ...read, asks: { submit: { type: 'object', required: ['verified'], properties: { verified: { const: true } } } } },
    out: 'Verified.', outPath: '/answer.out', logPath: '/answer.log', computer: 'Fixture' });
  assert.match(refused, /verified is required/);
  assert.equal(calls.length, before, 'nonempty text cannot satisfy a different answer shape');
});

test('unsupported checks, unknown schema keywords, stops and original consumer acceptance still refuse without writes', async () => {
  const cases = [
    task({ asks: { submit: REPLY_SHAPE, checks: [{ tool: 'existing-check' }] } }),
    task({ asks: { submit: { ...REPLY_SHAPE, dependentRequired: { reply: ['verified'] } } } }),
    task({ asks: { submit: REPLY_SHAPE }, obligations: [{ id: 'install', outcome: 'Verify the installed consumer' }] }),
    task({ asks: { submit: REPLY_SHAPE }, user_stop: true }),
    task({ asks: { submit: REPLY_SHAPE }, acceptance: { outcome: OUTCOME, target: { type: 'user', id: 'user:real-consumer' }, rules: [{ path: 'ready', equals: [true] }] } }),
  ];
  for (const read of cases) {
    const calls = [];
    const refusal = await finishTurn(async (...args) => calls.push(args), settings, { job: { ...job }, read,
      out: 'A reply.', outPath: '/answer.out', logPath: '/answer.log', computer: 'Fixture' });
    assert.ok(typeof refusal === 'string' && refusal.length > 0);
    assert.deepEqual(calls, []);
  }
});

test('recovery of an old successful reply-only receipt preserves the result and returns unfinished work without a generated finish', async t => {
  const folder = tempFolder(join(tmpdir(), 'original-reply-not-completion-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const configured = { ...settings, state_folder: folder };
  const records = startedRecords(folder);
  mkdirSync(join(folder, 'runs'), { recursive: true });
  const out = join(folder, 'runs', 'original.out');
  writeFileSync(out, REPLY);
  records.claim({ ...job, mode: 'turn', request_key: 'retained-original-take', started_at: NOW,
    pid: 2_000_000_000, executor_starts: 1, log: join(folder, 'original.log'),
    turn_context: { source_id: job.source_id, fresh: true, session: job.session, out, computer: 'Fixture' } });
  records.update(ID, { ended_at: NOW, code: 0, final_read_pending: true });
  const state = task({ state: 'taken', taken_by: ME, taken_at: NOW, acceptance: answerAcceptance() });
  const calls = [];
  const call = Object.assign(async (path, input) => {
    calls.push({ path, input });
    if (path === '/handoffs/release') state.state = 'open';
    return { handoff: { ...state } };
  }, { tasks: true });
  await recoverOwnedRuns({ settings: configured, call, now: () => new Date(NOW) });
  assert.equal(calls.some(row => ['/handoffs/answer', '/handoffs/plan', '/handoffs/finish'].includes(row.path)), false);
  assert.equal(state.state, 'open');
  assert.equal(readFileSync(out, 'utf8'), REPLY);
  assert.equal(records.one(ID).executor_starts, 1);
  assert.deepEqual(state.acceptance, answerAcceptance());
});

async function changedBeforeTake(t, changed, { loseRelease = false } = {}) {
  const folder = tempFolder(join(tmpdir(), 'original-contract-before-take-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const agent = 'ai:take-open-work-fixture';
  const configured = { ...settings, state_folder: folder };
  const listed = task({ assignees: [agent] });
  let state = { ...listed }, spawns = 0;
  const calls = [];
  const call = Object.assign(async (path, input) => {
    calls.push({ path, input });
    if (path === '/handoffs/open-page') return { work: [listed], agents: [], next_after: null };
    if (path === '/handoffs/take') state = { ...state, ...changed, state: 'taken', taken_by: agent, taken_at: NOW };
    if (path === '/handoffs/release') {
      assert.equal(input.taken_at, NOW);
      if (loseRelease) { loseRelease = false; throw new Error('temporary release transport failure'); }
      state.state = 'open';
    }
    return { handoff: structuredClone(state) };
  }, { tasks: true });
  const pass = await runPass({ settings: configured, call, computer: 'Fixture', now: () => new Date(NOW),
    locate: name => '/fixture/' + name, measure: () => ({ load_per_core: 0, free_memory_bytes: Infinity }),
    spawnRun: () => { spawns += 1; throw new Error('A stale planned contract must not execute.'); } });
  await Promise.all(pass.runs);
  return { configured, call, calls, state, spawns, records: startedRecords(folder) };
}

test('an obligation or acceptance added before the accepted claim prevents stale original execution', async t => {
  assert.ok(shared.tasks.revision_fields.includes('obligations'));
  assert.ok(shared.tasks.revision_fields.includes('acceptance'));
  for (const changed of [
    { obligations: [{ id: 'actual-install', outcome: 'Verify the running installation' }] },
    { acceptance: { outcome: OUTCOME, target: { type: 'user', id: 'user:consumer' }, rules: [{ path: 'installed', equals: [true] }] } },
    { description: 'Preserve the new original instructions before executing.' },
  ]) {
    const w = await changedBeforeTake(t, changed);
    assert.equal(w.spawns, 0);
    assert.equal(w.state.state, 'open');
    for (const [key, value] of Object.entries(changed)) assert.deepEqual(w.state[key], value);
    assert.equal(w.records.one(ID).taken_at, NOW);
    assert.equal(w.records.one(ID).executor_starts, 0);
    assert.equal(w.calls.some(row => ['/handoffs/answer', '/handoffs/plan', '/handoffs/finish'].includes(row.path)), false);
  }
});

test('a lost release after detecting the newer contract retains the original claim for normal recovery', async t => {
  const obligations = [{ id: 'actual-consumer', outcome: 'Verify the required consumer' }];
  const w = await changedBeforeTake(t, { obligations }, { loseRelease: true });
  assert.equal(w.spawns, 0);
  assert.equal(w.state.state, 'taken');
  assert.equal(w.records.one(ID).release_pending, true);
  const request = w.records.one(ID).request_key;
  await recoverOwnedRuns({ settings: w.configured, call: w.call, now: () => new Date(NOW) });
  assert.equal(w.state.state, 'open');
  assert.deepEqual(w.state.obligations, obligations);
  assert.equal(w.records.one(ID).request_key, request);
  assert.equal(w.records.one(ID).executor_starts, 0);
  assert.equal(w.calls.filter(row => row.path === '/handoffs/take').length, 1);
});
