// Tests for corrections/sound-effects-are-a-ceiling-not-a-quota.json and edit-lays-sound-effects-on-payoffs-up-to-four.json
// (team-lead, Dec 11 2026 3:4x PM CST): "two to four sound effects on payoffs" is a ceiling and a target, never a quota. A cut
// with no payoff carries no effect and passes when the beat declines sound_effects with a measured reason; more than four fails;
// an effect off a measured payoff fails. The three calibration cases are the versions the correction was measured on.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = name => JSON.parse(readFileSync(new URL(`../corrections/${name}.json`, import.meta.url), 'utf8'));
const checks = read('sound-effects-are-a-ceiling-not-a-quota');
const edit = read('edit-lays-sound-effects-on-payoffs-up-to-four');

test('both checks steps lose the two-effect minimum and keep the four-effect ceiling, the payoff rule and the measured decline', () => {
  assert.deepEqual(checks.steps.map(part => part.step), ['checks', 'checks#again']);
  for (const part of checks.steps) {
    const [change] = part.changes;
    assert.match(change.text_before, /fewer than two or more than four sound effects/);
    assert.doesNotMatch(change.text_after, /fewer than two/);
    assert.match(change.text_after, /more than four sound effects/);
    assert.match(change.text_after, /measured payoff/);
    assert.match(change.text_after, /declined with a measured reason/);
    assert.match(change.text_after, /never a quota/);
  }
});

test('the layer step of the edit asks for effects on payoffs only, at most four, and none with a measured decline when no payoff exists', () => {
  assert.deepEqual(edit.steps.map(part => [part.inside, part.step]), [['workflow:make-one-piece-edit:decide-one-layer', 'decide']]);
  const [change] = edit.steps[0].changes;
  assert.match(change.text_before, /two to four sound effects/);
  assert.doesNotMatch(change.text_after, /two to four/);
  assert.match(change.text_after, /at most four/);
  assert.match(change.text_after, /carries none and declines sound_effects/);
});

// The rule as the record words it, applied to the calibration cases' own answers (read Dec 11 2026 from their edit runs).
const holds = ({ effects, beats }) => {
  if (effects.length > 4) return 'more than four';
  if (effects.some(effect => !effect.on_measured_payoff)) return 'an effect off a payoff';
  if (beats.some(beat => beat.use === 'declined' && !beat.measured)) return 'a decline with no measured reason';
  return 'passes';
};

test('the calibration cases: arm-start and inside-out with no effect pass, Part 3 with two on contacts passes, five or one off a payoff fail', () => {
  const armStart = { effects: [], beats: [{ use: 'declined', measured: '16 frames of the head picture from 0 to 10.9 s: no ball is hit' }] };
  const insideOut = { effects: [], beats: [{ use: 'declined', measured: 'find-action-moments on the sound alone of C0224: the 8 strongest sharp sounds are his words; no ball is struck' }, { use: 'declined', measured: 'the measured sharp sound at 16.60 s is the word difference' }] };
  const part3 = { effects: [{ at_s: 30.072, on_measured_payoff: true }, { at_s: 39.685, on_measured_payoff: true }], beats: [{ use: 'declined', measured: 'no payoff in the explanation' }, { use: 'used' }, { use: 'declined', measured: 'his voice alone' }] };
  assert.equal(holds(armStart), 'passes');
  assert.equal(holds(insideOut), 'passes');
  assert.equal(holds(part3), 'passes');
  assert.equal(holds({ effects: Array.from({ length: 5 }, () => ({ on_measured_payoff: true })), beats: [] }), 'more than four');
  assert.equal(holds({ effects: [{ on_measured_payoff: false }], beats: [] }), 'an effect off a payoff');
  assert.equal(holds({ effects: [], beats: [{ use: 'declined' }] }), 'a decline with no measured reason');
});
