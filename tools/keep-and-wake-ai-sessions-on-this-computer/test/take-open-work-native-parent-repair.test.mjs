// Real canonical PostgreSQL writes exercise the selector, new exact claim and retained-result return boundary.
// Native host execution/consumed-effect tests remain owned by task_delivery.rs; this fixture never claims live proof.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture as parentFixture } from './native-parent-repair-fixture.mjs';
import { canonicalNativeFixture, ME, OLD, NOW } from './native-parent-canonical-fixture.mjs';
import { nativeParentReview, recoverOwnedRuns, startedRecords } from '../harness/take-open-work.mjs';

async function fixture(t) {
  const native = parentFixture(t), f = await canonicalNativeFixture(t, native), id = native.task.id;
  const task = { ...native.task, status: 'Waiting', assignees: [ME], taken_by: ME, taken_at: OLD,
    description: 'Recover this original workflow and retain its accepted answer.', outcome: 'The actual original native parent advances safely.',
    priority: 'urgent', sent_by: 'person:original-giver', sent_at: OLD,
    take_request: { key: `old-take:take:${id}`, taken_at: OLD, signature: 'prior-original-take' },
    continuation: { owner: ME, action: f.settings.tasks.review_action, after: OLD, reason: 'The exact accepted answer reached a failed native effect.' } };
  await f.put(id, 'calendar-task', task);
  const record = { handoff_id: id, mode: 'claim', agent_id: ME, ai_id: 'codex', rests_as: 'codex', request_key: 'old-take',
    taken_at: OLD, started_at: OLD, ended_at: OLD, released_at: OLD, pid: 2_000_000_000,
    attempt: 3, executor_starts: 3, code: 0, parked: true, progress_reviewed: true, native_delivery: native.delivery,
    job_contract: Object.fromEntries(f.settings.tasks.revision_fields.map(field => [field, field === 'priority' ? 4 : task[field] ?? null])) };
  const records = startedRecords(f.folder); records.claim(record);
  const originalResult = join(f.folder, 'results', `${encodeURIComponent(id)}.json`);
  mkdirSync(join(f.folder, 'results')); writeFileSync(originalResult, native.request.answer_text);
  const keepReviewResult = async () => {
    const current = records.one(id), task = await f.task(), session = 'actual-new-review-session';
    const own = join(native.root, `${current.request_key}-workflow_review`); mkdirSync(own);
    writeFileSync(join(own, 'started_by.json'), JSON.stringify(session));
    writeFileSync(join(own, 'definition.json'), JSON.stringify({ id: 'workflow:review' }));
    writeFileSync(join(own, 'last.json'), JSON.stringify({ run: own, status: 'completed' }));
    writeFileSync(`${records.file(id)}.${current.request_key}.actor`, JSON.stringify({ protocol: 'task-worker-session-v1',
      task: id, request_key: current.request_key, taken_at: current.taken_at, pid: current.pid,
      session_id: session, ai_id: 'ai:actual-existing-mapper-result' }));
    const evidence = [{ ref: 'fixture:actual-consumer-read', observation: 'The previous failed effect was not applied and can now be attempted by its original owner.' }];
    const result = { decision: 'continue-original-parent', claim: { taken_by: ME, taken_at: task.taken_at,
      take_key: task.take_request.key, take_signature: task.take_request.signature }, own_workflow: { run: own, actor: session },
      checked_at: f.now().toISOString(), evidence, effects: [{ step: 'publish', disposition: 'not-run', evidence }] };
    writeFileSync(current.native_repair_result_file, JSON.stringify(result));
    return { current, task, result };
  };
  return { ...f, native, id, record, original: task, records, originalResult, keepReviewResult };
}

test('the existing pass claims one qualified repair, keeps its actual session result, and returns the unchanged original answer', async t => {
  const f = await fixture(t), originalBytes = readFileSync(f.originalResult), parentAnswers = readFileSync(join(f.native.run, 'answers.json'));
  let returns = 0;
  f.nativeReturn(async (_settings, records, receipt) => {
    returns += 1;
    const task = await f.task(), review = task.continuation_reviews[0];
    assert.equal(receipt.native_delivery.request.review_id, review.id);
    assert.equal(receipt.native_delivery.request.review_identity, review.result_identity);
    assert.equal(receipt.native_delivery.request.answer_text, f.native.request.answer_text);
    assert.equal(JSON.parse(review.actor_receipt.text).session_id, review.result.own_workflow.actor);
    records.update(f.id, { native_delivery: { ...receipt.native_delivery, pending: false, ended_at: NOW, ack: { state: 'accepted' } } });
    return { state: 'accepted' };
  });
  const pass = await f.pass(f.keepReviewResult);
  assert.equal(pass.started.length, 1, JSON.stringify(f.logs));
  assert.equal((await Promise.all(pass.runs))[0].finished, true);
  const current = await f.task(), receipt = f.records.one(f.id);
  assert.equal(current.status, 'Done'); assert.equal(returns, 1);
  assert.equal(receipt.executor_starts, 4);
  assert.deepEqual(current.answer, f.original.answer);
  assert.deepEqual(current.assignees, f.original.assignees);
  assert.equal(current.sent_by, f.original.sent_by);
  assert.deepEqual(readFileSync(f.originalResult), originalBytes);
  assert.deepEqual(readFileSync(join(f.native.run, 'answers.json')), parentAnswers);
  assert.equal(f.records.history(f.id)[0].executor_starts, 3);
  assert.equal(f.launches.length, 1);
  assert.ok((await f.db.query("select kind from task_changes where kind='review-result'")).rows.length === 1);
});

test('a repair result kept before a nonzero worker exit still reaches the same native owner without another executor', async t => {
  const f = await fixture(t), pass = await f.pass(f.keepReviewResult, 1);
  assert.equal(pass.started.length, 1, JSON.stringify(f.logs));
  assert.equal((await Promise.all(pass.runs))[0].finished, true);
  assert.equal((await f.task()).status, 'Done'); assert.equal(f.records.one(f.id).code, 1);
  const again = await f.pass(() => assert.fail('the accepted original must not run twice'));
  assert.equal(again.started.length, 0);
});

test('a quota-refused native repair preserves the accepted answer and receives one same-provider review after its actual reset', async t => {
  const f = await fixture(t), originalBytes = readFileSync(f.originalResult);
  const said = JSON.stringify({ type: 'result', is_error: true, result: "You've hit your usage limit; resets 1pm (UTC)" }) + '\n';
  const first = await f.pass(async () => {}, 1, options => spawn(process.execPath,
    ['-e', 'process.stderr.write(' + JSON.stringify(said) + ');process.exit(1);'], options));
  await Promise.all(first.runs);
  const failed = f.records.one(f.id);
  assert.equal(first.started.length, 1, JSON.stringify(f.logs));
  assert.equal(failed.executor_starts, 4); assert.equal(failed.execution_ceiling, 5);
  assert.equal(failed.provider_failure.reset_at, '2026-12-04T13:00:00.000Z');
  assert.equal((await f.task()).status, 'Waiting');
  assert.equal((await f.pass(() => assert.fail('the original quota reset has not happened'))).started.length, 0);
  f.advance(3_600_001);
  const restoration = nativeParentReview({ id: f.id, ...await f.task() }, f.records.one(f.id), f.settings, f.now().toISOString());
  assert.ok(restoration.review, JSON.stringify({restoration,receipt:f.records.one(f.id)}));
  const second = await f.pass(f.keepReviewResult);
  assert.equal(second.started.length, 1, JSON.stringify(f.logs));
  assert.equal((await Promise.all(second.runs))[0].finished, true, JSON.stringify(f.logs));
  const task = await f.task(), current = f.records.one(f.id);
  assert.equal(task.status, 'Done'); assert.equal(current.executor_starts, 5); assert.equal(current.ai_id, failed.ai_id);
  assert.equal(task.continuation_reviews.length, 2);
  assert.equal(task.continuation_reviews[1].restored_after.review_id, task.continuation_reviews[0].id);
  assert.deepEqual(task.answer, f.original.answer); assert.deepEqual(readFileSync(f.originalResult), originalBytes);
  assert.equal(f.launches.length, 2);
});

test('an intentional legacy stop or another completion prevents review selection and any new model attempt', async t => {
  const f = await fixture(t);
  await f.put(f.id, 'calendar-task', { ...f.original, user_stop: { resume_only_on_new_explicit_user_instruction: true } });
  assert.equal((await f.pass(() => assert.fail('explicitly stopped'))).started.length, 0);
  await f.put(f.id, 'calendar-task', { ...f.original, status: 'Done', taken_by: 'ai:other-completer' });
  assert.equal((await f.pass(() => assert.fail('already completed'))).started.length, 0);
  assert.equal(f.records.one(f.id).executor_starts, 3);
});

test('no protocol, live native child or replaced parent can consume a qualified repair allowance', async t => {
  const f = await fixture(t);
  f.ready(false);
  assert.equal((await f.pass(() => assert.fail('unadopted native protocol'))).started.length, 0);
  assert.equal((await f.task()).continuation_reviews, undefined);
  f.ready(true);
  f.native.delivery.pid = process.pid; delete f.native.delivery.ended_at;
  assert.equal(nativeParentReview(f.original, { ...f.record, native_delivery: f.native.delivery }, f.settings, NOW).review, null);
  f.native.delivery.ended_at = NOW;
  f.native.save('replaced_by.json', { run: 'actual replacement owner' });
  assert.equal((await f.pass(() => assert.fail('replaced native parent'))).started.length, 0);
  assert.equal(f.records.one(f.id).executor_starts, 3);
});

test('a lost result-keep reply is read back under the same claim after coordinator replacement', async t => {
  const f = await fixture(t);
  const pass = await f.pass(async () => { await f.keepReviewResult(); f.loseReply(); });
  assert.equal(pass.started.length, 1, JSON.stringify(f.logs));
  const first = (await Promise.all(pass.runs))[0];
  assert.equal(first.completion_pending, true);
  assert.equal((await f.task()).status, 'In progress');
  assert.ok((await f.task()).continuation_reviews[0].result_identity);
  await recoverOwnedRuns({ settings: f.settings, call: f.currentCall(), now: f.now });
  assert.equal((await f.task()).status, 'Done');
  assert.equal(f.launches.length, 1);
  assert.equal((await f.db.query("select count(*) as n from task_changes where kind='review-result'")).rows[0].n, 1);
});

test('an actually killed review worker leaves its result and exact claim for recovery before any release', async t => {
  const f = await fixture(t), call = f.currentCall();
  const approved = await call('/handoffs/review-native-parent', { handoff_id: f.id, agent_id: ME });
  assert.ok(approved.review);
  f.records.rearm(f.id);
  const request = 'killed-review-claim';
  const continuing = { request_key: f.record.request_key, taken_at: f.record.taken_at, acting_for: null };
  const record = { handoff_id: f.id, agent_id: ME, request_key: request, ai_id: approved.review.ai_id,
    mode: 'turn', started_at: NOW, claim_pending: true, attempt: 4, executor_starts: 3, continuing,
    provider_review: approved.review, native_parent_review: approved.review,
    native_parent_previous_delivery: f.native.delivery, job_contract: f.record.job_contract };
  assert.equal(f.records.claim(record), true);
  const taken = await call('/handoffs/take', { handoff_id: f.id, agent_id: ME, request_key: request,
    continuing, provider_review: approved.review });
  assert.equal(taken.handoff.state, 'taken');
  const resultFile = `${f.records.file(f.id)}.${request}.review-result`;
  f.records.update(f.id, { claim_pending: false, taken_at: taken.handoff.taken_at, take_signature: taken.handoff.take_request.signature,
    native_repair_result_file: resultFile, native_parent_repair_context: {
      protocol: f.settings.tasks.execution_context.protocol, store: f.settings.tasks_store,
      parent: { source: 'wf-step-answered', store: f.settings.tasks_store, run: f.native.run,
        workflow: f.native.request.workflow, step: f.native.request.step, event_id: f.native.request.event_id },
      review_id: approved.review.id, original_answer_text: f.native.request.answer_text } });
  const own = join(f.native.root, 'actual-killed-worker-workflow_review'), session = 'actual-killed-review-session';
  const evidence = [{ ref: 'fixture:checked-effect', observation: 'The existing effect was not performed.' }];
  const result = { decision: 'continue-original-parent', claim: { taken_by: ME, taken_at: taken.handoff.taken_at,
    take_key: taken.handoff.take_request.key, take_signature: taken.handoff.take_request.signature },
    own_workflow: { run: own, actor: session }, checked_at: NOW, evidence,
    effects: [{ step: 'publish', disposition: 'not-run', evidence }] };
  const module = new URL('../harness/take-open-work.mjs', import.meta.url).href;
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { startedRecords } from ${JSON.stringify(module)};
    import { mkdirSync, writeFileSync } from 'node:fs';
    const records = startedRecords(${JSON.stringify(f.folder)}), id = ${JSON.stringify(f.id)};
    const row = records.update(id, {pid:process.pid, executor_starts:4});
    const own = ${JSON.stringify(own)}; mkdirSync(own);
    writeFileSync(own+'/started_by.json',JSON.stringify(${JSON.stringify(session)}));
    writeFileSync(own+'/definition.json',JSON.stringify({id:'workflow:review'}));
    writeFileSync(own+'/last.json',JSON.stringify({run:own,status:'completed'}));
    writeFileSync(records.file(id)+'.'+row.request_key+'.actor',JSON.stringify({protocol:'task-worker-session-v1',task:id,
      request_key:row.request_key,taken_at:row.taken_at,pid:process.pid,session_id:${JSON.stringify(session)},ai_id:'ai:actual-mapper-fixture'}));
    writeFileSync(row.native_repair_result_file,${JSON.stringify(JSON.stringify(result))});
    process.kill(process.pid,'SIGKILL');
  `], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  assert.equal(f.records.one(f.id).ended_at, undefined);
  await recoverOwnedRuns({ settings: f.settings, call: f.currentCall(), now: f.now });
  assert.equal((await f.task()).status, 'Done');
  assert.equal(f.records.one(f.id).lost, true);
  assert.equal(f.records.one(f.id).executor_starts, 4);
  assert.equal((await f.db.query("select count(*) as n from task_changes where kind='release'")).rows[0].n, 0);
});

async function unavailableHost(f) {
  f.native.save('answers.json', {});
  f.native.state.status = 'paused'; f.native.state.failed = [];
  f.native.state.steps = { answer: 'paused' };
  f.native.state.waiting = [{ step: 'answer', for: 'anyone', asks: f.original.asks, unfilled: [] }];
  delete f.native.told.answer.native_read; delete f.native.told.answer.native_consumed;
  f.native.sync();
  const delivery = { ...f.native.delivery, repair_kind: 'native-host-unavailable', pending_reply: undefined,
    unavailable_checks: 3, refusal: { state: 'unavailable', why: 'The required native protocol was not installed.' } };
  f.records.update(f.id, { native_delivery: delivery });
  return delivery;
}

test('a newly healthy qualified native owner receives the retained answer through a new exact claim with zero model executions', async t => {
  const f = await fixture(t); await unavailableHost(f);
  const before = readFileSync(f.originalResult);
  const pass = await f.pass(() => assert.fail('the answer is already produced; do not run another model'));
  assert.equal(pass.started.length, 0, JSON.stringify(f.logs));
  assert.equal((await f.task()).status, 'Done', JSON.stringify({logs:f.logs,receipt:f.records.one(f.id)}));
  const current = await f.task(), record = f.records.one(f.id);
  assert.notEqual(current.taken_at, OLD);
  assert.equal(current.continuation_reviews[0].kind, 'native-result-return');
  assert.equal(current.continuation_reviews[0].executor_ceiling, 3);
  assert.equal(record.executor_starts, 3); assert.equal(record.not_a_task_attempt, true);
  assert.equal(record.native_return_pending, false); assert.equal(record.pid, undefined);
  assert.deepEqual(current.answer, f.original.answer); assert.deepEqual(readFileSync(f.originalResult), before);
  assert.equal(f.launches.length, 0);
});

test('another worker completing the actual native parent needs only exact retained-result reconciliation, not a repair model', async t => {
  const f = await fixture(t);
  f.native.state.status = 'completed'; f.native.state.failed = []; f.native.state.steps.publish = 'completed';
  f.native.save('last.json', f.native.state);
  const pass = await f.pass(() => assert.fail('the original parent already completed'));
  assert.equal(pass.started.length, 0);
  assert.equal((await f.task()).status, 'Done', JSON.stringify(f.logs));
  assert.equal(f.records.one(f.id).executor_starts, 3);
  assert.equal((await f.task()).continuation_reviews[0].condition.kind, 'completed-parent');
});

test('a lost accepted mechanical take reply recovers its exact request before returning the same answer without any model', async t => {
  const f = await fixture(t); await unavailableHost(f); f.loseTakeReply();
  const pass = await f.pass(() => assert.fail('mechanical return has no executor'));
  assert.equal(pass.started.length, 0);
  const pending = f.records.one(f.id);
  assert.equal(pending.native_return_pending, true); assert.equal(pending.claim_pending, true);
  const claim = (await f.task()).take_request;
  assert.equal(claim.key, `${pending.request_key}:take:${f.id}`);
  await recoverOwnedRuns({ settings: f.settings, call: f.currentCall(), now: f.now });
  assert.equal((await f.task()).status, 'Done');
  assert.deepEqual((await f.task()).take_request, claim);
  assert.equal((await f.db.query("select count(*) as n from task_changes where kind='take'")).rows[0].n, 1);
  assert.equal(f.records.one(f.id).executor_starts, 3);
});

test('an unavailable or unchanging refused host never resets result-return or model budgets', async t => {
  const f = await fixture(t); await unavailableHost(f); f.ready(false);
  assert.equal((await f.pass(() => assert.fail('host is unavailable'))).started.length, 0);
  assert.equal((await f.task()).continuation_reviews, undefined);
  f.ready(true);
  let returns = 0;
  f.nativeReturn(async (_settings, records, receipt) => {
    returns += 1;
    records.update(f.id, { native_delivery: { ...receipt.native_delivery, pending: false, ended_at: NOW,
      needs_review: true, repair_kind: 'native-host-unavailable', refusal: { state: 'refused', why: 'The same native condition still needs repair.' } } });
    return { state: 'refused', why: 'The same native condition still needs repair.' };
  });
  await f.pass(() => assert.fail('no model is authorized by readiness alone'));
  assert.equal((await f.task()).status, 'Waiting');
  f.advance(61_000);
  await f.pass(() => assert.fail('unchanged source cannot buy another retry'));
  assert.equal(returns, 1); assert.equal(f.records.one(f.id).executor_starts, 3);
  assert.equal((await f.task()).continuation_reviews.length, 1);
});
