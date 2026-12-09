// tools/workflows/test/correct-input-keys-moved-to-context.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';

const step = () => ({ id: 's', kind: 'ask', config: { name: 'tool:t', context: { title: 'T' }, input: { sql: 'select 1', do: 'Says what the step does.' } } });
const definition = () => ({ steps: [step()], edges: [] });
const fixedStep = () => { const s = step(); s.config.context.do = s.config.input.do; delete s.config.input.do; return s; };
const rule = () => ({ step: 's', tool: 'tool:t', input_keys_moved_to_context: ['do'], original_step_sha256: hash(step()), corrected_step_sha256: hash(fixedStep()) });

test('a key the tool refuses moves to the context and nothing else changes', () => {
  const answer = correctedDefinition(definition(), rule());
  assert.equal(answer.changed, true);
  assert.deepEqual(answer.definition.steps[0], fixedStep());
});

test('a corrected step is left alone', () => {
  const answer = correctedDefinition({ steps: [fixedStep()], edges: [] }, rule());
  assert.equal(answer.changed, false);
});

test('a changed step, another tool or a key already in the context is refused', () => {
  const changed = definition(); changed.steps[0].config.input.sql = 'select 2';
  assert.throws(() => correctedDefinition(changed, rule()), /step_changed/);
  assert.throws(() => correctedDefinition(definition(), { ...rule(), tool: 'tool:other' }), /tool_step_contract_changed/);
  const taken = definition(); taken.steps[0].config.context.do = 'x';
  assert.throws(() => correctedDefinition(taken, { ...rule(), original_step_sha256: hash(taken.steps[0]) }), /tool_step_input_changed/);
});
