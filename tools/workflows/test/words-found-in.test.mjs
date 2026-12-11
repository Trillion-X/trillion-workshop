// Tests for the words-found-in check kind (recipe-check-kinds.json): a text a step answered is a run of consecutive
// words of the text a step before it was handed, whatever its capitals, punctuation or spacing. Run on the Workshop
// runner; the transcript and the clips are made up (the double space and the comma are the ones a real transcript of
// a spoken recording held on Dec 9 2026, where a clip copied with one space was refused by mentioned-in).
import assert from 'node:assert/strict';
import test from 'node:test';

import { checkProblems, checkSteps } from '../read-data/check-bindings.mjs';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';

const heard = "If you're trying to get more power on your forehand, I want you to watch these two swings.  Notice the first movement starting in the hip. That's where we want\nto start getting our energy, which might be pushing from the legs or swinging the arm.";
const rule = { kind: 'words-found-in', says: 'The clip words are words the recording holds', path: ['this', 'clip_text'], in: ['input', 'heard'] };

function run(answer) {
  const judged = checkSteps('choose', [rule]);
  const steps = [{ id: 'choose', kind: 'ask', config: { name: 'anyone', input: { do: 'Choose.' } } }, ...judged.steps, { id: 'after', kind: 'ask', config: { name: 'anyone', input: { do: 'Then this.' } } }];
  const id = 'workflow:sample-words-found';
  return runWorkflow({ definitions: [{ id, name: id, kind: 'workflow', is_active: true, version: 1, steps, edges: [...judged.edges, judged.onwards('after')] }], workflow_id: id, input: { heard }, answers: { choose: answer }, partition: 'person' });
}

test('a rule naming path and in is valid; one without in is refused', () => {
  assert.deepEqual(checkProblems([rule], 'anyone', 'choose', [], undefined, null), []);
  const { in: _in, ...without } = rule;
  assert.equal(checkProblems([without], 'anyone', 'choose', [], undefined, null).length, 1);
});

test('words copied from the transcript hold whatever their spacing, capitals or punctuation', async () => {
  for (const clip_text of [
    "notice the first movement starting in the hip. that's where we want to start getting our energy",
    "NOTICE THE FIRST MOVEMENT STARTING IN THE HIP THAT'S WHERE WE WANT TO START GETTING OUR ENERGY",
    'swings.   Notice the first   movement',
    'I want you to watch these two swings',
  ]) {
    const ran = await run({ clip_text });
    assert.deepEqual(ran.waiting.map(item => item.step_id), ['after'], clip_text);
  }
});

test('a line that was never said, or said in another order, fails the run naming the line', async () => {
  const never = await run({ clip_text: 'Always serve flat to the backhand corner and never bend your knees.' });
  assert.equal(never.status, 'failed');
  assert.match(String(never.error_message), /The clip words are words the recording holds/);
  assert.match(String(never.error_message), /Always serve flat to the backhand corner/);
  const reordered = await run({ clip_text: 'watch these two swings I want you to' });
  assert.equal(reordered.status, 'failed');
});

test('a word skipped inside the clip is not the transcript: the words must run on, one after another', async () => {
  const skipped = await run({ clip_text: 'Notice the first starting in the hip' });
  assert.equal(skipped.status, 'failed');
});
