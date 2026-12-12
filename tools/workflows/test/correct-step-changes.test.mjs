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

test('a reviewed text range can be replaced without copying its original contents', () => {
  const original = definition();
  original.steps[0].config.input.do = 'Keep start. Replace the old text. End here. Keep end.';
  const expected = structuredClone(original);
  expected.steps[0].config.input.do = 'Keep start. New text. Keep end.';
  const edit = {
    step: 'a',
    original_step_sha256: hash(original.steps[0]),
    corrected_step_sha256: hash(expected.steps[0]),
    changes: [{
      path: ['config', 'input', 'do'],
      text_before: 'Replace',
      text_through: 'End here.',
      text_after: 'New text.',
    }],
  };
  const rule = { steps: [edit] };
  assert.deepEqual(correctedDefinition(original, rule).definition, expected);
  assert.equal(correctedDefinition(expected, rule).changed, false);
  for (const wrongEnd of ['missing.', 'Keep start.', 'e']) {
    const changed = { ...edit, changes: [{ ...edit.changes[0], text_through: wrongEnd }] };
    assert.throws(() => correctedDefinition(original, { steps: [changed] }), /change_text_end_anchor_changed/);
  }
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
    'person-sees-asks-the-carried-checks', 'speech-says-record-their-model-and-check-it', 'film-checks-the-spoken-output-rules',
    'explainer-2d-checks-the-spoken-output-rules', 'explainer-stickman-checks-the-spoken-output-rules', 'explainer-map-checks-the-spoken-output-rules',
    'explainer-personalised-checks-the-spoken-output-rules', 'content-checks-the-spoken-output-rules', 'tell-and-bring-back-settles-a-task-someone-took', 'tell-and-bring-back-settles-from-its-findings-state',
    'a-cut-is-a-version-in-the-edit-steps', 'review-takes-the-persons-own-words']) {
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

test('a program text inside a list (a step\'s argv) and a step of a workflow the recipe carries in its uses are changed like any other path', () => {
  const program = () => ({ id: 'join', kind: 'ask', config: { name: 'python3', input: { argv: ['-I', '-c', "item = {'engine': first.get('engine'), 'produced_by': first.get('produced_by')}"] } } });
  const fixedProgram = () => ({ ...program(), config: { name: 'python3', input: { argv: ['-I', '-c', "item = {'engine': first.get('engine'), 'voice_model': first.get('voice_model'), 'produced_by': first.get('produced_by')}"] } } });
  const inner = () => ({ id: 'line', kind: 'return', config: { value: { out: 1 } } });
  const fixedInner = () => ({ id: 'line', kind: 'return', config: { value: { out: 1, voice_model: { from: 'line' } } } });
  const given = () => ({ steps: [program()], uses: [{ id: 'workflow:w:one', steps: [inner()] }, { id: 'workflow:w:two', steps: [inner()] }], edges: [] });
  const rule = () => ({ steps: [
    { step: 'join', original_step_sha256: hash(program()), corrected_step_sha256: hash(fixedProgram()),
      changes: [{ path: ['config', 'input', 'argv', '2'], text_before: "'produced_by': first", text_after: "'voice_model': first.get('voice_model'), 'produced_by': first" }] },
    { step: 'line', inside: 'workflow:w:one', original_step_sha256: hash(inner()), corrected_step_sha256: hash(fixedInner()),
      changes: [{ path: ['config', 'value', 'voice_model'], value_after: { from: 'line' } }] }] });
  const answer = correctedDefinition(given(), rule());
  assert.deepEqual(answer.definition, { ...given(), steps: [fixedProgram()], uses: [{ id: 'workflow:w:one', steps: [fixedInner()] }, { id: 'workflow:w:two', steps: [inner()] }] });
  assert.equal(correctedDefinition(answer.definition, rule()).changed, false);
  const refused = [
    [{ ...rule(), steps: [{ ...rule().steps[0], changes: [{ ...rule().steps[0].changes[0], path: ['config', 'input', 'argv', 'length'] }] }] }, /change_path_missing/],
    [{ ...rule(), steps: [{ ...rule().steps[0], changes: [{ ...rule().steps[0].changes[0], path: ['config', 'input', 'argv', '7'] }] }] }, /change_path_missing/],
    [{ ...rule(), steps: [{ ...rule().steps[1], inside: 'workflow:w:none' }] }, /inside_workflow_missing_or_duplicated/]];
  for (const [bad, why] of refused) assert.throws(() => correctedDefinition(given(), bad), why);
});
