import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerOriginalStep, checkedInput, runNativeHost } from '../do-work/answer-step.mjs';

const FILE = '1f:' + 'a'.repeat(64), SNAPSHOT = '1f:' + 'b'.repeat(64), VALUE = '1f:' + 'c'.repeat(64);
const COMMIT = 'd'.repeat(40), RUN = '/sample/original-run', TASK = 'record:calendar-task:step-wf-sample:audience';
const ACTOR = 'ai:sample-successor';
const input = () => ({ run: RUN, step: 'audience', actor: ACTOR, task_id: TASK, answer_file: FILE, expected_snapshot: SNAPSHOT, expected_host_commit: COMMIT });
const answer = { questions: [{ words: 'The actual saved answer', count: 12 }], verdict: 'yes' };
const okay = value => ({ code: 0, started: true, stdout: JSON.stringify(value), stderr: '' });
const context = () => ({ protocol: 'native-workflow-context/1', read_only: true, run: RUN, folder: RUN, workflow: 'workflow:sample-original',
  original: { person: 'person:sample', starter: 'ai:sample-original', started_by: 'sample-session', started_at: '2026-12-01T00:00:00Z' },
  snapshot: SNAPSHOT, files: {
    'definition.json': { identity: '1f:' + 'e'.repeat(64) }, 'input.json': { identity: '1f:' + '1'.repeat(64) },
    'started_by.json': null, 'starter.json': null, 'person.json': null, 'started_at.json': null, 'workshop_tree.json': null,
  }, cancelled: null, status: 'paused',
  state: { status: 'paused', steps: { audience: 'paused' }, waiting: [{ step: 'audience', for: 'anyone' }], failed: [] },
  task_links: { audience: { told: true, task: TASK } }, answers: { selected: { audience: { present: false } } } });
function accepted(before = context()) {
  const after = structuredClone(before);
  after.snapshot = '1f:' + 'f'.repeat(64);
  after.state.steps.audience = 'completed';
  after.state.waiting = [{ step: 'idea', for: 'anyone' }];
  after.answers.selected.audience = { present: true, answer: structuredClone(answer), value: { identity: VALUE, bytes: 80 },
    answered_by: ACTOR, answered_at: '2026-12-12T09:00:00Z' };
  after.task_links.audience.native_answer_offer = { task: TASK, by: ACTOR, answer_identity: VALUE.slice(3), claim: {
    taken_by: ACTOR, taken_at: '2026-12-12T08:37:49Z',
    take_request: { key: 'sample-canonical-claim', signature: 'sample-signature', taken_at: '2026-12-12T08:37:49Z' },
  } };
  return after;
}
function fixture({ before = context(), after = accepted(before), reader, command, afterError, projection } = {}) {
  const calls = [], files = [];
  let contexts = 0;
  return { calls, files, deps: {
    readBytes: async identity => { files.push(identity); return reader ? reader(identity) : new TextEncoder().encode(JSON.stringify(answer)); },
    runHost: async (args, stdin, actor) => {
      calls.push({ args, stdin, actor });
      if (args[0] === 'build-info') return okay({ protocol: 'workflow-host-build/1', built_from: COMMIT });
      if (args[0] === 'context') {
        contexts++;
        if (contexts > 1 && afterError) return { code: 1, started: true, stdout: '', stderr: afterError };
        return okay(contexts === 1 ? before : after);
      }
      if (args[0] === 'answer') return command ?? okay({ status: 'paused' });
      if (args[0] === 'sync-tasks') return okay(projection ?? { run: RUN, applied: false, workflow_replayed: false, settlements: [], unchanged: [{ task: TASK, status: 'Done' }] });
      throw new Error('Unexpected native verb ' + args[0]);
    },
  } };
}
const answered = fixture => fixture.calls.filter(call => call.args[0] === 'answer');

test('submits the exact Files bytes to the original host, then verifies real answer, actor, claim and task projection', async () => {
  const f = fixture(), request = input(), result = await answerOriginalStep(request, f.deps);
  assert.deepEqual(f.files, [FILE]);
  assert.equal(result.outcome, 'answer-kept-task-done');
  assert.equal(result.original_preserved, true);
  assert.equal(result.answer_author_verified, true);
  assert.equal(result.claim_witness_verified, true);
  assert.equal(result.task_done, true);
  assert.equal(result.after.waiting[0].step, 'idea');
  assert.deepEqual(answered(f)[0], { args: ['answer', RUN, 'audience', '-'], stdin: JSON.stringify(answer), actor: ACTOR });
  assert.deepEqual(f.calls.map(call => call.args[0]), ['build-info', 'context', 'answer', 'context', 'sync-tasks']);
  assert.equal(f.calls.some(call => call.args.includes('--apply') || call.args[0] === 'start'), false);
  assert.deepEqual(request, input(), 'the caller and original identity are not rewritten');
});

test('host drift refuses before Files or native execution', async () => {
  const f = fixture(), request = { ...input(), expected_host_commit: '9'.repeat(40) };
  const result = await answerOriginalStep(request, f.deps);
  assert.equal(result.submitted, false);
  assert.equal(result.outcome, 'host-build-mismatch');
  assert.deepEqual(f.files, []);
  assert.equal(answered(f).length, 0);
});

test('failed immutable Files verification cannot reach the answer verb', async () => {
  const f = fixture({ reader: () => { throw new Error('Files answered other bytes for the identity.'); } });
  await assert.rejects(answerOriginalStep(input(), f.deps), /other bytes/);
  assert.equal(answered(f).length, 0);
});

test('malformed, unavailable, oversized and unsafe-number answers refuse before native state changes', async () => {
  for (const bytes of [null, new TextEncoder().encode('{bad'), new Uint8Array(4 * 1024 * 1024 + 1), new TextEncoder().encode('{"n":9007199254740993}')]) {
    const f = fixture({ reader: () => bytes });
    await assert.rejects(answerOriginalStep(input(), f.deps));
    assert.equal(answered(f).length, 0);
  }
});

test('stale context, wrong task, cancelled run and a step no longer waiting do not submit', async () => {
  for (const change of [
    before => { before.snapshot = '1f:' + '9'.repeat(64); },
    before => { before.task_links.audience.task = TASK + '-another-generation'; },
    before => { before.cancelled = { why: 'The person stopped it.' }; },
    before => { before.state.waiting = []; },
  ]) {
    const before = context(); change(before); const f = fixture({ before });
    await assert.rejects(answerOriginalStep(input(), f.deps));
    assert.equal(answered(f).length, 0);
  }
});

test('native authority or schema refusal is preserved and never converted into Done', async () => {
  const before = context();
  const f = fixture({ before, after: before, command: { code: 1, started: true, stdout: '', stderr: 'The task is held by another actor.' },
    projection: { run: RUN, applied: false, workflow_replayed: false, settlements: [], unchanged: [{ task: TASK, status: 'In progress' }] } });
  const result = await answerOriginalStep(input(), f.deps);
  assert.equal(result.outcome, 'answer-not-kept');
  assert.equal(result.answer_held, false);
  assert.equal(result.task_done, false);
  assert.match(result.native_said, /another actor/);
});

test('an accepted answer with a still-open task is explicitly pending, without an apply call', async () => {
  const f = fixture({ projection: { run: RUN, applied: false, workflow_replayed: false, settlements: [{ task: TASK, status: 'Done' }], unchanged: [] } });
  const result = await answerOriginalStep(input(), f.deps);
  assert.equal(result.answer_held, true);
  assert.equal(result.task_done, false);
  assert.equal(result.outcome, 'answer-kept-task-projection-pending');
  assert.equal(f.calls.some(call => call.args.includes('--apply')), false);
});

test('lost acknowledgement followed by failed readback is unknown, never a fabricated success or failure', async () => {
  const f = fixture({ afterError: 'The original evidence could not be read.' });
  const result = await answerOriginalStep(input(), f.deps);
  assert.equal(result.submitted, true);
  assert.equal(result.answer_held, null);
  assert.equal(result.outcome, 'readback-unavailable');
  assert.equal(answered(f).length, 1);
});

test('a thrown native transport error still reads evidence and can prove the accepted answer', async () => {
  const f = fixture(), original = f.deps.runHost;
  f.deps.runHost = async (...args) => {
    if (args[0][0] === 'answer') throw new Error('connection disappeared after send');
    return original(...args);
  };
  const result = await answerOriginalStep(input(), f.deps);
  assert.equal(result.submitted, true);
  assert.equal(result.outcome, 'answer-kept-task-done');
  assert.match(result.native_said, /did not acknowledge/);
});

test('retrying identical held evidence reads the original author without replay or impersonation', async () => {
  const before = accepted(); before.answers.selected.audience.answered_by = 'ai:earlier-author';
  const f = fixture({ before });
  const result = await answerOriginalStep(input(), f.deps);
  assert.equal(result.outcome, 'already-held');
  assert.equal(result.submitted, false);
  assert.equal(result.workflow_replayed, false);
  assert.equal(result.actual_answer.answered_by, 'ai:earlier-author');
  assert.equal(answered(f).length, 0);
});

test('retry cannot replace a different accepted answer or revive stale retained evidence', async () => {
  for (const change of [
    before => { before.answers.selected.audience.answer = { different: true }; },
    before => { before.state.stale = ['audience']; },
  ]) {
    const before = accepted(); change(before); const f = fixture({ before });
    await assert.rejects(answerOriginalStep(input(), f.deps));
    assert.equal(answered(f).length, 0);
  }
});

test('changed original identity, foreign author or missing native claim witness cannot certify proof', async () => {
  for (const change of [
    after => { after.original.starter = 'ai:replacement'; },
    after => { after.answers.selected.audience.answered_by = 'ai:foreign'; },
    after => { delete after.task_links.audience.native_answer_offer; },
    after => { after.task_links.audience.native_answer_offer.answer_identity = '0'.repeat(64); },
    after => { delete after.task_links.audience.native_answer_offer.claim.take_request.signature; },
    after => { after.task_links.audience.native_answer_offer.claim.take_request.taken_at = 'wrong-claim'; },
    after => { delete after.task_links.audience.native_answer_offer.answer_identity; delete after.answers.selected.audience.value.identity; },
    after => { after.task_links.audience.native_answer_offer.answer_identity = 'malformed'; after.answers.selected.audience.value.identity = 'malformed'; },
    after => { after.files['definition.json'].identity = '1f:' + '2'.repeat(64); },
    after => { after.files['input.json'].identity = '1f:' + '2'.repeat(64); },
    after => { delete after.files['input.json']; },
  ]) {
    const after = accepted(); change(after); const f = fixture({ after });
    const result = await answerOriginalStep(input(), f.deps);
    assert.equal(result.answer_held, true);
    assert.equal(result.outcome, 'answer-kept-proof-incomplete');
  }
});

test('caller-supplied commands, program paths, environments and raw answer replacements are rejected', () => {
  for (const key of ['command', 'program', 'env', 'source_tree', 'answer', 'starter', 'force']) {
    assert.throws(() => checkedInput({ ...input(), [key]: 'not allowed' }), /does not take/);
  }
});

test('native subprocess receives literal argv and the actual actor, with no shell evaluation', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'native-answer-transport-'));
  const previous = process.env.PATH;
  try {
    writeFileSync(join(folder, 'wf'), '#!' + process.execPath + '\nlet s=""; for await (const c of process.stdin) s+=c; console.log(JSON.stringify({args:process.argv.slice(2),actor:process.env.WF_ACTOR,stdin:s}));\n', { mode: 0o755 });
    process.env.PATH = folder + ':' + previous;
    const result = await runNativeHost(['context', '/sample/run; do-not-execute', '-'], '{"exact":true}', ACTOR);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { args: ['context', '/sample/run; do-not-execute', '-'], actor: ACTOR, stdin: '{"exact":true}' });
  } finally {
    process.env.PATH = previous;
    rmSync(folder, { recursive: true, force: true });
  }
});

test('descriptor keeps the original reader unchanged and exposes no generic command surface or held key', () => {
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records.map(row => row.payload);
  const reader = rows.find(row => row.id === 'tool:read-an-original-workflow-context');
  const writer = rows.find(row => row.id === 'tool:answer-an-original-workflow-step');
  assert.deepEqual(reader.invoke.capabilities, ['read-a-folder']);
  assert.deepEqual(writer.invoke.capabilities, ['use-this-computer-as-you']);
  assert.equal(writer.invoke.key, undefined);
  assert.equal(writer.invoke.records, undefined);
  assert.deepEqual(writer.invoke.source_tree, { env: 'WORKSHOP_SOURCE' });
  assert.equal(writer.input_schema.additionalProperties, false);
  assert.equal(writer.input_schema.properties.command, undefined);
  assert.deepEqual(writer.invoke.run, ['node', '/opt/read-an-original-workflow-context/do-work/answer-step.mjs']);
  assert.equal(writer.invoke.programs.wf.search, 'wf');
});

