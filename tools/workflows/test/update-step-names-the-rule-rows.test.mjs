// tools/workflows/test/update-step-names-the-rule-rows.test.mjs
// The correction's update step asks for the rows each copy names, never the rule's pasted words
// (Jibran, Dec 12 2026 about 11:38 PM CST; grade_rule:a-rule-lives-once-as-its-rows).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { correctedDefinition, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const before = () => JSON.parse(fs.readFileSync(new URL('./fixtures/make-a-correction-update-step-before.json', import.meta.url), 'utf8'));
const definitionWith = step => ({ steps: [step], edges: [] });

test('the update step of the live recipe asks for one line naming the rule rows and refuses pasted rule words', () => {
  const rule = correction('update-step-names-the-rule-rows');
  assert.equal(rule.recipe, 'workflow:make-a-correction-hold-everywhere');
  const { changed, definition } = correctedDefinition(definitionWith(before()), rule);
  assert.equal(changed, true);
  const step = definition.steps[0];
  assert.match(step.config.context.do, /one line naming those row ids/);
  assert.match(step.config.context.do, /never paste the rule/);
  const items = step.config.context.submit.properties.updates.items;
  assert.ok(items.required.includes('names_rows'));
  assert.equal(items.properties.names_rows.items.pattern, '^(standing_rule|grade_rule):[a-z0-9-]+$');
  assert.equal(hash(step), rule.steps[0].corrected_step_sha256);
});

test('the step as it was asked only that a reader make the GOOD case, which let the rule be pasted', () => {
  const step = before();
  assert.doesNotMatch(step.config.context.do, /never paste/);
  assert.ok(!step.config.context.submit.properties.updates.items.required.includes('names_rows'));
  assert.equal(hash(step), correction('update-step-names-the-rule-rows').steps[0].original_step_sha256);
});

test('applying the record to the corrected step changes nothing', () => {
  const rule = correction('update-step-names-the-rule-rows');
  const once = correctedDefinition(definitionWith(before()), rule).definition;
  const again = correctedDefinition(once, rule);
  assert.equal(again.changed, false);
});

test('a step changed since the review is refused, never overwritten', () => {
  const rule = correction('update-step-names-the-rule-rows');
  const drifted = before();
  drifted.config.context.do = `${drifted.config.context.do} (edited elsewhere)`;
  assert.throws(() => correctedDefinition(definitionWith(drifted), rule), /step_changed/);
});
