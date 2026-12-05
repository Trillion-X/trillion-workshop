// These are the existing helper's real receipt, launch-gate and process boundaries. The small child below supplies
// only a native protocol response; native host compilation and actual workflow consumption remain separate gates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { finishWithAnswer, nativeStartAllowance, plan, recoverOwnedRuns, resultFileOf, runPass, settleNativeParentRepair, spawnAfterReceipt, startedRecords, takeOpenWorkPass } from '../harness/take-open-work.mjs';
import { continueNativeDelivery, nativeContinuationReady, nativeProcessAlive, nativeProcessState, prepareNativeDelivery } from '../harness/native-workflow-delivery.mjs';
import shared from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-04T11:00:00.000Z';
const ME = 'ai:fixture-native-task-consumer';
const EVENT = 'wf-1790000000-1-workflow_fixture:answer';
const ID = `record:calendar-task:step-${EVENT}`;
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const waitFor = async (predicate, why) => {
  for (let i = 0; i < 250; i += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(why);
};

// A deterministic stand-in for the separately compiled native host. Its effect file is intentionally persistent
// across child deaths so these tests can distinguish a reply replay from launching another AI or losing a result.
const HOST = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
if (process.argv.includes('--protocol')) {
  console.log(JSON.stringify({protocol:'native-task-answer-v1',review_protocol:'native-parent-review-v1',task_store:'fixture-connection',max_request_bytes:524288,max_start_delay_ms:1800000,deadline_kind:'start-before',walk_wall_time_limit:false,requires_own_process_group:true,wf_built_from:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',native_runs:'/native/runs'}));
} else {
  const request=JSON.parse(readFileSync(0,'utf8'));
  if (process.env.NATIVE_STARTED) writeFileSync(process.env.NATIVE_STARTED, String(process.pid));
  if (process.env.NATIVE_EFFECT && !existsSync(process.env.NATIVE_EFFECT)) writeFileSync(process.env.NATIVE_EFFECT, JSON.stringify({answer:JSON.parse(request.answer_text),count:1}));
  if (process.env.NATIVE_BEHAVIOR==='lost-first' && !existsSync(process.env.NATIVE_LOST)) {
    writeFileSync(process.env.NATIVE_LOST,'kept before loss'); process.exit(47);
  }
  if (process.env.NATIVE_WAIT) await new Promise(resolve=>setTimeout(resolve,Number(process.env.NATIVE_WAIT)));
  const keys=['protocol','task','run','workflow','step','event_id','taken_by','taken_at','take_key','take_signature','answer_identity','review_id','review_identity'];
  const reply=Object.fromEntries(keys.map(key=>[key,request[key]]));
  reply.state=process.env.NATIVE_BEHAVIOR==='refused'?'refused':process.env.NATIVE_BEHAVIOR==='downstream-failed'?'pending':'accepted';
  if(reply.state==='accepted') Object.assign(reply,{answered_by:request.taken_by,answered_at:request.offered_at,parent_status:'paused',waiting:['next'],failed:[]});
  else if(reply.state==='pending') Object.assign(reply,{consumed:true,requires_review:true,consumption_marker:{...reply,state:'consumed'},parent_status:'failed',parent_state_file:request.run+'/last.json',waiting:[],failed:[{step:'ship',error:'The downstream delivery needs repair.'}],why:'The original answer was consumed; repair the same parent.'});
  else reply.why='The existing native parent refused this exact answer.';
  if(process.env.NATIVE_WRONG_CLAIM) reply.taken_at='2026-12-04T11:01:00.000Z';
  if(process.env.NATIVE_WRONG_REVIEW) reply.review_identity='1f:'+'b'.repeat(64);
  if(process.env.NATIVE_FINISHED) writeFileSync(process.env.NATIVE_FINISHED,'the native work reached its result');
  if(process.env.NATIVE_DESCENDANT) {
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    writeFileSync(process.env.NATIVE_DESCENDANT,String(child.pid)); child.unref();
  }
  console.log(JSON.stringify(reply));
}
`;

function world(t, overrides = {}) {
  const folder = tempFolder(join(tmpdir(), 'native-task-delivery-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const host = join(folder, 'native-protocol.mjs'); writeFileSync(host, HOST);
  const settings = { ...shared, tasks_store: 'fixture-connection', state_folder: folder,
    tasks: { ...shared.tasks, execution_context: { ...shared.tasks.execution_context,
      native_continuation: { ...shared.tasks.execution_context.native_continuation,
        command: [process.execPath, host, '-'], probe: [process.execPath, host, '--protocol'],
        process_inspection: process.platform === 'darwin' ? shared.tasks.execution_context.native_continuation.process_inspection
          : { program: process.execPath, script: fileURLToPath(new URL('./fixtures/native-process-inspector-linux.mjs', import.meta.url)),
            timeout_ms: 3000, most_bytes: 1048576 },
        retry_after_seconds: [0, 0, 0], ...overrides } } } };
  const records = startedRecords(folder);
  mkdirSync(join(folder, 'results'), { recursive: true });
  const result = resultFileOf(settings, ID);
  const answer = { word: 'ready' };
  write(result, { result: answer, evidence: 'The already-produced exact consumer value was read.' });
  const job = { handoff_id: ID, agent_id: ME, taken_at: NOW, request_key: 'original-native-take',
    started_at: NOW, ended_at: NOW, pid: 2_000_000_000, code: 0, mode: 'claim', result_file: result,
    log: join(folder, 'original.log'), executor_starts: 1,
    workflow_context: { protocol: shared.tasks.execution_context.protocol, source: 'wf-step-answered',
      store: settings.tasks_store, run: '/native/runs/1790000000-1-workflow_fixture', workflow: 'workflow:fixture', step: 'answer' } };
  records.claim(job);
  const state = { handoff_id: ID, state: 'taken', taken_by: ME, taken_at: NOW, outcome: 'Keep the actual observed value',
    asks: { do: 'Read the original consumer', submit: { type: 'object', properties: { word: { const: 'ready' } }, required: ['word'] } },
    take_request: { key: `${job.request_key}:take:${ID}`, signature: '1f:actual-canonical-signature', taken_at: NOW },
    told_as: { source: 'wf-step-answered', event_id: EVENT, payload: { run: job.workflow_context.run,
      workflow: job.workflow_context.workflow, step: 'answer', for: 'anyone' } } };
  const calls = [];
  const env = { ...process.env, NATIVE_EFFECT: join(folder, 'effect.json'), NATIVE_LOST: join(folder, 'lost'), NATIVE_STARTED: join(folder, 'native.pid') };
  const resources = { free_memory_bytes: 20 * 2 ** 30, load_per_core: 0 };
  const options = { now: () => new Date(NOW), locate: program => program, env, spawnRun: spawnAfterReceipt,
    canStart: () => nativeStartAllowance(settings, records, { started: 0 }, () => resources) };
  const prepare = () => prepareNativeDelivery(settings, records, job, state, answer, new Date(NOW));
  const deliver = (extra = {}) => continueNativeDelivery(settings, records, records.one(ID), { ...options, ...extra });
  const call = Object.assign(async (path, body) => {
    calls.push([path, body]);
    if (path === '/handoffs/answer') {
      assert.ok(records.one(ID).native_delivery.pending || records.one(ID).native_delivery.ack?.state === 'accepted',
        'delivery is durable before the answer write, including an already-accepted native return');
      state.answer = body.answer;
    }
    if (path === '/handoffs/continue-native') return deliver({ defer: body.defer_until_exit === true,
      canStart: () => nativeStartAllowance(settings, records, body.native_start_budget ?? { started: 0 }, () => resources) });
    if (path === '/handoffs/plan') state.acceptance = body.acceptance;
    if (path === '/handoffs/finish') {
      assert.equal(records.one(ID).native_delivery.ack.state, 'accepted', 'the native owner must acknowledge before Done');
      state.state = 'finished';
    }
    if (path === '/handoffs/release') state.state = body.park ? 'blocked' : 'open';
    return { handoff: { ...state } };
  }, { tasks: true });
  return { folder, host, settings, records, result, job, state, answer, calls, env, resources, options, prepare, deliver, call };
}

test('an installed protocol is checked without claiming work or starting a workflow', t => {
  const w = world(t);
  assert.equal(nativeContinuationReady(w.settings, program => program, w.env).ready, true);
  assert.equal(nativeContinuationReady(w.settings, program => program, w.env).review_protocol, 'native-parent-review-v1');
  assert.equal(existsSync(w.env.NATIVE_STARTED), false);
  assert.equal(existsSync(w.env.NATIVE_EFFECT), false);
  const old = { ...w.settings, tasks: { ...w.settings.tasks, execution_context: { ...w.settings.tasks.execution_context,
    native_continuation: { ...w.settings.tasks.execution_context.native_continuation, probe: [process.execPath, '-e', 'console.log("{}")'] } } } };
  assert.equal(nativeContinuationReady(old, program => program, w.env).ready, false);
  assert.equal(nativeContinuationReady({ ...w.settings, tasks_store: 'another-connection' }, program => program, w.env).ready, false);
  assert.equal(w.records.one(ID).native_delivery, undefined);
});

test('a native answer is delivered before the original task can become Done', async t => {
  const w = world(t);
  const refusal = await finishWithAnswer(w.call, w.settings, { job: w.job, read: w.state, answer: w.answer,
    evidence: { ref: w.result, observation: 'The original value was checked.' }, at: new Date(NOW) });
  assert.equal(refusal, null);
  assert.deepEqual(w.calls.map(([path]) => path), ['/handoffs/answer', '/handoffs/continue-native', '/handoffs/plan', '/handoffs/finish']);
  assert.equal(w.state.state, 'finished');
  assert.equal(w.records.one(ID).native_delivery.pending, false);
  assert.equal(w.records.one(ID).native_delivery.ack.answered_by, ME);
  assert.deepEqual(read(w.env.NATIVE_EFFECT), { answer: w.answer, count: 1 });
});

for (const change of ['later claim', 'another owner', 'another generation', 'different answer']) {
  test(`the retained original delivery refuses ${change}`, t => {
    const w = world(t); w.prepare();
    if (change === 'later claim') w.state.taken_at = '2026-12-04T11:01:00.000Z';
    if (change === 'another owner') w.state.taken_by = 'ai:other';
    if (change === 'another generation') w.state.told_as.event_id = `${EVENT}~2`;
    if (change === 'different answer') w.answer.word = 'changed';
    assert.throws(w.prepare, error => error.refused === true);
    assert.equal(w.records.one(ID).native_delivery.attempts, 0);
    assert.equal(existsSync(w.env.NATIVE_EFFECT), false);
  });
}

test('an absent native host leaves delivery pending without consuming a native attempt or finishing the task', async t => {
  const w = world(t); w.prepare();
  w.options.locate = () => null;
  const reply = await w.deliver();
  assert.equal(reply.state, 'pending');
  assert.equal(w.records.one(ID).native_delivery.attempts, 0);
  assert.equal(w.records.one(ID).native_delivery.pending, true);
  assert.equal(w.state.state, 'taken');
});

test('bounded unavailable-host checks preserve the result and let existing repair work reach admission', async t => {
  const w = world(t, { retry_after_seconds: [0, 60, 300] }); w.prepare();
  let time = Date.parse(NOW), probes = 0, listed = 0;
  w.options.now = () => new Date(time);
  w.options.locate = () => { probes += 1; return null; };
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') { listed += 1; return { work: [], agents: [] }; }
    assert.notEqual(path, '/handoffs/take', 'the original answer must not be given to another answerer');
    return w.call(path, body);
  }, { tasks: true });
  const pass = () => runPass({ settings: w.settings, call, computer: 'Fixture', now: w.options.now,
    alreadyPublished: true, locate: () => process.execPath, measure: () => ({ free_gb: 100, load_per_core: 0 }) });
  await pass();
  assert.equal(probes, 1);
  assert.equal(w.records.one(ID).native_delivery.unavailable_checks, 1);
  assert.equal(listed, 1, 'unavailable native metadata cannot block unrelated backlog discovery');
  for (let i = 0; i < 3; i += 1) await pass();
  assert.equal(probes, 1, 'an ordinary early pass cannot burn or restart the condition budget');
  time += 60_000; await pass();
  assert.equal(probes, 2); assert.equal(listed, 5);
  time += 300_000; const final = await pass();
  const receipt = w.records.one(ID);
  assert.equal(probes, 3);
  assert.equal(receipt.native_delivery.pending, false);
  assert.equal(receipt.native_delivery.needs_review, true);
  assert.equal(receipt.native_delivery.repair_kind, 'native-host-unavailable');
  assert.equal(receipt.native_delivery.unavailable_checks, 3);
  assert.equal(receipt.native_delivery.attempts, 0);
  assert.equal(receipt.executor_starts, 1);
  assert.equal(receipt.native_delivery.request.answer_text, JSON.stringify(w.answer));
  assert.deepEqual(read(w.result).result, w.answer);
  assert.equal(w.state.state, 'blocked');
  assert.equal(w.calls.filter(([path, body]) => path === '/handoffs/release' && body.park === true).length, 1);
  assert.equal(listed, 6, 'every ordinary pass preserves unrelated admission while the original stays protected');
  assert.deepEqual(final.started, []);
  assert.equal(existsSync(w.env.NATIVE_STARTED), false);
  assert.equal(w.calls.some(([path]) => path === '/handoffs/finish'), false);
  await pass();
  assert.equal(probes, 3, 'a kept repair condition is not another retry loop');
  assert.equal(listed, 7);
});

test('host restoration before the bounded condition expires delivers the retained answer without another AI', async t => {
  const w = world(t); w.prepare();
  w.options.locate = () => null;
  assert.equal((await w.deliver()).state, 'pending');
  w.options.locate = program => program;
  assert.equal((await w.deliver()).state, 'accepted');
  assert.equal(w.records.one(ID).native_delivery.unavailable_checks, 1);
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
  assert.equal(w.records.one(ID).executor_starts, 1);
  assert.deepEqual(read(w.env.NATIVE_EFFECT), { answer: w.answer, count: 1 });
});

test('interruption after the final unavailable check cannot restart the condition budget', async t => {
  const w = world(t); w.prepare();
  const delivery = w.records.one(ID).native_delivery;
  w.records.update(ID, { native_delivery: { ...delivery, unavailable_checks: 3, unavailable_reason: 'The installed host was unavailable.',
    unavailable_last_at: NOW, unavailable_next_at: null } });
  w.options.locate = () => { assert.fail('the exhausted condition must be kept for the same original repair'); };
  assert.equal((await w.deliver()).state, 'refused');
  assert.equal(w.records.one(ID).native_delivery.repair_kind, 'native-host-unavailable');
  assert.equal(w.records.one(ID).native_delivery.attempts, 0);
  assert.equal(w.records.one(ID).native_delivery.request.answer_text, JSON.stringify(w.answer));
});

for (const missing of ['configuration', 'retry policy']) {
  test(`a rolled-back native ${missing} cannot leave the retained result as a permanent global lock`, async t => {
    const w = world(t); w.prepare();
    if (missing === 'configuration') delete w.settings.tasks.execution_context.native_continuation;
    else w.settings.tasks.execution_context.native_continuation.retry_after_seconds = [];
    let listed = 0;
    const call = Object.assign(async (path, body) => {
      if (path === '/handoffs/open-page') { listed += 1; return { work: [], agents: [] }; }
      assert.notEqual(path, '/handoffs/take');
      return w.call(path, body);
    }, { tasks: true });
    await runPass({ settings: w.settings, call, computer: 'Fixture', now: () => new Date(NOW),
      alreadyPublished: true, locate: () => process.execPath, measure: () => ({ free_gb: 100, load_per_core: 0 }) });
    assert.equal(w.records.one(ID).native_delivery.pending, false);
    assert.equal(w.records.one(ID).native_delivery.repair_kind, 'native-host-unavailable');
    assert.equal(w.records.one(ID).native_delivery.request.answer_text, JSON.stringify(w.answer));
    assert.equal(w.records.one(ID).native_delivery.attempts, 0);
    assert.equal(existsSync(w.env.NATIVE_STARTED), false);
    assert.equal(w.state.state, 'blocked');
    assert.equal(listed, 1);
  });
}

test('a command missing after a successful probe uses the same finite unavailable condition', async t => {
  const w = world(t); w.prepare();
  let locateCalls = 0;
  w.options.locate = program => (++locateCalls % 2 ? program : null);
  assert.equal((await w.deliver()).state, 'pending');
  assert.equal((await w.deliver()).state, 'pending');
  assert.equal((await w.deliver()).state, 'refused');
  assert.equal(w.records.one(ID).native_delivery.repair_kind, 'native-host-unavailable');
  assert.equal(w.records.one(ID).native_delivery.attempts, 0);
  assert.equal(existsSync(w.env.NATIVE_STARTED), false);
});

test('a native review cannot be sent to a host rolled back before the review protocol', async t => {
  const w = world(t);
  w.records.update(ID, { workflow_context: null, native_parent_repair_context: { parent: w.job.workflow_context,
    review_id: 'owned-native-review', review_identity: `1f:${'a'.repeat(64)}` } });
  w.prepare();
  writeFileSync(w.host, HOST.replace("review_protocol:'native-parent-review-v1',", ''));
  for (let n = 0; n < 2; n += 1) assert.equal((await w.deliver()).state, 'pending');
  assert.equal((await w.deliver()).state, 'refused');
  assert.equal(w.records.one(ID).native_delivery.repair_kind, 'native-host-unavailable');
  assert.equal(w.records.one(ID).native_delivery.attempts, 0);
  assert.equal(w.records.one(ID).native_delivery.request.review_id, 'owned-native-review');
  assert.equal(existsSync(w.env.NATIVE_STARTED), false);
});

test('a changed original answer contract parks the retained result without locking unrelated admission', async t => {
  const w = world(t); w.prepare();
  w.state.asks.submit.properties.word.const = 'a different current requirement';
  let listed = 0;
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') { listed += 1; return { work: [], agents: [] }; }
    assert.notEqual(path, '/handoffs/take');
    return w.call(path, body);
  }, { tasks: true });
  await runPass({ settings: w.settings, call, computer: 'Fixture', now: () => new Date(NOW),
    alreadyPublished: true, locate: () => process.execPath, measure: () => ({ free_gb: 100, load_per_core: 0 }) });
  assert.equal(w.records.one(ID).native_delivery.pending, false);
  assert.equal(w.records.one(ID).native_delivery.needs_review, true);
  assert.equal(w.records.one(ID).native_delivery.repair_kind, 'native-answer-contract');
  assert.equal(w.records.one(ID).native_delivery.request.answer_text, JSON.stringify(w.answer));
  assert.deepEqual(read(w.result).result, w.answer);
  assert.equal(w.state.state, 'blocked');
  assert.equal(w.calls.some(([path]) => path === '/handoffs/answer' || path === '/handoffs/continue-native' || path === '/handoffs/finish'), false);
  assert.equal(existsSync(w.env.NATIVE_STARTED), false);
  assert.equal(listed, 1);
});

test('a separately guarded native-parent repair returns the unchanged original answer under its current claim', async t => {
  const w = world(t);
  w.records.update(ID, { native_parent_repair_context: { parent: w.job.workflow_context }, workflow_context: null });
  const refused = await finishWithAnswer(w.call, w.settings, { job: w.job, read: w.state, answer: w.answer,
    evidence: { ref: w.result, observation: 'The retained original answer was preserved while its native parent was repaired.' }, at: new Date(NOW) });
  assert.equal(refused, null);
  assert.equal(w.state.state, 'finished');
  assert.equal(w.records.one(ID).native_delivery.request.answer_text, JSON.stringify(w.answer));
  assert.equal(w.records.one(ID).native_delivery.request.take_key, w.state.take_request.key);
  assert.equal(w.records.one(ID).workflow_context, null, 'repair is not recast as an unanswered question');
});

test('mixed or changed native repair context cannot borrow ordinary question authority', t => {
  const w = world(t);
  w.records.update(ID, { native_parent_repair_context: { parent: w.job.workflow_context } });
  assert.throws(w.prepare, /exact persisted task claim/);
  w.records.update(ID, { workflow_context: null, native_parent_repair_context: { parent: { ...w.job.workflow_context, run: '/native/runs/another' } } });
  assert.throws(w.prepare, /exact persisted task claim/);
  assert.equal(w.records.one(ID).native_delivery, undefined);
  assert.equal(existsSync(w.env.NATIVE_STARTED), false);
});

test('the native repair carries the exact canonical review result identity and requires it in acknowledgment', async t => {
  const w = world(t);
  const context = { parent: w.job.workflow_context, review_id: 'owned-native-review', review_identity: `1f:${'a'.repeat(64)}` };
  w.records.update(ID, { native_parent_repair_context: context, workflow_context: null });
  w.prepare();
  assert.equal(w.records.one(ID).native_delivery.request.review_id, context.review_id);
  assert.equal(w.records.one(ID).native_delivery.request.review_identity, context.review_identity);
  w.env.NATIVE_WRONG_REVIEW = 'yes';
  assert.equal((await w.deliver()).state, 'pending');
  assert.equal(w.records.one(ID).native_delivery.ack, undefined);
  delete w.env.NATIVE_WRONG_REVIEW;
  assert.equal((await w.deliver()).state, 'accepted');
  assert.equal(w.records.one(ID).native_delivery.ack.review_identity, context.review_identity);
});

for (const partial of [{ review_id: 'owned-native-review' }, { review_identity: `1f:${'a'.repeat(64)}` },
  { review_id: 'owned-native-review', review_identity: 'arbitrary text' }]) {
  test(`an incomplete review grant ${Object.keys(partial).join(',')} cannot start native work`, t => {
    const w = world(t);
    w.records.update(ID, { native_parent_repair_context: { parent: w.job.workflow_context, ...partial }, workflow_context: null });
    assert.throws(w.prepare, /exact kept review result identity/);
    assert.equal(w.records.one(ID).native_delivery, undefined);
    assert.equal(existsSync(w.env.NATIVE_STARTED), false);
  });
}

test('a lost native reply reuses the same accepted effect and never reruns the AI', async t => {
  const w = world(t); w.prepare(); w.env.NATIVE_BEHAVIOR = 'lost-first';
  assert.equal((await w.deliver()).state, 'pending');
  const first = w.records.one(ID).native_delivery;
  assert.equal(first.attempts, 1);
  assert.equal(read(w.env.NATIVE_EFFECT).count, 1);
  assert.equal((await w.deliver()).state, 'accepted');
  assert.equal(w.records.one(ID).native_delivery.attempts, 2);
  assert.equal(read(w.env.NATIVE_EFFECT).count, 1);
  const acknowledged = JSON.stringify(w.records.one(ID).native_delivery.ack);
  assert.equal((await w.deliver()).state, 'accepted');
  assert.equal(w.records.one(ID).native_delivery.attempts, 2);
  assert.equal(JSON.stringify(w.records.one(ID).native_delivery.ack), acknowledged);
  assert.equal(w.records.one(ID).executor_starts, 1);
});

test('a wrong-claim reply is never an acknowledgment and finite retries preserve the same result for review', async t => {
  const w = world(t); w.prepare(); w.env.NATIVE_WRONG_CLAIM = 'yes';
  for (let i = 0; i < 3; i += 1) assert.equal((await w.deliver()).state, 'pending');
  assert.equal((await w.deliver()).state, 'refused');
  const receipt = w.records.one(ID);
  assert.equal(receipt.native_delivery.needs_review, true);
  assert.equal(receipt.native_delivery.attempts, 3);
  assert.equal(receipt.native_delivery.request.answer_text, JSON.stringify(w.answer));
  assert.equal((await w.deliver()).state, 'refused');
  assert.equal(w.records.one(ID).native_delivery.attempts, 3);
  assert.equal(w.state.state, 'taken');
});

test('an exact native refusal never marks the task Done or sends the same result forever', async t => {
  const w = world(t); w.env.NATIVE_BEHAVIOR = 'refused';
  const refusal = await finishWithAnswer(w.call, w.settings, { job: w.job, read: w.state, answer: w.answer,
    evidence: { ref: w.result, observation: 'The existing result remains available.' }, at: new Date(NOW) });
  assert.equal(typeof refusal, 'string');
  assert.equal(w.job.finish_pending, false);
  assert.equal(w.calls.some(([path]) => path === '/handoffs/finish'), false);
  assert.equal(w.records.one(ID).native_delivery.needs_review, true);
  assert.equal((await w.deliver()).state, 'refused');
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
});

test('a consumed answer with downstream failure preserves its exact review evidence without another native attempt', async t => {
  const w = world(t); w.env.NATIVE_BEHAVIOR = 'downstream-failed';
  const refusal = await finishWithAnswer(w.call, w.settings, { job: w.job, read: w.state, answer: w.answer,
    evidence: { ref: w.result, observation: 'The original question was answered; the next effect needs repair.' }, at: new Date(NOW) });
  assert.equal(typeof refusal, 'string');
  const receipt = w.records.one(ID);
  assert.equal(receipt.native_delivery.needs_review, true);
  assert.equal(receipt.native_delivery.pending_reply.state, 'pending');
  assert.equal(receipt.native_delivery.pending_reply.consumed, true);
  assert.equal(receipt.native_delivery.pending_reply.requires_review, true);
  assert.equal(receipt.native_delivery.pending_reply.consumption_marker.answer_identity, receipt.native_delivery.request.answer_identity);
  assert.equal(receipt.native_delivery.pending_reply.failed[0].step, 'ship');
  assert.equal(receipt.native_delivery.request.answer_text, JSON.stringify(w.answer));
  assert.equal(w.calls.some(([path]) => path === '/handoffs/finish'), false);
  assert.equal((await w.deliver()).state, 'refused');
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
  assert.equal(w.records.one(ID).executor_starts, 1);
});

test('the coordinator can disappear while the same native child keeps its reply for the next recovery pass', async t => {
  const w = world(t); w.prepare();
  const modulePath = fileURLToPath(new URL('../harness/native-workflow-delivery.mjs', import.meta.url));
  const takerPath = fileURLToPath(new URL('../harness/take-open-work.mjs', import.meta.url));
  const settingsFile = join(w.folder, 'settings.json'); write(settingsFile, w.settings);
  const coordinatorFile = join(w.folder, 'coordinator.mjs');
  writeFileSync(coordinatorFile, `import {readFileSync} from 'node:fs';
    import {startedRecords,spawnAfterReceipt,nativeStartAllowance} from ${JSON.stringify(takerPath)};
    import {continueNativeDelivery} from ${JSON.stringify(modulePath)};
    const settings=JSON.parse(readFileSync(${JSON.stringify(settingsFile)},'utf8'));
    const records=startedRecords(settings.state_folder);
    await continueNativeDelivery(settings,records,records.one(${JSON.stringify(ID)}),{now:()=>new Date(${JSON.stringify(NOW)}),locate:p=>p,env:process.env,spawnRun:spawnAfterReceipt,
      canStart:()=>nativeStartAllowance(settings,records,{started:0},()=>({load_per_core:0,free_memory_bytes:20*2**30}))});`);
  const child = spawn(process.execPath, [coordinatorFile], { env: { ...w.env, NATIVE_WAIT: '500' }, stdio: 'ignore' });
  const exited = once(child, 'exit');
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await waitFor(() => existsSync(w.env.NATIVE_STARTED), 'the native child did not reach its kept process boundary');
  const originalPid = w.records.one(ID).native_delivery.pid;
  assert.ok(Number.isInteger(originalPid));
  child.kill('SIGKILL');
  assert.equal((await exited)[1], 'SIGKILL');
  await waitFor(() => {
    try { return read(w.records.one(ID).native_delivery.reply_file).state === 'accepted'; } catch { return false; }
  }, 'the surviving native child did not keep its acknowledgment');
  await waitFor(() => nativeProcessState(w.records.one(ID), w.settings).state === 'absent', 'the original native session has not actually exited');
  assert.equal(w.records.one(ID).native_delivery.ack, undefined, 'the dead coordinator cannot have settled its receipt');
  const reply = await w.deliver();
  assert.equal(reply.state, 'accepted');
  assert.equal(w.records.one(ID).native_delivery.pid, originalPid);
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
  assert.equal(w.records.one(ID).executor_starts, 1);
  assert.equal(read(w.env.NATIVE_EFFECT).count, 1);
});

test('a live native return is never launched twice, even after the AI itself has ended', async t => {
  const w = world(t); w.prepare(); w.env.NATIVE_WAIT = '350';
  const first = w.deliver();
  await waitFor(() => existsSync(w.env.NATIVE_STARTED), 'the original native return did not start');
  assert.equal((await w.deliver()).state, 'pending');
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
  assert.equal((await first).state, 'accepted');
  assert.ok(w.records.one(ID).native_delivery.ended_at);
});

test('a native child keeps its exact birth and session before the launch pipe permits its first effect', async t => {
  const w = world(t); w.prepare();
  const originalSpawn = w.options.spawnRun;
  w.options.spawnRun = (program, args, options, keep) => originalSpawn(program, args, options, native => {
    assert.equal(existsSync(w.env.NATIVE_EFFECT), false);
    keep(native);
    const delivery = w.records.one(ID).native_delivery;
    assert.equal(delivery.process.pid, native.pid);
    assert.equal(delivery.process.sid, native.pid);
    assert.equal(delivery.process.group, native.pid);
    assert.equal(delivery.process.protocol, 'native-process-session-v1');
    assert.ok(delivery.process.birth.length === 2 && delivery.process.identity.startsWith('1f:'));
    assert.equal(existsSync(w.env.NATIVE_EFFECT), false);
  });
  assert.equal((await w.deliver()).state, 'accepted');
  assert.equal(w.records.one(ID).native_delivery.process_absence.process_identity,
    w.records.one(ID).native_delivery.process.identity);
});

test('a live native descendant retains the original even after the exact host leader has exited', async t => {
  const w = world(t); w.prepare(); w.env.NATIVE_DESCENDANT = join(w.folder, 'descendant.pid');
  let descendant;
  t.after(() => { if (descendant) try { process.kill(descendant, 'SIGKILL'); } catch {} });
  const first = await w.deliver();
  descendant = Number(readFileSync(w.env.NATIVE_DESCENDANT, 'utf8'));
  assert.ok(descendant > 0);
  assert.equal(first.state, 'pending');
  assert.ok(w.records.one(ID).native_delivery.ended_at, 'the host leader actually ended');
  assert.equal(nativeProcessState(w.records.one(ID), w.settings).state, 'running');
  assert.equal((await w.deliver()).state, 'pending');
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
  assert.equal(w.records.one(ID).native_delivery.ack, undefined);
  process.kill(descendant, 'SIGTERM');
  await waitFor(() => nativeProcessState(w.records.one(ID), w.settings).state === 'absent', 'the original descendant did not end');
  assert.equal((await w.deliver()).state, 'accepted');
  assert.equal(read(w.env.NATIVE_EFFECT).count, 1);
});

test('a legacy bare PID becomes same-original review rather than a false live slot or permission to replay', async t => {
  const w = world(t); w.prepare();
  w.records.update(ID, { native_delivery: { ...w.records.one(ID).native_delivery, pid: process.pid } });
  assert.equal(nativeProcessState(w.records.one(ID), w.settings).state, 'unknown');
  const reply = await w.deliver();
  assert.equal(reply.state, 'refused');
  assert.equal(w.records.one(ID).native_delivery.repair_kind, 'native-process-identity');
  assert.equal(w.records.one(ID).native_delivery.needs_review, true);
  assert.equal(w.records.one(ID).native_delivery.attempts, 0);
  assert.equal(w.records.one(ID).native_delivery.request.answer_text, JSON.stringify(w.answer));
  assert.equal(existsSync(w.env.NATIVE_EFFECT), false);
  assert.equal(nativeProcessAlive(w.records.one(ID), w.settings), false);
});

for (const failure of ['NATIVE_INSPECTION_UNKNOWN', 'NATIVE_INSPECTION_REUSED']) {
  test(`bounded ${failure} inspection retains the exact answer and never launches another effect`, async t => {
    const w = world(t); w.prepare();
    assert.equal((await w.deliver()).state, 'accepted');
    w.records.update(ID, { native_delivery: { ...w.records.one(ID).native_delivery, ack: null, pending: true, process_absence: null } });
    w.env[failure] = '1';
    if (process.platform === 'darwin') {
      // The production inspector cannot be told to invent PID reuse. Substitute only its command for this refusal
      // contract test; the separate actual-session tests above still use the real public macOS implementation.
      w.settings.tasks.execution_context.native_continuation.process_inspection = {
        program: process.execPath, script: fileURLToPath(new URL('./fixtures/native-process-inspector-linux.mjs', import.meta.url)),
        timeout_ms: 3000, most_bytes: 1048576 };
    }
    assert.equal((await w.deliver()).state, 'pending');
    assert.equal((await w.deliver()).state, 'pending');
    assert.equal((await w.deliver()).state, 'refused');
    const kept = w.records.one(ID).native_delivery;
    assert.equal(kept.process_checks, 3);
    assert.equal(kept.needs_review, true);
    assert.equal(kept.repair_kind, 'native-process-identity');
    assert.equal(kept.attempts, 1);
    assert.equal(kept.request.answer_text, JSON.stringify(w.answer));
    assert.equal(read(w.env.NATIVE_EFFECT).count, 1);
  });
}

for (const resource of ['load', 'memory', 'capacity']) {
  test(`native recovery respects current ${resource} before its first process or effect`, async t => {
    const w = world(t); w.prepare();
    if (resource === 'load') w.resources.load_per_core = 5;
    if (resource === 'memory') w.resources.free_memory_bytes = 1;
    if (resource === 'capacity') {
      w.settings.max_concurrent = 1;
      w.records.claim({ handoff_id: 'other-live-original', request_key: 'its-own-claim', pid: process.pid,
        started_at: NOW, ended_at: null, mode: 'turn' });
    }
    const reply = await w.deliver();
    assert.equal(reply.state, 'pending'); assert.equal(reply.waiting_for_resources, true);
    assert.equal(w.records.one(ID).native_delivery.attempts, 0);
    assert.equal(w.records.one(ID).native_delivery.unavailable_checks, undefined);
    assert.equal(existsSync(w.env.NATIVE_STARTED), false);
    assert.equal(existsSync(w.env.NATIVE_EFFECT), false);
    assert.equal(w.records.one(ID).executor_starts, 1, 'no extra AI attempt is charged');
  });
}

test('one recovery start uses the same pass allowance before unrelated model admission', async t => {
  const w = world(t); w.env.NATIVE_WAIT = '1000';
  const unrelated = { handoff_id: 'unrelated-open-original', state: 'open', status: 'open', to_agent: null,
    input: {}, handed_at: NOW, hold_until: null };
  const settings = { ...w.settings, use_ai: 'claude', work_mcp: undefined, triage: undefined };
  delete settings.max_concurrent;
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') return { work: [unrelated], agents: [], next_after: null };
    assert.notEqual(path, '/handoffs/take', 'the recovery start already used this pass allowance');
    return w.call(path, body);
  }, { tasks: true });
  const pass = await runPass({ settings, call, computer: 'Fixture', now: () => new Date(NOW),
    alreadyPublished: true, locate: () => process.execPath, measure: () => w.resources });
  assert.deepEqual(pass.started, []);
  assert.equal(pass.runs.length, 1);
  assert.equal(pass.left['this pass already started a native continuation'], 1);
  await Promise.all(pass.runs);
});

test('one recovery pass cannot start several retained native originals before the resource planner runs', async t => {
  const w = world(t), secondId = `${ID}-second`;
  const secondJob = { ...w.job, handoff_id: secondId, request_key: 'second-original-take',
    result_file: resultFileOf(w.settings, secondId), log: join(w.folder, 'second.log'),
    workflow_context: { ...w.job.workflow_context, run: `${w.job.workflow_context.run}-second` } };
  w.records.claim(secondJob);
  write(secondJob.result_file, { result: w.answer, evidence: 'The second original has its own already-produced answer.' });
  const second = { ...structuredClone(w.state), handoff_id: secondId,
    take_request: { ...w.state.take_request, key: `${secondJob.request_key}:take:${secondId}` },
    told_as: { ...w.state.told_as, event_id: `${EVENT}-second`,
      payload: { ...w.state.told_as.payload, run: secondJob.workflow_context.run } } };
  const states = new Map([[ID, w.state], [secondId, second]]);
  const effects = id => join(w.folder, `${encodeURIComponent(id)}.effect`);
  const call = Object.assign(async (path, body) => {
    const state = states.get(body.handoff_id);
    assert.ok(state);
    if (path === '/handoffs/answer') state.answer = body.answer;
    if (path === '/handoffs/continue-native') return continueNativeDelivery(w.settings, w.records, w.records.one(body.handoff_id), {
      ...w.options, env: { ...w.env, NATIVE_EFFECT: effects(body.handoff_id), NATIVE_WAIT: '250' },
      defer: body.defer_until_exit === true,
      canStart: () => nativeStartAllowance(w.settings, w.records, body.native_start_budget ?? { started: 0 }, () => w.resources) });
    if (path === '/handoffs/plan') state.acceptance = body.acceptance;
    if (path === '/handoffs/finish') state.state = 'finished';
    assert.notEqual(path, '/handoffs/release');
    return { handoff: { ...state } };
  }, { tasks: true });
  const run = () => recoverOwnedRuns({ settings: w.settings, call, now: () => new Date(NOW), deferNativeDelivery: true });
  const first = await run();
  assert.equal(first.length, 1);
  const firstId = [...states.keys()].find(id => w.records.one(id).native_delivery.attempts === 1);
  const waitingId = [...states.keys()].find(id => id !== firstId);
  assert.ok(firstId);
  assert.equal(w.records.one(waitingId).native_delivery.attempts, 0);
  assert.equal(existsSync(effects(waitingId)), false);
  assert.equal(states.get(waitingId).state, 'taken');
  await Promise.all(first);
  const next = await run();
  assert.equal(states.get(firstId).state, 'finished');
  assert.equal(next.length, 1);
  await Promise.all(next);
  assert.equal((await run()).length, 0);
  assert.equal(second.state, 'finished');
  for (const id of states.keys()) {
    assert.equal(w.records.one(id).native_delivery.attempts, 1);
    assert.equal(w.records.one(id).executor_starts, 1);
    assert.equal(read(effects(id)).count, 1);
  }
});

test('the existing afterRuns callback finishes the same original after its native acknowledgment without a manual recovery call', async t => {
  const w = world(t); w.env.NATIVE_WAIT = '300';
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') return { work: [], agents: [], next_after: null };
    assert.notEqual(path, '/handoffs/take');
    return w.call(path, body);
  }, { tasks: true });
  let callbacks = 0, callbackError = null;
  const args = { settings: { ...w.settings, triage: undefined }, call, computer: 'Fixture', now: () => new Date(NOW) };
  const afterRuns = async () => {
    callbacks += 1;
    try { await takeOpenWorkPass({ ...args, afterRuns }); } catch (error) { callbackError = error; }
  };
  await takeOpenWorkPass({ ...args, afterRuns });
  await waitFor(() => w.state.state === 'finished' || callbackError, 'the ordinary child-close callback did not settle the original');
  assert.equal(callbackError, null);
  assert.equal(callbacks, 1);
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
  assert.equal(read(w.env.NATIVE_EFFECT).count, 1);
  assert.equal(w.records.one(ID).executor_starts, 1);
});

test('a recovered native child is tracked before a failing backlog read and its close still finalizes the same original', async t => {
  const w = world(t); w.env.NATIVE_WAIT = '600';
  const tracked = [];
  let attachment, callbacks = 0, expectedBacklogFailures = 0;
  const adoption = {
    account: call => call,
    attach: value => { attachment = value; },
    track: runs => { tracked.push(...runs); },
    afterRecovery: () => true,
    admit: () => true,
  };
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') {
      assert.equal(tracked.length, 1, 'the real recovered child must be protected before this account await');
      throw new Error('The backlog is unavailable after exact original recovery.');
    }
    assert.notEqual(path, '/handoffs/take', 'neither failed listing nor completion grants another model attempt');
    return w.call(path, body);
  }, { tasks: true });
  const args = { settings: { ...w.settings, triage: undefined, page_retry: { backoff_seconds: [] } }, call, adoption, computer: 'Fixture', now: () => new Date(NOW) };
  const afterRuns = async () => {
    callbacks += 1;
    try { await takeOpenWorkPass({ ...args, afterRuns }); }
    catch (error) {
      assert.match(error.message, /backlog is unavailable/);
      expectedBacklogFailures += 1;
    }
  };
  await assert.rejects(takeOpenWorkPass({ ...args, afterRuns }), /backlog is unavailable/);
  await waitFor(() => existsSync(w.env.NATIVE_STARTED), 'the recovered native child did not actually start');
  assert.equal(attachment.busy(), true, 'source adoption must not pass the actual running native session');
  assert.equal(w.state.state, 'taken');
  await waitFor(() => w.state.state === 'finished' && expectedBacklogFailures === 1, 'the kept completion callback was lost with the failed inventory read');
  assert.equal(callbacks, 1);
  assert.equal(tracked.length, 1);
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
  assert.equal(w.records.one(ID).executor_starts, 1);
  assert.equal(read(w.env.NATIVE_EFFECT).count, 1);
  assert.equal(attachment.busy(), false);
});

test('an already-kept effect review follows its actual running native return without revalidating the old failed snapshot', async t => {
  const w = world(t); w.env.NATIVE_WAIT = '300';
  w.records.update(ID, { workflow_context: null, native_parent_repair_context: {
    parent: w.job.workflow_context, original_answer_text: JSON.stringify(w.answer),
    review_id: 'kept-original-effect-review', review_identity: `1f:${'c'.repeat(64)}`,
  } });
  w.prepare();
  const call = Object.assign(async (path, body) => {
    assert.notEqual(path, '/handoffs/keep-native-review', 'the original failed snapshot is no longer the admitted running parent');
    assert.notEqual(path, '/handoffs/release', 'a kept running native return remains owned');
    return w.call(path, body);
  }, { tasks: true });
  const args = { call, settings: w.settings, records: w.records, now: () => new Date(NOW) };
  const first = await settleNativeParentRepair({ ...args, record: w.records.one(ID), deferNativeDelivery: true,
    nativeStartBudget: { started: 0 } });
  assert.equal(first.completion_pending, true);
  assert.ok(first.completion instanceof Promise);
  await first.completion;
  const settled = await settleNativeParentRepair({ ...args, record: w.records.one(ID) });
  assert.equal(settled.finished, true);
  assert.equal(w.state.state, 'finished');
  assert.equal(w.records.one(ID).executor_starts, 1);
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
  assert.equal(read(w.env.NATIVE_EFFECT).count, 1);
});

test('a live native walk remains owned after its start deadline without being killed, reclassified or restarted', async t => {
  const w = world(t); w.prepare(); w.env.NATIVE_WAIT = '1000';
  const first = await w.deliver({ defer: true });
  await waitFor(() => existsSync(w.env.NATIVE_STARTED), 'the original native walk did not start');
  w.records.update(ID, { native_delivery: { ...w.records.one(ID).native_delivery, deadline_ms: Date.parse(NOW) - 60_001 } });
  assert.equal((await w.deliver()).state, 'pending');
  assert.equal(w.records.one(ID).native_delivery.needs_review, undefined);
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
  assert.equal((await first.completion).state, 'accepted');
});

test('a still-live native process reserves its resource slot even when its delivery needs review', async t => {
  const w = world(t); w.prepare(); w.env.NATIVE_WAIT = '1000';
  const first = await w.deliver({ defer: true });
  await waitFor(() => existsSync(w.env.NATIVE_STARTED), 'the original native walk did not start');
  const delivery = w.records.one(ID).native_delivery;
  w.settings.max_concurrent = 1;
  w.records.update(ID, { native_delivery: { ...delivery, pending: false, needs_review: true,
    refusal: {state:'refused',why:'The actual native work is still running.'} } });
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') return { work: [], agents: [], next_after: null };
    assert.notEqual(path, '/handoffs/take');
    assert.equal(['/handoffs/answer','/handoffs/finish','/handoffs/release','/handoffs/continue-native'].includes(path), false);
    return w.call(path, body);
  }, { tasks: true });
  const pass = await runPass({ settings: w.settings, call, computer: 'Fixture', now: () => new Date(NOW) });
  assert.deepEqual(pass.started, []);
  assert.equal(nativeProcessAlive(w.records.one(ID), w.settings), true);
  assert.equal(w.records.one(ID).native_delivery.pending, false);
  assert.equal(w.records.one(ID).native_delivery.needs_review, true);
  assert.equal(w.records.one(ID).native_delivery.pid, delivery.pid);
  await first.completion;
});

test('accepted native delivery survives a lost canonical finish reply without delivering or performing again', async t => {
  const w = world(t);
  let finishes = 0;
  const call = Object.assign(async (path, body) => {
    const value = await w.call(path, body);
    if (path === '/handoffs/finish') { finishes += 1; throw new Error('reply lost after actual finish'); }
    return value;
  }, { tasks: true });
  await recoverOwnedRuns({ settings: w.settings, call, now: () => new Date(NOW) });
  assert.equal(w.state.state, 'finished');
  assert.equal(w.records.one(ID).answer_pending, true);
  assert.equal(w.records.one(ID).native_delivery.ack.state, 'accepted');
  await recoverOwnedRuns({ settings: w.settings, call, now: () => new Date(NOW) });
  assert.equal(finishes, 1);
  assert.equal(w.records.one(ID).released_at, NOW);
  assert.equal(w.records.one(ID).native_delivery.attempts, 1);
  assert.equal(read(w.env.NATIVE_EFFECT).count, 1);
  assert.equal(w.calls.some(([path]) => path === '/handoffs/release'), false);
});

for (const code of [1, 143, null]) {
  test(`a pre-bound complete result survives a later non-success exit ${code}`, async t => {
    const w = world(t); w.records.update(ID, { code, lost: false, final_read_pending: false, answer_pending: false });
    await recoverOwnedRuns({ settings: w.settings, call: w.call, now: () => new Date(NOW) });
    assert.equal(w.state.state, 'finished');
    assert.equal(w.records.one(ID).native_delivery.ack.state, 'accepted');
    assert.equal(w.records.one(ID).executor_starts, 1);
    assert.equal(w.calls.some(([path]) => path === '/handoffs/release'), false);
  });
}

test('pending native delivery is recovered before backlog reads without freezing unrelated records', async t => {
  const w = world(t); w.prepare(); w.options.locate = () => null;
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') {
      assert.equal(w.records.one(ID).native_delivery.unavailable_checks, 1);
      return { work: [], agents: [], next_after: null };
    }
    assert.notEqual(path, '/handoffs/take');
    return w.call(path, body);
  }, { tasks: true });
  const pass = await runPass({ settings: w.settings, call, computer: 'Fixture', now: () => new Date(NOW) });
  assert.deepEqual(pass.started, []);
  assert.equal(w.records.one(ID).native_delivery.pending, true);
  assert.equal(w.records.one(ID).native_delivery.attempts, 0);
});

test('the existing recovery pass returns its native completion promise while the same long original remains owned', async t => {
  const w = world(t); w.env.NATIVE_WAIT = '1400'; w.env.NATIVE_FINISHED = join(w.folder,'native-finished');
  let listed = 0;
  const call = Object.assign(async (path,body) => {
    if (path === '/handoffs/open-page') { listed += 1; return {work:[],agents:[],next_after:null}; }
    assert.notEqual(path,'/handoffs/take');
    return w.call(path,body);
  },{tasks:true});
  const pass=await runPass({settings:w.settings,call,computer:'Fixture',now:()=>new Date(NOW),alreadyPublished:true});
  assert.equal(listed,1); assert.equal(pass.runs.length,1);
  assert.equal(nativeProcessAlive(w.records.one(ID), w.settings),true);
  assert.equal(existsSync(w.env.NATIVE_FINISHED),false);
  assert.equal(w.state.state,'taken'); assert.equal(w.records.one(ID).answer_pending,true);
  const [reply]=await Promise.all(pass.runs); assert.equal(reply.state,'accepted');
  await recoverOwnedRuns({settings:w.settings,call,now:()=>new Date(NOW)});
  assert.equal(w.state.state,'finished'); assert.equal(w.records.one(ID).native_delivery.attempts,1);
  assert.equal(read(w.env.NATIVE_EFFECT).count,1);
});

for (const cap of [1,2,undefined]) {
  test(`a live native original counts once against the existing capacity ${cap ?? 'unset'} without freezing unrelated work`, t => {
    const w=world(t);w.prepare();const delivery=w.records.one(ID).native_delivery;
    w.records.update(ID,{native_delivery:{...delivery,pid:process.pid}});
    const settings={...w.settings,use_ai:'claude',work_mcp:undefined,triage:undefined,
      headroom:{most_load_per_core:4.5,least_free_memory_bytes:4*2**30}};
    if(cap===undefined)delete settings.max_concurrent;else settings.max_concurrent=cap;
    const unrelated={handoff_id:'unrelated-original',state:'open',status:'open',to_agent:null,input:{},
      handed_at:NOW,hold_until:null};
    const sameParent={...unrelated,handoff_id:'next-question',told_as:{source:'wf-step-answered',payload:{run:w.job.workflow_context.run}}};
    const planned=plan({settings,open:[unrelated,sameParent],agents:[],started:w.records.all(),
      liveNative:new Set([ID]),headroom:{load_per_core:0,free_memory_bytes:8*2**30},
      chats:new Map(),agent_id:ME,computer:'Fixture',now:NOW});
    assert.deepEqual(planned.start.map(job=>job.handoff_id),cap===1?[]:['unrelated-original']);
    assert.equal(planned.left['its native parent still owns an unresolved result'],1);
    const loaded=plan({settings,open:[unrelated],agents:[],started:w.records.all(),liveNative:new Set([ID]),
      headroom:{load_per_core:5,free_memory_bytes:8*2**30},chats:new Map(),agent_id:ME,computer:'Fixture',now:NOW});
    assert.deepEqual(loaded.start,[],'actual measured headroom still limits every unrelated start');
  });
}

test('a pending native result without a live process protects the same parent but consumes no unrelated resource slot', t => {
  const w=world(t);w.prepare();
  const other={handoff_id:'other-original',state:'open',status:'open',to_agent:null,input:{},handed_at:NOW,hold_until:null};
  const same={...other,handoff_id:'same-parent',told_as:{source:'wf-step-answered',payload:{run:w.job.workflow_context.run}}};
  const planned=plan({settings:{...w.settings,max_concurrent:1,use_ai:'claude',work_mcp:undefined,triage:undefined},
    open:[other,same],agents:[],started:w.records.all(),liveNative:new Set(),
    headroom:{load_per_core:0,free_memory_bytes:20*2**30},chats:new Map(),agent_id:ME,computer:'Fixture',now:NOW});
  assert.deepEqual(planned.start.map(job=>job.handoff_id),['other-original']);
  assert.equal(planned.left['its native parent still owns an unresolved result'],1);
});

test('a later same-worker claim closes only this stale delivery and never finishes or releases the new claim', async t => {
  const w = world(t); w.prepare(); w.state.taken_at = '2026-12-04T11:01:00.000Z';
  await recoverOwnedRuns({ settings: w.settings, call: w.call, now: () => new Date(NOW) });
  assert.equal(w.records.one(ID).native_delivery.pending, false);
  assert.equal(w.records.one(ID).native_delivery.closed_for_changed_claim, NOW);
  assert.equal(w.calls.some(([path]) => ['/handoffs/answer', '/handoffs/continue-native', '/handoffs/finish', '/handoffs/release'].includes(path)), false);
  assert.equal(existsSync(w.env.NATIVE_EFFECT), false);
});

for (const stop of [true, { requested: true }, { no_automatic_resume: true }]) {
  test(`an explicit original stop ${JSON.stringify(stop)} closes native replay without claiming or answering`, async t => {
    const w = world(t); w.prepare(); w.state.user_stop = stop;
    await recoverOwnedRuns({ settings: w.settings, call: w.call, now: () => new Date(NOW) });
    assert.equal(w.records.one(ID).native_delivery.pending, false);
    assert.equal(w.records.one(ID).native_delivery.closed_for_stop, NOW);
    assert.equal(w.calls.some(([path]) => ['/handoffs/answer', '/handoffs/continue-native', '/handoffs/finish', '/handoffs/release'].includes(path)), false);
    assert.equal(existsSync(w.env.NATIVE_EFFECT), false);
  });
}
