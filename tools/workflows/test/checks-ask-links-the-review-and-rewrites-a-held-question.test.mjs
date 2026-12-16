// tools/workflows/test/checks-ask-links-the-review-and-rewrites-a-held-question.test.mjs
// checks#ask names the review screen of the version it rendered as its question's deep link, and asks again while the voice judge or
// the copy review held the question. Known bad (Dec 15 2026): run 1797273027-25976314088000 named no link and failed at check-link;
// run 1797338226-78975553431000 had its question held by the copy review and fell to checks#gate, which refused for want of a ready cut.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { changeAtPath, correctedDefinition, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/make-one-piece-checks-before-piece-id.json', import.meta.url), 'utf8'));
const stepOf = (definition, id) => definition.steps.find(step => step.id === id);
// The fixture's checks#ask predates the json why_it_came_up record; it is brought to the live row's step by that record first.
const before = correctedDefinition(fixture.definition, pinnedTo(fixture.definition, correction('checks-ask-hands-its-failures-as-json'))).definition;
function pinnedTo(definition, record) {
  return { ...record, steps: record.steps.map(part => {
    const step = structuredClone(stepOf(definition, part.step)), original = hash(step);
    part.changes.forEach(change => changeAtPath(step, change));
    return { ...part, original_step_sha256: original, corrected_step_sha256: hash(step) };
  }) };
}
const record = correction('checks-ask-links-the-review-and-rewrites-a-held-question');
const pinned = pinnedTo(before, record);
const after = correctedDefinition(before, pinned).definition;
const ask = stepOf(after, 'checks#ask');
const held = { reason: 'the voice judge held the question; it was not delivered', may_reach: 1 };

test('the record applies once and changes only checks#ask', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  assert.equal(correctedDefinition(after, pinned).changed, false, 'a second apply changes nothing');
  for (const key of ['original_step_sha256', 'corrected_step_sha256']) assert.match(record.steps[0][key], /^[0-9a-f]{64}$/);
  const others = definition => definition.steps.filter(step => step.id !== 'checks#ask');
  assert.deepEqual(others(after), others(before));
  assert.deepEqual(after.edges, before.edges);
  assert.deepEqual(ask.config.inputs.why_it_came_up, stepOf(before, 'checks#ask').config.inputs.why_it_came_up, 'the failures are still handed as JSON');
});

test('it names the review screen of the version checks#version-preview rendered', () => {
  assert.equal(ask.config.inputs.link_pattern, 'trillion-x-pursuits:review-a-version');
  const values = ask.config.inputs.link_values;
  assert.equal(values.resolve_nested_bindings, true);
  assert.deepEqual(values.select.value.ref.select, { key: 'checks#version-preview', from: 'steps', path: 'output.version_preview.ref' });
  assert.deepEqual(values.select.value.piece.select, { key: 'checks#version-preview', from: 'steps', path: 'output.version_preview.piece' });
  const strip = values.select.value.piece.transform[0];
  assert.equal('project_folder:dec04-forehand-inside-out-release'.replace(new RegExp(strip.args.pattern), strip.args.replacement), 'dec04-forehand-inside-out-release');
  assert.ok(after.steps.some(step => step.id === 'checks#version-preview'), 'the step it reads is in the same workflow');
});

test('a held question is asked again, a delivered or answered one is not, at most 3 passes', () => {
  assert.equal(ask.kind, 'loop');
  assert.equal(ask.config.definition_id, 'workflow:answer-a-question-before-it-reaches-the-person');
  assert.equal(ask.config.max_iterations, 3);
  const condition = ask.config.condition;
  assert.deepEqual(condition.select, { from: 'loop', path: 'last_output.reason' });
  const again = output => condition.transform.reduce((value, t) => t.op === 'op:core.equals' ? value === t.args.value : value, output?.reason);
  assert.equal(again(held), true, 'held by the voice judge or the copy review: rewrite the question');
  assert.equal(again({ said: 'sent', sent: true, reason: 'sent', may_reach: 1 }), false, 'delivered');
  assert.equal(again({ reaches_the_person: false, covered_by: {} }), false, 'answered from his rulings');
  assert.equal(again({ sent: false, reason: 'no verified deep link for this ask; the send did not run' }), false, 'no verified link is not rewritten into one');
  assert.equal(Object.hasOwn(ask.config, 'called_from'), false);
});
