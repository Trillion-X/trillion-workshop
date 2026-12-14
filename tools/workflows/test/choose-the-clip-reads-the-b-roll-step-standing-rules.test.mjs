// tools/workflows/test/choose-the-clip-reads-the-b-roll-step-standing-rules.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { changeAtPath, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

// workflow:make-short-videos-from-footage choose-the-clip picked B-roll only from the business's own b_roll_rules table, so the
// owner's standing rules for the b-roll step (standing_rule:broll-is-pulled-from-the-visual-index, Dec 13 2026) never reached it.
// The fixture is choose-the-clip and choose-the-clip#again as the row held them on Dec 13 2026.
const today = JSON.parse(readFileSync(new URL('./fixtures/make-short-videos-choose-the-clip-2026-12-13.json', import.meta.url), 'utf8'));
const rule = correction('choose-the-clip-reads-the-b-roll-step-standing-rules');
const fixed = step => {
  const copy = structuredClone(step);
  rule.steps.find(part => part.step === step.id).changes.forEach(change => changeAtPath(copy, change));
  return copy;
};
const texts = step => [step.config.input.do, step.config.context.do];

test("today's steps read only the business's b_roll_rules, never the owner's standing rules for the b-roll step", () => {
  for (const step of today) for (const text of texts(step)) {
    assert.match(text, /b_roll_rules/);
    assert.doesNotMatch(text, /b-roll step/);
  }
});

// The fixture's home folder is replaced (a public repository holds no person's paths), so its hashes are not the row's;
// the record carries the row's own hashes, which the applier compares before it writes.
test('the record names exactly these steps, with reviewed hashes, and each change finds its sentence once', () => {
  assert.equal(rule.recipe, 'workflow:make-short-videos-from-footage');
  assert.deepEqual(rule.steps.map(part => part.step), today.map(step => step.id));
  for (const step of today) {
    const part = rule.steps.find(one => one.step === step.id);
    assert.match(part.original_step_sha256, /^[0-9a-f]{64}$/);
    assert.match(part.corrected_step_sha256, /^[0-9a-f]{64}$/);
    assert.notEqual(hash(fixed(step)), hash(step));
  }
});

test('both steps read the active standing rules whose applies_to names the b-roll step, and keep the business rules', () => {
  for (const step of today.map(fixed)) for (const text of texts(step)) {
    assert.match(text, /kind = 'standing_rule' AND state = 'active' AND facts->>'applies_to' ILIKE '%b-roll step%'/);
    assert.match(text, /b_roll_rules/);
    assert.match(text, /the standing rules still apply/);
    assert.match(text, /only when neither gives a rule/);
  }
});

test("no rule's words are copied into a step: the rule lives once as its rows", () => {
  for (const step of today.map(fixed)) for (const text of texts(step)) {
    assert.doesNotMatch(text, /broll-is-pulled-from-the-visual-index|media_index_vectors|every few seconds/);
  }
});

test('the check, the submit shape and every other key of each step stay as the row held them', () => {
  for (const step of today) {
    const after = fixed(step);
    assert.deepEqual(after.config.input.checks, step.config.input.checks);
    assert.deepEqual(after.config.input.submit, step.config.input.submit);
    assert.deepEqual(after.config.context.checks, step.config.context.checks);
    assert.deepEqual(Object.keys(after.config.context), Object.keys(step.config.context));
  }
});
