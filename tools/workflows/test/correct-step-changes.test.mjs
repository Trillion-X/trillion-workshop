// tools/workflows/test/correct-step-changes.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { correctedDefinition, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const ask = () => ({ id: 'a', kind: 'ask', config: { name: 'anyone', input: { do: 'Gate it at stage final. Then review.' }, context: { do: 'Gate it at stage final.' } } });
const writer = () => ({ id: 'w', kind: 'ask', config: { name: 'tool:run-sql-in-my-database', input: { credential_name: { from: 'store' }, sql: 'insert' } } });
const changes = {
  a: [{ path: ['config', 'input', 'do'], text_before: 'stage final.', text_after: 'stage review.' },
      { path: ['config', 'context', 'do'], text_before: 'stage final.', text_after: 'stage review.' },
      { path: ['config', 'input', 'owner'], value_after: { from: 'database' } }],
  w: [{ path: ['config', 'input', 'credential_name'], value_before: { from: 'store' } },
      { path: ['config', 'input', 'database'], value_after: { from: 'database' } }] };
const fixed = {
  a: () => ({ ...ask(), config: { ...ask().config, input: { do: 'Gate it at stage review. Then review.', owner: { from: 'database' } }, context: { do: 'Gate it at stage review.' } } }),
  w: () => ({ ...writer(), config: { ...writer().config, input: { sql: 'insert', database: { from: 'database' } } } }) };
const record = () => ({ steps: [
  { step: 'a', original_step_sha256: hash(ask()), changes: changes.a, corrected_step_sha256: hash(fixed.a()) },
  { step: 'w', original_step_sha256: hash(writer()), changes: changes.w, corrected_step_sha256: hash(fixed.w()) }] });
const definition = () => ({ steps: [ask(), writer(), { id: 'other', kind: 'return' }], edges: [{ from: 'a', to: 'w' }] });

test('each named step gets exactly its reviewed changes and nothing else changes', () => {
  const answer = correctedDefinition(definition(), record());
  assert.equal(answer.changed, true);
  assert.deepEqual(answer.definition, { ...definition(), steps: [fixed.a(), fixed.w(), { id: 'other', kind: 'return' }] });
  assert.equal(correctedDefinition(answer.definition, record()).changed, false, 'a corrected recipe is left alone');
});

test('a text found twice or not at all, a value changed since the review, or a path that is not there is refused', () => {
  const twice = definition(); twice.steps[0].config.input.do = 'stage final. stage final.';
  const cases = [
    [twice, 'change_text_anchor_changed'],
    [(() => { const d = definition(); d.steps[1].config.input.credential_name = { from: 'other' }; return d; })(), 'change_value_changed'],
    [(() => { const d = definition(); d.steps[0].config.input.owner = { from: 'x' }; return d; })(), 'change_value_changed'],
    [(() => { const d = definition(); delete d.steps[1].config.input; return d; })(), 'change_path_missing']];
  for (const [given, why] of cases) {
    const rule = record();
    for (const part of rule.steps) part.original_step_sha256 = hash(given.steps.find(s => s.id === part.step));
    assert.throws(() => correctedDefinition(given, rule), new RegExp(why));
  }
  const changed = definition(); changed.steps[0].config.input.do += ' More.';
  assert.throws(() => correctedDefinition(changed, record()), /step_changed/, 'a step that is not the reviewed original is never overwritten');
});

test('the landed records each name a recipe, a reason and steps with both hashes', () => {
  for (const name of ['checks-name-the-owner-database-and-carry-checks-the-person-answers', 'checks-fix-once-names-the-owner-database-and-carries-checks',
    'person-sees-asks-the-carried-checks']) {
    const rule = correction(name);
    assert.match(rule.recipe, /^workflow:/);
    assert.ok(rule.why.length > 80 && rule.source_key);
    for (const part of rule.steps) {
      assert.match(part.original_step_sha256, /^[0-9a-f]{64}$/);
      assert.match(part.corrected_step_sha256, /^[0-9a-f]{64}$/);
      assert.ok(part.changes.length > 0);
    }
  }
  assert.ok(fs.existsSync(new URL('../corrections/README.md', import.meta.url)));
});
