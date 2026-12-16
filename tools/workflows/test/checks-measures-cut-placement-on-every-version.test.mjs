// tools/workflows/test/checks-measures-cut-placement-on-every-version.test.mjs
// Versions are made by operations on a recipe, which never run the cutter's cut-placement, and the checks step never asked for
// it, so no verdict could say a version has a blip from another shot, a movement cut part-way and restarted, or a short A-B-A
// insert (the person, Dec 9 2026). This record asks both checks rounds (checks and checks#again) to measure cut-placement on the
// version preview with its edit, so checks#verdicts writes a verdict for the required Video check cut-placement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { correction, changeAtPath } from '../do-work/correct-checks-read-bindings.mjs';

const record = correction('checks-measures-cut-placement-on-every-version');
const LIST = [
  '- every-element-cites-why-it-is-there: list every element (each overlay, mark, caption layer and spine segment). passed when each has a why that cites a row id; failed, naming the elements, when any has none.',
  "Each result's evidence says what was run or read and what it showed.",
  '- sound-and-picture-from-kept-assets: read the sound_and_picture answer.'].join('\n');

test('both checks rounds of make-one-piece-checks ask for cut-placement, with the same words', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  assert.deepEqual(record.steps.map(s => s.step), ['checks', 'checks#again']);
  const [first, again] = record.steps.map(s => s.changes);
  assert.deepEqual(first, again);
  assert.equal(first.length, 1);
  assert.deepEqual(first[0].path, ['config', 'input', 'do']);
  for (const s of record.steps) {
    assert.match(s.original_step_sha256, /^[0-9a-f]{64}$/);
    assert.match(s.corrected_step_sha256, /^[0-9a-f]{64}$/, 'the corrector reads the step back against its corrected hash');
    assert.notEqual(s.corrected_step_sha256, s.original_step_sha256);
  }
});

test('applied to the list as it stood, cut-placement is one more required result, measured by the render check', () => {
  const held = { config: { input: { do: LIST } } };
  changeAtPath(held, record.steps[0].changes[0]);
  const after = held.config.input.do;
  const lines = after.split('\n');
  const at = lines.findIndex(l => l.startsWith('- cut-placement'));
  assert.equal(lines.filter(l => l.startsWith('- cut-placement')).length, 1);
  assert.ok(lines[at - 1].startsWith('- every-element-cites-why-it-is-there'), 'it follows the last judged check');
  assert.equal(lines[at + 1], "Each result's evidence says what was run or read and what it showed.");
  assert.match(lines[at], /run tool:check-a-rendered-video with only the check cut-placement on the version preview/);
  assert.match(lines[at], /--edit/);
  assert.match(lines[at], /by tool:check-a-rendered-video/);
  assert.match(lines[at], /not-run, with the reason, when the version has no edit to read/);
  assert.ok(after.endsWith('- sound-and-picture-from-kept-assets: read the sound_and_picture answer.'), 'nothing after it changes');
  assert.equal(after.replace(lines[at] + '\n', ''), LIST, 'only the one line is added');
});

test('a list already corrected is refused rather than given a second line', () => {
  const held = { config: { input: { do: LIST } } };
  changeAtPath(held, record.steps[0].changes[0]);
  assert.throws(() => changeAtPath(held, record.steps[0].changes[0]));
});
