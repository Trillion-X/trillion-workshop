import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { inspectNativeParentRepair, checkNativeRepairResult, nativeRepairActor, nativeRepairResult } from '../harness/native-parent-repair.mjs';
import { currentWorkflowQuestion } from '../harness/take-open-work.mjs';
import shared from '../harness/take-open-work.json' with { type: 'json' };

import { fixture, identity, OLD, NOW } from './native-parent-repair-fixture.mjs';

const replacementIntent = (run, status = 'failed') => {
  const note = { replaced_by: '1796372001-456-workflow_original', why: 'The actual existing successor owns the remaining outcome.',
    at: NOW, ended: status, by: 'person:original-giver' };
  return { row: { run_id: basename(run), status, replaced_by: note,
    replacement_intent: { run, note, previous: null } } };
};
const journalFor = (folder, run) => {
  const directory = join(folder, 'unsynced'); mkdirSync(directory, { recursive: true });
  return join(directory, basename(run));
};

test('a consumed original result admits only a repair of its exact failed parent and preserves answer bytes and attribution', t => {
  const f = fixture(t), before = readFileSync(join(f.run, 'answers.json'));
  const value = f.inspect();
  assert.equal(value.admitted, true);
  assert.equal(value.original_answer_text, f.request.answer_text);
  assert.equal(value.answered_by, 'ai:original-answerer');
  assert.equal(value.answered_at, OLD);
  assert.equal(value.native_parent.definition_identity, f.pending.parent_definition_identity);
  assert.deepEqual(readFileSync(join(f.run, 'answers.json')), before);
  assert.equal(value.parent.step, 'answer');
  assert.equal(value.parent.strict_question, undefined);
});

test('a read but uncompleted accepted answer remains an uncertain-effect repair, never an unanswered question', t => {
  const f = fixture(t, { consumed: false });
  const value = f.inspect();
  assert.equal(value.admitted, true);
  assert.equal(value.condition.answer_read, true);
  assert.equal(value.condition.answer_consumed, false);
  assert.equal(value.native_parent.consumption_marker, null);
});

test('a legacy completed answer needs the explicit owner proof with unchanged null markers', t => {
  const f = fixture(t, { legacy: true });
  assert.equal(f.inspect().admitted, true);
  delete f.pending.legacy_completion_without_consumption_marker;
  assert.equal(f.inspect().admitted, false);
  f.pending.legacy_completion_without_consumption_marker = true;
  f.told.answer.native_read = { state: 'read', task: 'another-task' }; f.save('told_waiting.json', f.told);
  assert.equal(f.inspect().admitted, false);
});

test('another worker completing the native parent requests only result delivery, not another repair executor', t => {
  const f = fixture(t); f.state.status = 'completed'; f.state.steps.publish = 'completed'; f.state.failed = [];
  f.save('last.json', f.state);
  const value = f.inspect();
  assert.equal(value.admitted, false); assert.equal(value.outcome_ready, true);
});

test('a different accepted answer or exact generation cannot inherit native repair authority', t => {
  const f = fixture(t);
  f.task.answer = { changed: true }; assert.equal(f.inspect().admitted, false);
  f.task.answer = JSON.parse(f.request.answer_text);
  f.told.answer.fact_id += ':new'; f.save('told_waiting.json', f.told);
  assert.equal(f.inspect().admitted, false);
});

test('the committed native answer log dominates a stale legacy answer file and preserves incomplete trailing data', t => {
  const f = fixture(t), path = join(f.run, 'answers.jsonl');
  const text = JSON.stringify({ step: 'answer', answer: JSON.parse(f.request.answer_text) }) + '\n' + '{"step":"next","answer":';
  writeFileSync(path, text); assert.equal(f.inspect().admitted, true); assert.equal(readFileSync(path, 'utf8'), text);
  writeFileSync(path, JSON.stringify({ step: 'answer', removed: true }) + '\n');
  assert.equal(f.inspect().admitted, false);
});

test('current explicit task and native cancellation dominate a retained review request', t => {
  const f = fixture(t);
  f.task.user_stop = { requested: true, no_automatic_resume: true }; assert.equal(f.inspect().admitted, false);
  delete f.task.user_stop;
  f.save('cancelled.json', { by: 'person:original-giver', at: NOW }); assert.equal(f.inspect().admitted, false);
  rmSync(join(f.run, 'cancelled.json'));
  const journal = join(f.folder, 'unsynced'); mkdirSync(journal);
  writeFileSync(join(journal, f.run.split('/').at(-1)), JSON.stringify({ row: { run_id: f.run.split('/').at(-1), status: 'cancelled', cancellation: { run: f.run } } }));
  assert.equal(f.inspect().admitted, false);
});

test('a live native delivery, unreadable evidence, changed state or changed definition cannot start a repair', t => {
  const f = fixture(t);
  f.delivery.pid = process.pid; f.delivery.ended_at = null; assert.equal(f.inspect().admitted, false);
  f.delivery.ended_at = NOW;
  assert.equal(f.inspect().admitted, false, 'an ended leader timestamp does not prove the original native session absent');
  f.delivery.pid = 2_000_000_000;
  assert.equal(f.inspect().admitted, false, 'an unknown old PID cannot lose its session fence merely because no current process uses it');
  delete f.delivery.pid;
  f.state.failed[0].error = 'A newer owner observation'; f.save('last.json', f.state);
  assert.equal(f.inspect().admitted, false);
  f.sync(); assert.equal(f.inspect().admitted, true);
  f.definition.steps.push({ id: 'a-new-effect' }); f.save('definition.json', f.definition);
  assert.equal(f.inspect().admitted, false);
  f.sync(); writeFileSync(join(f.run, 'last.json'), '{');
  assert.equal(f.inspect().unavailable, true);
});

test('a new claim marker or failure wording is not new progress and cannot buy another review allowance', t => {
  const f = fixture(t), identityBefore = f.inspect().condition_identity;
  for (const key of ['native_read', 'native_consumed']) Object.assign(f.told.answer[key], { taken_by: 'ai:new-claim', taken_at: NOW, take_key: 'new-key', take_signature: 'new-signature' });
  f.state.failed[0].error = 'Same failed effect, differently worded'; f.sync();
  assert.equal(f.inspect().condition_identity, identityBefore);
  f.state.steps.publish = 'completed'; f.state.steps.verify = 'failed'; f.state.failed = [{ step: 'verify', error: 'A new remaining stage' }]; f.sync();
  assert.notEqual(f.inspect().condition_identity, identityBefore);
});

function resultFixture(t) {
  const f = fixture(t), review = f.inspect();
  const record = { handoff_id: f.task.id, request_key: 'current-repair-take', agent_id: 'ai:durable-worker', taken_at: NOW };
  f.task.status = 'In progress'; f.task.taken_by = record.agent_id; f.task.taken_at = NOW;
  f.task.take_request = { key: `${record.request_key}:take:${f.task.id}`, taken_at: NOW, signature: 'current-repair-signature' };
  const proof = [{ ref: 'existing-consumer:receipt', observation: 'The actual consumer confirms the previously failed effect was not performed.' }];
  const result = { decision: 'continue-original-parent', claim: { taken_by: record.agent_id, taken_at: NOW,
    take_key: f.task.take_request.key, take_signature: f.task.take_request.signature },
    own_workflow: { run: join(f.root, 'new-workflow_review'), actor: 'actual-review-session' }, checked_at: NOW,
    evidence: proof, effects: [{ step: 'publish', disposition: 'not-run', evidence: proof }] };
  return { ...f, review, record, result, check: () => checkNativeRepairResult(result, { review, record, task: f.task, checkedAt: NOW }) };
}

test('a bounded deliberate repair result retains the exact new claim without replacing the original answer', t => {
  const f = resultFixture(t); assert.equal(f.check(), null);
  assert.deepEqual(f.task.answer, JSON.parse(f.request.answer_text));
  f.result.claim.take_signature = 'prior-claim'; assert.match(f.check(), /exact current claim/);
});

test('a repair result cannot substitute another original workflow or omit actual effect evidence', t => {
  const f = resultFixture(t), own = f.result.own_workflow.run;
  f.result.own_workflow.run = f.run; assert.notEqual(f.check(), null);
  f.result.own_workflow.run = own; f.result.effects[0].evidence = []; assert.notEqual(f.check(), null);
  f.result.effects[0].evidence = f.result.evidence; f.result.effects.push({ ...f.result.effects[0] }); assert.notEqual(f.check(), null);
});

test('repair result evidence has finite sizes and cannot assert a future review or override an explicit stop', t => {
  const f = resultFixture(t);
  f.result.checked_at = '2026-12-04T12:00:01.000Z'; assert.notEqual(f.check(), null);
  f.result.checked_at = NOW; f.result.evidence[0].observation = 'x'.repeat(8001); assert.notEqual(f.check(), null);
  f.result.evidence[0].observation = 'Actual observed evidence'; f.task.user_stop = true; assert.notEqual(f.check(), null);
});

test('an existing native replacement marker closes the old parent without inventing a new run or allowance', t => {
  const f = fixture(t);
  f.save('replaced_by.json', { run: 'the-existing-replacement' });
  assert.equal(f.inspect().admitted, false);
  assert.equal(f.inspect().outcome_ready, undefined);
});

test('a writer killed after durable replacement intent cannot leave the old answered parent admissible', t => {
  const f = fixture(t), journal = journalFor(f.folder, f.run), before = readFileSync(join(f.run, 'answers.json'));
  const child = spawnSync(process.execPath, ['-e', `const fs=require('node:fs');
    const fd=fs.openSync(process.argv[1],'wx'); fs.writeFileSync(fd,process.argv[2]); fs.fsyncSync(fd); fs.closeSync(fd);
    process.kill(process.pid,'SIGKILL');`, journal, JSON.stringify(replacementIntent(f.run))]);
  assert.equal(child.signal, 'SIGKILL');
  assert.equal(fs.existsSync(join(f.run, 'replaced_by.json')), false);
  assert.equal(f.inspect().admitted, false);
  assert.deepEqual(readFileSync(join(f.run, 'answers.json')), before);
});

test('an exact malformed replacement journal refuses, while unrelated or ordinary journal records do not stop the parent', t => {
  const f = fixture(t), journal = journalFor(f.folder, f.run);
  writeFileSync(journal + '-another-run', JSON.stringify(replacementIntent('/another/run')));
  writeFileSync(journal, JSON.stringify({ row: { run_id: basename(f.run), status: 'failed' } }));
  assert.equal(f.inspect().admitted, true);
  for (const mutate of [
    value => { value.row.run_id = 'another-run'; },
    value => { value.row.replacement_intent.run = '/another/run'; },
    value => { value.row.replacement_intent.note = { ...value.row.replaced_by, replaced_by: 'another-successor' }; },
    value => { delete value.row.replacement_intent; },
  ]) {
    const kept = replacementIntent(f.run); mutate(kept); writeFileSync(journal, JSON.stringify(kept));
    assert.equal(f.inspect().admitted, false);
  }
  writeFileSync(journal, '{'); assert.equal(f.inspect().admitted, false);
});

test('ordinary unanswered admission refuses a replacement marker or its kept intent before a worker claim', async t => {
  const f = fixture(t), task = { ...f.task, status: 'To do', assignees: [] };
  delete task.answer;
  f.save('answers.json', { prior: 'already completed' });
  f.save('last.json', { run: f.run, workflow: f.request.workflow, status: 'paused',
    waiting: [{ step: f.request.step, for: 'anyone', asks: task.asks, unfilled: [] }] });
  const settings = { ...shared, tasks_store: f.settings.tasks_store,
    tasks: { ...shared.tasks, execution_context: { ...shared.tasks.execution_context, native_runs: f.root } } };
  const inspect = () => currentWorkflowQuestion(task, settings, () => { throw new Error('No other parent route is allowed.'); });
  assert.equal((await inspect()).admitted, true);
  const journal = journalFor(f.folder, f.run);
  writeFileSync(journal, JSON.stringify(replacementIntent(f.run)));
  assert.equal((await inspect()).admitted, false);
  rmSync(journal); f.save('replaced_by.json', replacementIntent(f.run).row.replaced_by);
  assert.equal((await inspect()).admitted, false);
  assert.equal(task.status, 'To do'); assert.deepEqual(task.assignees, []);
  assert.deepEqual(JSON.parse(readFileSync(join(f.run, 'answers.json'))), { prior: 'already completed' });
});

test('an answer-only legacy parent can report no downstream effects and cannot relabel the accepted question as an effect', t => {
  const f = resultFixture(t);
  f.result.effects = [];
  assert.equal(f.check(), null);
  f.result.effects = [{ step: 'answer', disposition: 'already-kept', evidence: f.result.evidence }];
  assert.notEqual(f.check(), null);
  f.result.effects[0].step = 'x'.repeat(501); assert.notEqual(f.check(), null);
  f.result.effects = []; f.result.own_workflow.run = 'x'.repeat(4097); assert.notEqual(f.check(), null);
  f.result.own_workflow.run = join(f.root, 'own-review'); f.result.own_workflow.actor = 'x'.repeat(301); assert.notEqual(f.check(), null);
});

function keptResultFixture(t) {
  const f = resultFixture(t);
  const receipt = join(f.folder, 'original-started.json');
  const records = { file: () => receipt };
  f.record.pid = process.pid;
  f.record.native_parent_review = { id: 'actual-reviewed-original', kind: 'native-parent-repair', native_parent: f.review.native_parent };
  f.record.native_parent_repair_context = { review_id: f.record.native_parent_review.id };
  f.record.native_repair_result_file = `${receipt}.${f.record.request_key}.review-result`;
  const actor = { protocol: 'task-worker-session-v1', task: f.task.id, request_key: f.record.request_key,
    taken_at: f.record.taken_at, pid: f.record.pid, session_id: f.result.own_workflow.actor, ai_id: 'ai:actual-mapped-reviewer' };
  const actorFile = `${receipt}.${f.record.request_key}.actor`;
  writeFileSync(actorFile, JSON.stringify(actor));
  mkdirSync(f.result.own_workflow.run);
  writeFileSync(join(f.result.own_workflow.run, 'started_by.json'), JSON.stringify(actor.session_id));
  writeFileSync(join(f.result.own_workflow.run, 'definition.json'), JSON.stringify({ id: 'workflow:review-the-existing-effect' }));
  const saveResult = () => writeFileSync(f.record.native_repair_result_file, JSON.stringify(f.result));
  saveResult();
  return { ...f, records, receipt, actorFile, actor, saveResult,
    read: () => nativeRepairResult(f.settings, records, f.record, f.task, NOW) };
}

test('the consumer keeps only a result from the actual guard-bound claim and session, preserving its exact bytes', t => {
  const f = keptResultFixture(t), original = readFileSync(join(f.run, 'answers.json'));
  const kept = f.read();
  assert.equal(kept.result_text, readFileSync(f.record.native_repair_result_file, 'utf8'));
  assert.equal(kept.result_identity, identity(kept.result_text));
  assert.equal(kept.actor_receipt.text, readFileSync(f.actorFile, 'utf8'));
  assert.equal(kept.actor_receipt.identity, identity(kept.actor_receipt.text));
  assert.deepEqual(readFileSync(join(f.run, 'answers.json')), original);
  assert.equal(nativeRepairActor(f.receipt, f.record).actor.session_id, f.result.own_workflow.actor);
  f.record.pid += 1;
  assert.throws(f.read, /another claim or worker/);
});

test('a result cannot borrow another actual session or an unstarted, cancelled, replaced or undefined review workflow', t => {
  const f = keptResultFixture(t), own = f.result.own_workflow.run;
  f.result.own_workflow.actor = 'another-session'; f.saveResult(); assert.throws(f.read, /borrowed another/);
  f.result.own_workflow.actor = f.actor.session_id; f.saveResult();
  writeFileSync(join(own, 'started_by.json'), JSON.stringify('another-session')); assert.throws(f.read, /exact worker session/);
  writeFileSync(join(own, 'started_by.json'), JSON.stringify(f.actor.session_id));
  for (const marker of ['cancelled.json', 'replaced_by.json']) {
    writeFileSync(join(own, marker), 'null'); assert.throws(f.read, /cancelled or replaced/); rmSync(join(own, marker));
  }
  writeFileSync(join(own, 'definition.json'), '{}'); assert.throws(f.read, /no kept definition/);
});

test('a repair result cannot be accepted after its own workflow replacement is kept but not yet projected', t => {
  const f = keptResultFixture(t), own = f.result.own_workflow.run, journal = journalFor(f.folder, own);
  const before = readFileSync(f.record.native_repair_result_file);
  writeFileSync(journal, JSON.stringify(replacementIntent(own)));
  assert.equal(fs.existsSync(join(own, 'replaced_by.json')), false);
  assert.throws(f.read, /cancelled or replaced owner journal/);
  assert.deepEqual(readFileSync(f.record.native_repair_result_file), before);
});

test('a worker-provided actor receipt cannot replace the actual guard association or escape its bound result file', t => {
  const f = keptResultFixture(t);
  f.result.actor_receipt = { text: JSON.stringify(f.actor), identity: 'invented' }; f.saveResult();
  rmSync(f.actorFile); assert.throws(f.read, /ENOENT/);
  writeFileSync(f.actorFile, JSON.stringify(f.actor));
  f.record.native_repair_result_file = join(f.folder, 'unrelated-result.json'); assert.throws(f.read, /not bound/);
});

test('the result and actor reader reject a swapped symlink and enforce the byte bound on the opened file', t => {
  const f = keptResultFixture(t), resultFile = f.record.native_repair_result_file;
  const saved = readFileSync(f.actorFile), replacement = join(f.folder, 'unrelated-actor');
  writeFileSync(replacement, saved); rmSync(f.actorFile); symlinkSync(replacement, f.actorFile);
  assert.throws(f.read, /ELOOP|bounded|changed/);
  rmSync(f.actorFile); writeFileSync(f.actorFile, saved);
  const inode = fs.statSync(resultFile, { bigint: true }).ino, original = fs.fstatSync;
  let changed = false;
  fs.fstatSync = (...args) => {
    const before = original(...args);
    if (!changed && before.ino === inode) { changed = true; writeFileSync(resultFile, 'x'.repeat(65_537)); }
    return before;
  };
  syncBuiltinESMExports();
  try { assert.throws(f.read, /byte bound/); assert.equal(changed, true); }
  finally { fs.fstatSync = original; syncBuiltinESMExports(); }
  assert.deepEqual(f.task.answer, JSON.parse(f.request.answer_text));
});
