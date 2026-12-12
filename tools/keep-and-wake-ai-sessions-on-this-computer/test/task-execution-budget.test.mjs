import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { executionCeiling, executionAllowance, cumulativeExecutions } from '../harness/task-execution-budget.mjs';
import { proposeSourceReview, reviewedSourceCredit, runPass, startedRecords, takerCard, taskExecutionSource } from '../harness/take-open-work.mjs';
import shared from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-04T18:00:00.000Z', OLD = '2026-12-04T17:00:00.000Z';
const ID = 'record:calendar-task:reviewed-original', ME = 'ai:take-open-work-fixture', GIVER = 'person:original-giver';
const settings = { ...shared, tasks_store: 'fixture-existing-store', use_ai: 'claude', ai_order: ['claude'],
  ais: [{ id: 'claude', label: 'fixture', command: ['node'] }],
  chats: [{ id: 'fixture', ai: 'claude', source_prefix: 'fixture:', turn: { start: ['node'], task_context: true } }],
  tasks: { ...shared.tasks, max_attempts: 3, recovery_after_seconds: 0 } };
const original = () => ({ id: ID, handoff_id: ID, task: true, state: 'blocked', status: 'Waiting',
  title: 'Finish the original installation', description: 'Preserve the landed code and verify the actual original consumer.',
  outcome: 'The actual original consumer works', obligations: [{ id: 'verify', outcome: 'Verify the original consumer.' }],
  source: { kind: 'chat', ref: 'fixture:new' }, input: {}, priority: 4, sent_by: GIVER, sent_at: OLD,
  assignees: [ME], taken_by: ME, taken_at: OLD,
  take_request: { key: 'old-request:take:' + ID, taken_at: OLD }, last_move: { key: 'old-park' },
  continuation: { owner: ME, action: settings.tasks.review_action, after: OLD, reason: 'An earlier loaded source ended the attempt.' } });
const contract = task => Object.fromEntries(settings.tasks.revision_fields.map(field => [field, task[field] ?? null]));
const receipt = task => ({ handoff_id: ID, agent_id: ME, request_key: 'old-request', taken_at: OLD,
  started_at: OLD, ended_at: OLD, released_at: OLD, pid: 2_000_000_000, code: 143, mode: 'turn', ai_id: 'claude',
  turn_context: { source_id: 'fixture:new' }, worker_finishes: true, stopped_timeout: true,
  executor_starts: 3, attempt: 8, parked: true, parked_move: 'old-park', job_contract: contract(task) });
const keepReview = (task, prior, configured = settings) => {
  const review = proposeSourceReview(task, prior, configured, [], { by: GIVER,
    because: 'Read the original saved checkpoint first, then finish only the remaining actual consumer verification.',
    evidence: [{ ref: 'record:existing-loaded-consumer-proof', observation: 'The corrected running source was independently read.' }],
    checked_at: NOW, source: taskExecutionSource() });
  return { ...task, continuation_reviews: [review] };
};

test('provider and productive allowances keep the actual start count and are idempotent per exact receipt', () => {
  const record = receipt(original());
  const quota = { ...record, ...executionAllowance(record, settings, 'provider-refusal') };
  assert.equal(quota.executor_starts, 3);
  assert.equal(executionCeiling(settings, quota), 4);
  assert.deepEqual(executionAllowance(quota, settings, 'provider-refusal'), {
    execution_ceiling: 4, execution_allowances: quota.execution_allowances,
  });
  const progress = { ...quota, ...executionAllowance(quota, settings, 'accepted-consumer-progress', { met: ['verify'] }) };
  assert.equal(progress.executor_starts, 3);
  assert.equal(executionCeiling(settings, progress), 5);
  assert.equal(progress.execution_allowances.length, 2);
});

test('known historical starts are counted once without lowering a retained count', () => {
  const record = receipt(original());
  const history = [record, record, ...Array.from({ length: 4 }, (_, n) => ({ ...record, request_key: 'history-' + n, pid: 100 + n, executor_starts: 1 }))];
  assert.equal(cumulativeExecutions(record, history), 5);
  assert.equal(cumulativeExecutions({ ...record, executor_starts: 9 }, history), 9);
});

test('one exact source review preserves the original provider, obligations and cumulative ceiling', () => {
  const task = original(), record = receipt(task), kept = keepReview(task, record), before = structuredClone(kept);
  const allowed = reviewedSourceCredit(kept, record, settings, [], NOW);
  assert.equal(allowed.executor_starts_before, 3);
  assert.equal(allowed.executor_ceiling, 4);
  assert.equal(allowed.ai_id, 'claude');
  assert.deepEqual(kept, before);
  assert.deepEqual(takerCard(settings, 'Fixture', NOW).execution_source, taskExecutionSource());
});

test('a source review refuses changed source, stale claim, other owner, live worker and every retained stop form', () => {
  const task = original(), record = receipt(task), kept = keepReview(task, record);
  for (const change of [{ status: 'Done' }, { status: 'Not needed' }, { user_stop: true },
    { user_stop: { resume_only_on_new_explicit_user_instruction: true } }, { continuation: { cancelled: true } },
    { taken_by: 'ai:another-owner' }, { taken_at: NOW },
    { continuation: { ...task.continuation, owner: 'person:external-dependency' } }])
    assert.equal(reviewedSourceCredit({ ...kept, ...change }, record, settings, [], NOW), null);
  const changed = structuredClone(kept); changed.continuation_reviews[0].source.identity = '1f:' + '0'.repeat(64);
  assert.equal(reviewedSourceCredit(changed, record, settings, [], NOW), null);
  assert.equal(reviewedSourceCredit(kept, { ...record, pid: process.pid }, settings, [], NOW), null);
  assert.equal(reviewedSourceCredit(kept, { ...record, answer_pending: true }, settings, [], NOW), null);
  assert.equal(reviewedSourceCredit(kept, { ...record, native_delivery: { pending: false } }, settings, [], NOW), null);
});

test('an unknown provider is refused; the exact retained named turn is sufficient to preserve that same provider', () => {
  const task = original(), record = receipt(task), kept = keepReview(task, record);
  assert.ok(reviewedSourceCredit(kept, { ...record, ai_id: undefined }, settings, [], NOW));
  assert.equal(reviewedSourceCredit(kept, { ...record, ai_id: undefined, turn_context: undefined }, settings, [], NOW), null);
  assert.equal(reviewedSourceCredit(kept, { ...record, ai_id: 'other-provider' }, settings, [], NOW), null);
});

test('prose, a changed contract, an answered step, or a reused review never creates an allowance', () => {
  const task = original(), record = receipt(task), kept = keepReview(task, record);
  const changed = { ...task, outcome: 'A different original outcome' };
  const reapprovedChanged = keepReview(changed, record);
  assert.equal(reviewedSourceCredit(reapprovedChanged, record, settings, [], NOW), null);
  assert.equal(reviewedSourceCredit({ ...kept, asks: { submit: { type: 'string' } }, answer: 'kept' }, record, settings, [], NOW), null);
  assert.equal(reviewedSourceCredit({ ...task, resumed: { by: GIVER, at: NOW, words: 'Please continue.' } }, record, settings, [], NOW), null);
  const used = { ...record, request_key: 'later', execution_review: kept.continuation_reviews[0] };
  assert.equal(reviewedSourceCredit(kept, record, settings, [used], NOW), null);
});

test('a retained result blocks source retry and remains untouched', t => {
  const folder = tempFolder(join(tmpdir(), 'source-review-result-')); t.after(() => rmSync(folder, { recursive: true, force: true }));
  const result = join(folder, 'original-result'); writeFileSync(result, 'the exact accepted output');
  const task = original(), record = { ...receipt(task), result_file: result }, kept = keepReview(task, record);
  assert.equal(reviewedSourceCredit(kept, record, settings, [], NOW), null);
  assert.equal(readFileSync(result, 'utf8'), 'the exact accepted output');
});

async function actualPass(t, { grant = false, changed = false } = {}) {
  const folder = tempFolder(join(tmpdir(), 'source-review-executor-')); t.after(() => rmSync(folder, { recursive: true, force: true }));
  const marker = join(folder, 'actual-executions');
  const command = [process.execPath, '-e', 'require("node:fs").appendFileSync(' + JSON.stringify(marker) + ',"once\\n");process.exit(23)'];
  const configured = { ...settings, state_folder: folder, working_folder: folder, work_mcp: null, triage: null, ai_auth: null,
    retry_unfinished_minutes: [0, 0], ais: [{ id: 'claude', label: 'fixture', command }],
    chats: [{ id: 'fixture', ai: 'claude', source_prefix: 'fixture:', turn: { start: command, task_context: true } }] };
  let task = original(); const prior = receipt(task), records = startedRecords(folder); records.claim(prior);
  if (grant) task = keepReview(task, prior, configured);
  else task = { ...task, state: 'open', status: 'To do', last_move: { key: 'prose-resume' },
    resumed: { by: GIVER, at: NOW, words: 'Continue after review.' }, ...(changed ? { description: 'A different description' } : {}) };
  const calls = [];
  const call = Object.assign(async (path, body) => {
    calls.push({ path, body });
    if (path === '/handoffs/open-page') return { work: [structuredClone(task)], agents: [], next_after: null };
    if (path === '/handoffs/resume') task = { ...task, status: 'To do', state: 'open', taken_by: null, taken_at: null,
      last_move: { key: 'exact-reviewed-resume' }, resumed: { by: ME, at: NOW, words: body.because } };
    if (path === '/handoffs/take') task = { ...task, status: 'In progress', state: 'taken', taken_by: ME, taken_at: NOW,
      take_request: { key: body.request_key + ':take:' + ID, taken_at: NOW } };
    if (path === '/handoffs/release') task = { ...task, status: body.park ? 'Waiting' : 'To do', state: body.park ? 'blocked' : 'open',
      continuation: { owner: ME, action: body.park ? settings.tasks.review_action : settings.tasks.recovery_action, after: NOW, reason: body.because } };
    if (path === '/handoffs/consumer-progress' || path === '/handoffs/keep-progress') return { progress: null };
    return { moved: true, handoff: structuredClone(task) };
  }, { tasks: true });
  const pass = () => runPass({ settings: configured, call, computer: 'Fixture', now: () => new Date(NOW),
    locate: () => process.execPath, measure: () => ({ load_per_core: 0, free_memory_bytes: Infinity }) });
  return { records, marker, task: () => task, calls, pass };
}

test('the actual executor consumes exactly one reviewed source allowance on the same original, without resetting starts', async t => {
  const f = await actualPass(t, { grant: true });
  const first = await f.pass(); assert.deepEqual(first.started, [ID]);
  await Promise.all(first.runs);
  assert.equal(f.records.one(ID).executor_starts, 4);
  assert.equal(f.records.one(ID).execution_ceiling, 4);
  assert.equal(f.records.one(ID).attempt, 9);
  assert.equal(f.task().status, 'Waiting');
  assert.equal(readFileSync(f.marker, 'utf8'), 'once\n');
  const second = await f.pass(); assert.deepEqual(second.started, []);
  assert.equal(f.records.one(ID).executor_starts, 4);
  assert.equal(readFileSync(f.marker, 'utf8'), 'once\n');
});

test('a prose resume or changed description cannot launch or erase the exhausted original count', async t => {
  for (const changed of [false, true]) {
    const f = await actualPass(t, { changed });
    const pass = await f.pass(); assert.deepEqual(pass.started, []);
    assert.equal(f.records.one(ID).executor_starts, 3);
    assert.equal(f.calls.some(row => row.path === '/handoffs/take'), false);
  }
});
