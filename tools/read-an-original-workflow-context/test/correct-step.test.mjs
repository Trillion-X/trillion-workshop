import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedCorrection, correctOriginalStep } from '../do-work/correct-step.mjs';

const ID = x => '1f:' + x.repeat(64);
const RUN = '/sample/original-run', ACTOR = 'ai:successor', COMMIT = 'd'.repeat(40);
const TASK = 'record:calendar-task:step-wf-sample:apply';
const claim = () => ({ taken_by: ACTOR, taken_at: '2026-12-13T01:00:00Z', take_request: { key: 'take-original-apply', signature: 'actual-native-witness', taken_at: '2026-12-13T01:00:00Z' } });
const request = () => ({ run: RUN, step: 'make', authority_step: 'apply', actor: ACTOR, task_id: TASK, answer_file: ID('a'),
  expected_snapshot: ID('b'), expected_host_commit: COMMIT, expected_claim: claim(), why: 'Replace the superseded request with the reviewed current request.' });
const old = { request: 'old.json' }, answer = { request: 'current.json' };
function context() {
  return { protocol: 'native-workflow-context/1', read_only: true, run: RUN, folder: '/physical/original', workflow: 'workflow:change-a-computer-row',
    original: { person: 'person:original', started_by: 'ai:original', starter: 'ai:original', started_at: '2026-12-12T18:00:00Z' },
    files: { 'definition.json': { identity: ID('1') }, 'input.json': { identity: ID('2') }, 'workshop_tree.json': { identity: ID('3') },
      'answers.jsonl': { identity: ID('4') }, 'corrections.json': null, 'last.json': { identity: ID('5') } },
    snapshot: ID('b'), status: 'paused', cancelled: null,
    state: { status: 'paused', waiting: [{ step: 'apply', for: 'anyone' }], failed: [], stale: [] },
    task_links: { apply: { task: TASK } }, corrections: null,
    answers: { selected: { make: { present: true, answer: old, value: { identity: ID('c') }, answered_by: 'ai:original', answered_at: '2026-12-12T18:00:00Z' } } } };
}
function corrected(before = context(), input = request()) {
  const after = structuredClone(before);
  const witness = { snapshot: input.expected_snapshot, task: TASK, by: ACTOR, authority_step: 'apply', accepted_step: 'make', claim: claim(), old_answer_identity: ID('c'), answer_identity: ID('e') };
  after.snapshot = ID('f');
  after.files['answers.jsonl'] = { identity: ID('e') }; after.files['corrections.json'] = { identity: ID('6') };
  after.state.waiting = [{ step: 'plan', for: 'anyone' }]; after.state.stale = ['plan', 'booking'];
  after.corrections = { corrections: [{ step: 'make', old, new: answer, why: input.why, by: ACTOR, at: '2026-12-13T01:01:00Z',
    made_stale: [{ step: 'plan', answer: { plan: 'old' } }, { step: 'booking', answer: { clear: true } }], native_claim_witness: witness }], generation: { plan: 1, booking: 1 } };
  after.answers.selected.make = { present: true, answer, value: { identity: ID('e') }, answered_by: ACTOR, answered_at: '2026-12-13T01:01:00Z' };
  return after;
}
const okay = x => ({ code: 0, started: true, stdout: JSON.stringify(x), stderr: '' });
function fixture({ before = context(), after = corrected(before), build, bytes, command, readbackError, throwCommand = false } = {}) {
  const calls = [], files = []; let reads = 0;
  return { calls, files, deps: {
    readBytes: async identity => { files.push(identity); return bytes ?? Buffer.from(JSON.stringify(answer)); },
    runHost: async (args, stdin, actor) => {
      calls.push({ args, stdin, actor });
      if (args[0] === 'build-info') return okay(build ?? { protocol: 'workflow-host-build/1', built_from: COMMIT, capabilities: ['native-guarded-correction/1'] });
      if (args[0] === 'context') {
        if (++reads > 1 && readbackError) throw new Error(readbackError);
        return okay(reads === 1 ? before : after);
      }
      if (args[0] === 'correct-guarded') {
        if (throwCommand) throw new Error('acknowledgement lost');
        return command ?? okay({ protocol: 'native-guarded-correction/1', outcome: 'corrected', mutation_started: true });
      }
      throw new Error('Unadvertised native action: ' + args[0]);
    },
  } };
}
const attempts = f => f.calls.filter(x => x.args[0] === 'correct-guarded');

test('the fixed guarded verb carries the exact snapshot and claim, then verifies original correction history', async () => {
  const f = fixture(), input = request(), result = await correctOriginalStep(input, f.deps);
  assert.equal(result.outcome, 'correction-kept'); assert.equal(result.history_verified, true); assert.equal(result.original_identity_preserved, true);
  assert.deepEqual(attempts(f).map(x => x.args), [['correct-guarded', RUN, '-']]);
  assert.deepEqual(JSON.parse(attempts(f)[0].stdin), { step: 'make', answer, why: input.why, authority_step: 'apply', task_id: TASK,
    expected_claim: claim(), expected_snapshot: ID('b'), expected_host_commit: COMMIT });
  assert.deepEqual(f.calls.map(x => x.args[0]), ['build-info', 'context', 'correct-guarded', 'context']);
  assert.ok(f.calls.every(x => x.actor === ACTOR)); assert.deepEqual(input, request());
  assert.equal(Object.hasOwn(result, 'task_done'), false); assert.equal(result.after.waiting[0].step, 'plan');
});

test('old hosts and wrong compiled builds refuse before Files or any correction', async () => {
  for (const build of [
    { protocol: 'workflow-host-build/1', built_from: COMMIT },
    { protocol: 'workflow-host-build/1', built_from: '9'.repeat(40), capabilities: ['native-guarded-correction/1'] },
  ]) {
    const f = fixture({ build }), result = await correctOriginalStep(request(), f.deps);
    assert.equal(result.submitted, false); assert.equal(attempts(f).length, 0); assert.deepEqual(f.files, []);
    assert.match(result.outcome, /unsupported|mismatch/);
  }
});

test('stale native state, changed generation, cancelled run and nonaccepted target do not submit', async () => {
  for (const change of [
    b => { b.snapshot = ID('9'); }, b => { b.task_links.apply.task += '~1'; },
    b => { b.cancelled = { by: 'person' }; }, b => { b.state.waiting = []; },
    b => { b.answers.selected.make.present = false; }, b => { b.run = '/other/logical/run'; },
  ]) {
    const before = context(); change(before); const f = fixture({ before });
    await assert.rejects(correctOriginalStep(request(), f.deps)); assert.equal(attempts(f).length, 0);
  }
});

test('foreign, changed and explicit-stop native claim refusals never become an accepted correction', async () => {
  for (const error of ['held by another actor', 'claim changed since the reviewed request', 'authority task has an explicit stop']) {
    const before = context(), f = fixture({ before, after: before, command: { ...okay({ protocol: 'native-guarded-correction/1', outcome: 'refused', mutation_started: false, error }), code: 1 } });
    const result = await correctOriginalStep(request(), f.deps);
    assert.equal(result.outcome, 'refused'); assert.equal(result.correction_kept, false); assert.equal(attempts(f).length, 1);
    assert.equal(result.native_result.error, error); assert.deepEqual(result.changed_native_files, []);
  }
});

test('no-op native result requires the unchanged snapshot, answer and history', async () => {
  const before = context(), native = { protocol: 'native-guarded-correction/1', outcome: 'unchanged', mutation_started: false,
    workflow_replayed: false, run: RUN, step: 'make', snapshot: ID('b') };
  const f = fixture({ before, after: before, bytes: Buffer.from(JSON.stringify(old)), command: okay(native) });
  const result = await correctOriginalStep(request(), f.deps);
  assert.equal(result.outcome, 'unchanged'); assert.equal(result.correction_kept, false); assert.equal(result.workflow_replayed, false);
  const after = context(); after.snapshot = ID('8');
  const changed = await correctOriginalStep(request(), fixture({ before, after, bytes: Buffer.from(JSON.stringify(old)), command: okay(native) }).deps);
  assert.equal(changed.outcome, 'correction-unconfirmed'); assert.equal(changed.correction_kept, null);
});

test('lost acknowledgement is reconciled from exact retained native proof without a second correction', async () => {
  const f = fixture({ throwCommand: true }), result = await correctOriginalStep(request(), f.deps);
  assert.equal(result.outcome, 'correction-kept'); assert.equal(result.native_exit_code, null); assert.equal(attempts(f).length, 1);
  const after = corrected(), again = fixture({ before: after });
  const recovered = await correctOriginalStep(request(), again.deps);
  assert.equal(recovered.outcome, 'already-corrected'); assert.equal(recovered.workflow_replayed, false); assert.equal(attempts(again).length, 0);
});

test('unavailable readback and ambiguous transport stay unknown without retry or reset', async () => {
  const f = fixture({ throwCommand: true, readbackError: 'original walk still holds the lock' });
  const result = await correctOriginalStep(request(), f.deps);
  assert.equal(result.outcome, 'readback-unavailable'); assert.equal(result.correction_kept, null); assert.equal(attempts(f).length, 1);
  assert.match(result.next, /same original/); assert.equal(f.calls.some(x => ['correct', 'start', 'show', 'answer', 'sync-tasks'].includes(x.args[0])), false);
});

test('a later or foreign claim, lost history, wrong old answer and swapped original identity cannot pass readback', async () => {
  for (const change of [
    a => { a.corrections.corrections[0].native_claim_witness.claim.take_request.key = 'later-claim'; },
    a => { a.corrections.corrections[0].by = 'ai:other'; }, a => { a.corrections.corrections = []; },
    a => { a.corrections.corrections[0].old = { request: 'someone-else.json' }; }, a => { a.original.starter = 'ai:changed'; },
    a => { a.answers.selected.make.value.identity = ID('9'); },
  ]) {
    const after = corrected(); change(after);
    const result = await correctOriginalStep(request(), fixture({ after }).deps);
    assert.equal(result.history_verified, false); assert.equal(result.correction_kept, null);
  }
});

test('native correction input and used-definition changes are reported without falsely changing original identity', async () => {
  const after = corrected(); after.files['input.json'] = { identity: ID('7') }; after.files['definition.json'] = { identity: ID('8') };
  const result = await correctOriginalStep(request(), fixture({ after }).deps);
  assert.equal(result.outcome, 'correction-kept'); assert.equal(result.original_identity_preserved, true);
  assert.ok(result.changed_native_files.includes('input.json')); assert.ok(result.changed_native_files.includes('definition.json'));
});

test('the existing because normalization must be proved by the retained correction record', async () => {
  const proposed = { ...answer, because: { request: 'The former request is superseded.' } }, after = corrected();
  after.corrections.corrections[0].because = proposed.because;
  const result = await correctOriginalStep(request(), fixture({ after, bytes: Buffer.from(JSON.stringify(proposed)) }).deps);
  assert.equal(result.outcome, 'correction-kept');
  delete after.corrections.corrections[0].because;
  const unproved = await correctOriginalStep(request(), fixture({ after, bytes: Buffer.from(JSON.stringify(proposed)) }).deps);
  assert.equal(unproved.correction_kept, null);
});

test('the typed adapter rejects arbitrary programs, environment, malformed claim and unsafe JSON numbers', async () => {
  for (const patch of [{ program: '/bin/sh' }, { environment: {} }, { expected_claim: { ...claim(), taken_by: 'ai:other' } },
    { authority_step: 'make' }, { expected_snapshot: 'mutable-head' }, { why: 'two\nlines' }]) assert.throws(() => checkedCorrection({ ...request(), ...patch }));
  for (const bytes of [Buffer.from('{broken'), Buffer.from('{"large":9007199254740993}'), new Uint8Array(4 * 1024 * 1024 + 1), new Uint8Array([0xff])]) {
    const f = fixture({ bytes }); await assert.rejects(correctOriginalStep(request(), f.deps)); assert.equal(attempts(f).length, 0);
  }
});
