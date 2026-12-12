import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { instructionPromptContext, plan, resultFileOf, runPass, startedRecords, taskInstructionContext } from '../harness/take-open-work.mjs';
import shared from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-04T10:14:28.312Z';
const ME = 'ai:take-open-work-fixture';
const ID = 'record:calendar-task:reviewed-original';
const measured = { load_per_core: 0, free_memory_bytes: Infinity };
const settings = { ...shared, working_folder: tmpdir(), headroom: { most_load_per_core: Infinity, least_free_memory_bytes: 0 },
  use_ai: 'claude', work_mcp: null, triage: null, tasks_store: 'existing-task-store' };
const item = extra => ({ handoff_id: ID, task: true, state: 'open', status: 'To do', assignees: [ME],
  sent_by: 'person:original-giver', description: 'Preserve the completed source work and install the remaining consumer.',
  outcome: 'The existing consumer uses the intended source', source: { kind: 'chat', ref: 'claude-code:new' }, ...extra });
const review = { by: 'person:original-giver', at: '2026-12-04T10:12:51.735Z', words: 'First verify the shared process group, keep the original claim and restart intent, then reload the same registered service only at its safe boundary.' };
const continuation = { owner: ME, action: 'Read the kept restart receipt before repeating any operation.', after: NOW, reason: 'The placed source has not yet been adopted.' };

test('only current declared review fields travel; unrelated details and history never become instructions', () => {
  const task = item({ resumed: { ...review, invented_command: 'unrelated action' }, continuation: { ...continuation, private_payload: 'not relevant' },
    details: { arbitrary: 'not an instruction' }, history: ['older review'], obligations: [{ id: 'install', outcome: 'Use the saved consumer' }] });
  const before = structuredClone(task);
  assert.deepEqual(taskInstructionContext(task, settings), { resumed: review, continuation });
  assert.deepEqual(task, before, 'the original contract and current instructions are not rewritten');
});

test('large instructions are referenced whole and never silently truncated', () => {
  const task = item({ resumed: { ...review, words: 'x'.repeat(9000) }, continuation });
  const complete = taskInstructionContext(task);
  assert.deepEqual(complete, { resumed: task.resumed, continuation });
  const context = instructionPromptContext(complete, settings, '/existing/started/exact-claim.json');
  assert.deepEqual(context, { read_complete_instruction_context_before_work: { receipt: '/existing/started/exact-claim.json', field: 'task_instruction_context' }, complete_fields_exceed_prompt_limit: true });
  assert.ok(JSON.stringify(context).length < settings.tasks.instruction_context_max_chars);
  assert.equal(task.resumed.words.length, 9000);
  assert.equal(taskInstructionContext(item({}), settings), null);
});

test('an actual delegated child reads oversized complete instructions from its exact receipt without a task tool', async t => {
  const folder = tempFolder(join(tmpdir(), 'delegated-large-instructions-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const observed = join(folder, 'child-read.json');
  const id = `${settings.tasks.step_task_prefix}existing-engine-run:answer`;
  const words = 'Keep the original accepted effects and the exact claim. '.repeat(180);
  const current = item({ handoff_id: id, source: null, resumed: { ...review, words }, continuation,
    asks: { do: 'Read only the kept instruction context and return that it was read.', submit: { type: 'object',
      properties: { read: { type: 'boolean' } }, required: ['read'] } },
    told_as: { source: 'workflow-step-answered', payload: { workflow: 'workflow:existing-question', step: 'answer', run: { run: 'existing-engine-run' } } } });
  const runSettings = { ...settings, state_folder: folder };
  const result = resultFileOf(runSettings, id);
  const script = `
    import {readFileSync,writeFileSync} from 'node:fs';
    const env = JSON.parse(process.env[${JSON.stringify(settings.tasks.execution_context.environment)}]);
    const kept = JSON.parse(readFileSync(env.receipt, 'utf8'));
    const prompt = process.argv[1];
    if (!prompt.includes(env.receipt) || !prompt.includes('task_instruction_context')) throw new Error('The bounded prompt did not name this claim receipt');
    if (prompt.includes(kept.task_instruction_context.resumed.words)) throw new Error('Oversized instructions leaked into the prompt');
    if (!prompt.includes('Do not call any task tool')) throw new Error('The delegated permission boundary changed');
    writeFileSync(${JSON.stringify(observed)}, JSON.stringify({instructions:kept.task_instruction_context,claim:kept.taken_at,request_key:env.request_key,prompt_length:prompt.length}));
    writeFileSync(${JSON.stringify(result)},JSON.stringify({result:{read:true},evidence:'The exact kept claim receipt was read locally without any task or store tool.'}));
  `;
  runSettings.ais = [{ id: 'claude', label: 'Existing test executor', command: [process.execPath, '--input-type=module', '-e', script, '--', '{prompt}'] }];
  let state = 'open';
  const calls = [];
  const call = Object.assign(async (path, body) => {
    calls.push(path);
    if (path === '/handoffs/open-page') return { work: [current], agents: [], next_after: null };
    if (path === '/handoffs/take') { state = 'taken'; return { handoff: { ...current, state, taken_by: ME, taken_at: NOW } }; }
    if (path === '/handoffs/read') return { handoff: { ...current, state, taken_by: ME, taken_at: NOW } };
    if (path === '/handoffs/finish') state = 'finished';
    return {};
  }, { tasks: true });
  const pass = await runPass({ settings: runSettings, call, computer: 'Fixture', now: () => new Date(NOW),
    locate: () => process.execPath, measure: () => measured });
  const [ended] = await Promise.all(pass.runs);
  assert.equal(ended.code, 0);
  const read = JSON.parse(readFileSync(observed, 'utf8'));
  assert.deepEqual(read.instructions, { resumed: { ...review, words }, continuation });
  assert.equal(read.claim, NOW);
  assert.equal(read.request_key, startedRecords(folder).all().get(id).request_key);
  assert.ok(read.prompt_length < words.length);
  assert.equal(calls.filter(path => path === '/handoffs/take').length, 1);
});

for (const transport of ['claude-code:new', 'opencode:new']) {
  test(`the actual ${transport} reply-task launch receives the successful take's review and exact claim, not the stale listing`, async t => {
    const folder = tempFolder(join(tmpdir(), 'task-instruction-delivery-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const stale = item({ source: { kind: 'chat', ref: transport }, description: 'Return the saved next action exactly as it was received.',
      outcome: 'The requested instruction receipt is returned.',
      asks: { submit: { type: 'object', required: ['reply'], properties: { reply: { type: 'string' } } } },
      resumed: { ...review, words: 'Obsolete next action.' },
      continuation: { ...continuation, action: 'Obsolete continuation.' } });
    const taken = { ...stale, state: 'taken', status: 'In progress', taken_by: ME, taken_at: NOW, resumed: review, continuation };
    let given = null, launches = 0;
    const call = Object.assign(async path => {
      if (path === '/handoffs/open-page') return { work: [stale], agents: [], next_after: null };
      if (path === '/handoffs/take' || path === '/handoffs/read') return { handoff: taken };
      return {};
    }, { tasks: true });
    const pass = await runPass({ settings: { ...settings, state_folder: folder }, call, computer: 'Fixture', now: () => new Date(NOW),
      locate: name => `/fixture/${name}`, measure: () => measured, spawnRun: (_program, args) => {
        launches += 1;
        const child = new EventEmitter(); child.pid = process.pid; child.kill = () => {};
        child.stdin = { on() {}, end: text => { given = text; } };
        if (transport === 'opencode:new') given = args.at(-1);
        setImmediate(() => child.emit('close', 1));
        return child;
      } });
    await Promise.all(pass.runs);
    assert.equal(launches, 1);
    assert.ok(given.includes(review.words));
    assert.ok(given.includes(continuation.action));
    assert.ok(given.includes(ID) && given.includes(ME) && given.includes(NOW));
    assert.ok(!given.includes('Obsolete next action.') && !given.includes('Obsolete continuation.'));
    assert.ok(given.endsWith(stale.description), 'the original request survives byte for byte');
    assert.deepEqual(startedRecords(folder).all().get(ID).task_instruction_context, { resumed: review, continuation });
  });
}

test('the original-task prompt preserves outcome and obligations while delivering its latest canonical review', async t => {
  const folder = tempFolder(join(tmpdir(), 'original-instruction-delivery-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const original = item({ resumed: review, continuation, obligations: [{ id: 'land', outcome: 'Preserve the controlled source landing' },
    { id: 'install', outcome: 'The real consumer loads it' }], acceptance: { outcome: 'The existing consumer uses the intended source',
    target: { type: 'user', id: 'user:real-consumer' }, rules: [{ id: 'outcome', path: 'ready', equals: [true] },
      { id: 'land', path: 'landed', equals: [true] }, { id: 'install', path: 'installed', equals: [true] }] } });
  const before = structuredClone(original);
  const taken = { ...original, state: 'taken', status: 'In progress', taken_by: ME, taken_at: NOW };
  let given;
  const call = Object.assign(async path => {
    if (path === '/handoffs/open-page') return { work: [original], agents: [], next_after: null };
    if (path === '/handoffs/take' || path === '/handoffs/read') return { handoff: taken };
    return {};
  }, { tasks: true });
  const pass = await runPass({ settings: { ...settings, state_folder: folder }, call, computer: 'Fixture', now: () => new Date(NOW),
    locate: name => `/fixture/${name}`, measure: () => measured, spawnRun: () => {
      const child = new EventEmitter(); child.pid = process.pid; child.kill = () => {};
      child.stdin = { on() {}, end: text => { given = text; } };
      setImmediate(() => child.emit('close', 1));
      return child;
    } });
  await Promise.all(pass.runs);
  assert.ok(given.includes(review.words) && given.includes(original.outcome) && given.includes(original.description));
  assert.match(given, /Preserve the giver, assignees, original outcome, obligations, acceptance and authorization boundaries/);
  assert.ok(!given.includes('{taken_at}'));
  assert.deepEqual(original, before);
  assert.equal(startedRecords(folder).all().get(ID).worker_finishes, true);
});

test('a canonical review does not override an explicit stop, cancellation, or another worker completion', () => {
  const base = { agents: [], settings, started: new Map(), headroom: measured, chats: new Map(), agent_id: ME, computer: 'Fixture', now: NOW };
  for (const stopped of [{ user_stop: true }, { user_stop: { requested: true, no_automatic_resume: true } },
    { continuation: { ...continuation, cancelled: true } }, { status: 'Not needed', state: 'finished' }, { status: 'Done', state: 'finished' }]) {
    assert.equal(plan({ ...base, open: [item({ resumed: review, ...stopped })] }).start.length, 0);
  }
});
