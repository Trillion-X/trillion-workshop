// tools/workflows/test/checks-ask-hands-its-failures-as-json.test.mjs
// checks#ask hands the question workflow the failed results as JSON text, never through op:core.to_string, which writes a list as
// "[Array]" (Dec 15 2026: both forehand runs asked read-the-rulings a generic question whose why_it_came_up was "[Array]").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { changeAtPath, correctedDefinition, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/make-one-piece-checks-before-piece-id.json', import.meta.url), 'utf8'));
const stepOf = (definition, id) => definition.steps.find(step => step.id === id);
// The fixture's step bytes differ from the live row's, so the record's changes are pinned to the fixture's step.
const pinnedTo = (definition, record) => ({ ...record, steps: record.steps.map(part => {
  const step = structuredClone(stepOf(definition, part.step)), original = hash(step);
  part.changes.forEach(change => changeAtPath(step, change));
  return { ...part, original_step_sha256: original, corrected_step_sha256: hash(step) };
}) });
const before = fixture.definition;
const record = correction('checks-ask-hands-its-failures-as-json');
const pinned = pinnedTo(before, record);
const after = correctedDefinition(before, pinned).definition;

test('the record applies once and changes only how checks#ask writes why_it_came_up', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  assert.equal(correctedDefinition(before, pinned).changed, true);
  assert.equal(correctedDefinition(after, pinned).changed, false, 'a second apply changes nothing');
  assert.equal(hash(stepOf(before, 'checks#ask')), record.steps[0].original_step_sha256, 'the fixture holds checks#ask as the live row did');
  for (const key of ['original_step_sha256', 'corrected_step_sha256']) assert.match(record.steps[0][key], /^[0-9a-f]{64}$/);
  const others = definition => definition.steps.filter(step => step.id !== 'checks#ask');
  assert.deepEqual(others(after), others(before));
  assert.deepEqual(after.edges, before.edges);
  const why = stepOf(after, 'checks#ask').config.inputs.why_it_came_up;
  assert.deepEqual(why.select, stepOf(before, 'checks#ask').config.inputs.why_it_came_up.select, 'it still reads the failed results');
  assert.deepEqual(why.transform, [{ op: 'op:core.stringify', args: { format: 'json' } }]);
});

test('a step whose transform is no longer to_string is refused, never overwritten', () => {
  const changed = structuredClone(before);
  stepOf(changed, 'checks#ask').config.inputs.why_it_came_up.transform = [{ op: 'op:core.trim' }];
  assert.throws(() => correctedDefinition(changed, pinnedTo(changed, record)), /change_value_changed/);
});
