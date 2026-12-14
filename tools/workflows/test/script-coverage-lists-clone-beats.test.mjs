// tools/workflows/test/script-coverage-lists-clone-beats.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';

// edit#script-coverage listed only the beats the person says to camera (source to-film). A short whose hook lines are said by the
// owner's voice clone (source voice) got an empty card, so edit#plan-voice-lines made no line (Dec 13 2026). The program is the step as
// its row held it.
const today = JSON.parse(readFileSync(new URL('./fixtures/edit-script-coverage-program-2026-12-13.json', import.meta.url), 'utf8')).program;
const rule = correction('script-coverage-lists-clone-beats');
const corrected = () => {
  const step = { id: 'edit#script-coverage', config: { input: { argv: ['-I', '-c', today], do: rule.steps[0].changes.at(-1).text_before } } };
  rule.steps[0].changes.forEach(change => changeAtPath(step, change));
  return step.config.input.argv[2];
};

const run = (program, beats) => {
  const done = spawnSync('python3', ['-I', '-c', program], {
    input: JSON.stringify({ database: 'owner_for_who_runs_it', beats, points: [], recordings: null, tool: '/nowhere' }),
    encoding: 'utf8', env: { ...process.env, WF_WORKSHOP_PLACE: '' } });
  return { ...done, answer: done.status === 0 ? JSON.parse(done.stdout.trim().split('\n').pop()) : null };
};
const clone = [{ id: 'b1', source: 'voice', words: 'I deliberately try to time my forehand.' },
  { id: 'b2', source: 'voice', words: 'If your forehand already runs on, this is not for you.' },
  { id: 'b3', source: 'filmed-point', words: 'Oh, you didn\'t rise up enough.' }];

test("today's step gives an empty card for a script whose hook lines are clone lines", () => {
  const { answer } = run(today, clone);
  assert.deepEqual(answer.card, []);
  assert.match(answer.skipped, /no to-film lines/);
});

test('every clone beat is a missing card line, in script order, said word for word', () => {
  const { answer, stderr } = run(corrected(), clone);
  assert.ok(answer, stderr);
  assert.deepEqual(answer.card.map(({ line, verdict, say }) => [line, verdict, say]), [
    ['b1', 'missing', 'I deliberately try to time my forehand.'],
    ['b2', 'missing', 'If your forehand already runs on, this is not for you.']]);
  assert.deepEqual(answer.counts, { missing: 2 });
  assert.deepEqual(answer.usable_lines, []);
});

test('a clone beat with no words is no card line, and a script with no clone and no to-film beat has an empty card', () => {
  assert.deepEqual(run(corrected(), [{ id: 'b1', source: 'voice', words: '  ' }]).answer.card, []);
  assert.deepEqual(run(corrected(), [{ id: 'b3', source: 'filmed-point', words: 'x' }]).answer.card, []);
});

test('with to-film beats and no recording matched, the clone lines are still on the card', () => {
  const { answer } = run(corrected(), [...clone, { id: 'b4', source: 'to-film', words: 'Say this to camera.' }]);
  assert.deepEqual(answer.card.map(item => item.line), ['b1', 'b2']);
  assert.match(answer.skipped, /no recording is matched/);
});

test("the step reads its SQL reader and judge from the run's own Workshop, never from a copy kept under the home folder", () => {
  assert.ok(today.includes('/places/'));
  assert.ok(!corrected().includes('/places/'));
  assert.match(corrected(), /WF_WORKSHOP_PLACE/);
});
