import test from 'node:test';
import assert from 'node:assert/strict';
import { resumeOriginalRun } from '../do-work/resume-run.mjs';

const ACTOR = 'ai:actual-successor', RUN = '/sample/original-parent', TASK = 'record:calendar-task:step-wf-sample:audience';
const FILE = '1f:' + 'a'.repeat(64), VALUE = '1f:' + 'b'.repeat(64), SNAPSHOT = '1f:' + 'c'.repeat(64), COMMIT = 'd'.repeat(40);
const ANSWER = { questions: ['Actual held evidence'], count: 5 };
const CLAIM = { taken_by: ACTOR, taken_at: '2026-12-12T08:36:58.927Z', take_request: { key: 'canonical-claim-key', signature: '1f:' + 'e'.repeat(64), taken_at: '2026-12-12T08:36:58.927Z' } };
const request = () => ({ run: RUN, step: 'audience', task_id: TASK, actor: ACTOR, answer_file: FILE, expected_snapshot: SNAPSHOT, expected_host_commit: COMMIT, failed_step: 'audience#keep' });
const okay = value => ({ code: 0, started: true, stdout: JSON.stringify(value), stderr: '' });
function context() {
  return { protocol: 'native-workflow-context/1', read_only: true, run: RUN, folder: RUN, workflow: 'workflow:original-parent', snapshot: SNAPSHOT,
    original: { person: 'person:owner', starter: 'ai:original-maker', started_at: '2026-12-12T08:00:00Z' },
    files: Object.fromEntries(['definition.json', 'input.json', 'started_by.json', 'starter.json', 'person.json', 'started_at.json', 'workshop_tree.json', 'answered_by.json', 'answered_at.json', 'corrections.json'].map((file, i) => [file, { identity: '1f:' + String(i).repeat(64), bytes: 10 }])),
    cancelled: null, status: 'failed', state: { status: 'failed', waiting: [], stale: [], failed: [{ step: 'audience#keep', error: 'missing certifi' }] },
    answers: { selected: { audience: { present: true, answer: ANSWER, value: { identity: VALUE, bytes: 50 }, answered_by: ACTOR, answered_at: '2026-12-12T09:41:38Z' } } },
    task_links: { audience: { task: TASK, native_answer_offer: { task: TASK, by: ACTOR, answer_identity: VALUE.slice(3), claim: CLAIM } } },
  };
}
function fixture({ before = context(), after, authority, command, afterError, showError } = {}) {
  after ??= structuredClone(before);
  if (!command && !afterError && !showError && after.state.status === 'failed') {
    after.state.status = 'paused'; after.state.failed = []; after.state.waiting = [{ step: 'idea', for: 'anyone' }];
  }
  authority ??= { recipe: before.workflow, parents: null, task: TASK, status: 'Done', ...structuredClone(CLAIM) };
  const calls = []; let reads = 0;
  return { calls, deps: {
    readBytes: async () => new TextEncoder().encode(JSON.stringify(ANSWER)),
    readAuthority: async () => authority,
    runHost: async (args, stdin, actor) => {
      calls.push({ args, stdin, actor });
      if (args[0] === 'build-info') return okay({ protocol: 'workflow-host-build/1', built_from: COMMIT });
      if (args[0] === 'context') { if (++reads > 1 && afterError) throw new Error(afterError); return okay(reads === 1 ? before : after); }
      if (args[0] === 'show') { if (showError) throw new Error(showError); return command ?? okay({ status: after.state.status }); }
      throw new Error('unexpected native verb ' + args[0]);
    },
  } };
}
const shows = f => f.calls.filter(call => call.args[0] === 'show');

test('the original top-level failed parent resumes through native show and preserves actual answer, author, claim and original files', async () => {
  const f = fixture(), result = await resumeOriginalRun(request(), f.deps);
  assert.equal(result.outcome, 'original-run-waiting'); assert.equal(result.original_preserved, true); assert.equal(result.accepted_answer_preserved, true);
  assert.deepEqual(shows(f), [{ args: ['show', RUN], stdin: '', actor: ACTOR }]);
  assert.deepEqual(f.calls.map(call => call.args[0]), ['build-info', 'context', 'show', 'context']);
  assert.equal(result.after.waiting[0].step, 'idea');
  assert.equal(f.calls.some(call => call.args[0] === 'answer' || call.args[0] === 'start' || call.args.includes('--apply')), false);
});

test('current native part restrictions refuse standalone parts without inventing a new admission row', async () => {
  const before = context();
  const f = fixture({ before, authority: { recipe: before.workflow, parents: ['workflow:whole-parent'], task: TASK, status: 'Done', ...structuredClone(CLAIM) } });
  await assert.rejects(resumeOriginalRun(request(), f.deps), /standalone parent/); assert.equal(shows(f).length, 0);
});

test('changed snapshot, cancellation, another failed step, stale evidence and an already continued parent never rewalk', async () => {
  for (const change of [
    b => { b.snapshot = FILE; }, b => { b.cancelled = { why: 'stopped' }; },
    b => { b.state.failed = [{ step: 'other' }]; }, b => { b.state.stale = ['audience']; },
    b => { b.state.status = 'paused'; b.state.waiting = [{ step: 'idea', for: 'anyone' }]; },
  ]) { const before = context(); change(before); const f = fixture({ before }); await assert.rejects(resumeOriginalRun(request(), f.deps)); assert.equal(shows(f).length, 0); }
});

test('foreign authorship, missing claim hashes and changed canonical task claims cannot authorize a resume', async () => {
  for (const change of [
    b => { b.answers.selected.audience.answered_by = 'ai:someone-else'; },
    b => { delete b.task_links.audience.native_answer_offer.answer_identity; },
    b => { b.answers.selected.audience.answer = { changed: true }; },
  ]) { const before = context(); change(before); const f = fixture({ before }); await assert.rejects(resumeOriginalRun(request(), f.deps), /not proved/); assert.equal(shows(f).length, 0); }
  for (const patch of [{ status: 'Cancelled' }, { taken_by: 'ai:other' }, { take_request: { ...CLAIM.take_request, signature: 'different' } }]) {
    const f = fixture({ authority: { recipe: context().workflow, parents: null, task: TASK, status: 'Done', ...structuredClone(CLAIM), ...patch } });
    await assert.rejects(resumeOriginalRun(request(), f.deps), /claim witness/); assert.equal(shows(f).length, 0);
  }
});

test('definition or accepted-author history drift after native continuation is incomplete proof', async () => {
  for (const file of ['definition.json', 'input.json', 'answered_by.json']) {
    const before = context(), after = structuredClone(before); after.files[file].identity = FILE;
    const f = fixture({ before, after }); const result = await resumeOriginalRun(request(), f.deps);
    assert.equal(result.outcome, 'original-resume-proof-incomplete');
  }
});

test('a repaired environment can expose another real failure without pretending the parent completed', async () => {
  const f = fixture({ command: okay({ status: 'failed' }) });
  const result = await resumeOriginalRun(request(), f.deps);
  assert.equal(result.outcome, 'original-run-still-failed'); assert.equal(result.accepted_answer_preserved, true);
});

test('an environment refusal is not a started resume, while missing post-call readback remains unknown', async () => {
  let f = fixture({ command: { code: null, started: false, stderr: 'dependency unavailable' } });
  let result = await resumeOriginalRun(request(), f.deps);
  assert.equal(result.resumed, false); assert.equal(result.outcome, 'execution-environment-refused');
  f = fixture({ showError: 'lost acknowledgement', afterError: 'context unavailable' });
  result = await resumeOriginalRun(request(), f.deps);
  assert.equal(result.resumed, true); assert.equal(result.outcome, 'readback-unavailable');
});

test('caller-supplied program, environment, raw answer and replacement run data remain outside the typed surface', async () => {
  for (const key of ['command', 'env', 'PATH', 'python', 'sql_reader', 'source_tree', 'answer', 'starter']) {
    const f = fixture(); await assert.rejects(resumeOriginalRun({ ...request(), [key]: 'unexpected' }, f.deps)); assert.equal(f.calls.length, 0);
  }
});
