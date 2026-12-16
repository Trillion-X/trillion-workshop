// tools/workflows/test/a-screen-job-may-name-the-address-to-open.test.mjs
// workflow:do-a-thing-on-the-macs-screen, step say-the-thing: the answer may carry the http or https address to open (url), as
// tool:click-on-this-macs-screen takes it with action open. The record is the reviewed source of a field first added to the
// stored row by a direct UPDATE: applied to the step without the field it gives the step as stored, applied to the stored step it
// changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';

const record = JSON.parse(fs.readFileSync(new URL('../corrections/a-screen-job-may-name-the-address-to-open.json', import.meta.url), 'utf8'));
const { step: id, changes } = record.steps[0];
const [change] = changes;
const without = () => ({
  id: 'say-the-thing', kind: 'ask',
  config: { name: 'anyone', input: { submit: { type: 'object', required: ['app', 'action', 'target', 'done_looks_like'], properties: { app: { type: 'string', minLength: 1 } }, additionalProperties: false } } },
});

test('the record names the one field it adds, and its text says what the tool does with it', () => {
  assert.equal(record.recipe, 'workflow:do-a-thing-on-the-macs-screen');
  assert.equal(id, 'say-the-thing');
  assert.equal(changes.length, 1);
  assert.deepEqual(change.path, ['config', 'input', 'submit', 'properties', 'url']);
  assert.equal(change.value_after.type, 'string');
  assert.match(change.value_after.description, /action open.*http or https address/);
});

test('the field is optional: the step still requires only the app, the action, the target and what done looks like', () => {
  const definition = { steps: [{ ...without(), config: { ...without().config, input: { submit: { ...without().config.input.submit, properties: { ...without().config.input.submit.properties } } } } }], edges: [] };
  const fixed = correctedDefinition(definition, { steps: [{ ...record.steps[0], original_step_sha256: hash(definition.steps[0]), corrected_step_sha256: hash({ ...definition.steps[0], config: { ...definition.steps[0].config, input: { submit: { ...definition.steps[0].config.input.submit, properties: { ...definition.steps[0].config.input.submit.properties, url: change.value_after } } } } }) }] });
  const submit = fixed.definition.steps[0].config.input.submit;
  assert.equal(fixed.changed, true);
  assert.deepEqual(submit.properties.url, change.value_after);
  assert.deepEqual(submit.required, ['app', 'action', 'target', 'done_looks_like']);
});

test('a second application changes nothing', () => {
  const definition = { steps: [without()], edges: [] };
  definition.steps[0].config.input.submit.properties.url = structuredClone(change.value_after);
  const rule = { steps: [{ ...record.steps[0], corrected_step_sha256: hash(definition.steps[0]) }] };
  assert.equal(correctedDefinition(definition, rule).changed, false);
});
