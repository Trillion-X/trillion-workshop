// Tests for corrections/edit-reads-the-formats-style-row.json (the person, Dec 10 2026: "this is not a skill issue, its a style
// instruction issue. we dont have anything that is saying what style to do at all"). The record's own edit#layers, its
// compiled #checks/#wrong steps and the edge into edit#style run on the Workshop runner, with the steps around them made up:
// a layer the format's style row sets that names no entry is refused, a name the row does not hold is refused, an answer
// that names each entry passes, and a format with no style row reads no rows and passes as before.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';
import { correctedDefinition } from '../do-work/correct-checks-read-bindings.mjs';

const record = JSON.parse(readFileSync(new URL('../corrections/edit-reads-the-formats-style-row.json', import.meta.url), 'utf8'));
const part = id => record.steps.find(p => p.step === id && !p.edges_changed);

// The live steps the record names, rebuilt from the record alone: edit#layers is checked against its two covers rules and the
// two new ones, so the record's corrected hashes are recomputed by correctedDefinition on a shell that holds the corrected steps.
const layersChanges = part('edit#layers').changes;
const rule = says => layersChanges.find(c => c.value_after?.says === says)?.value_after;
const newRules = [rule("Every layer the format's style row sets names the entry it followed"), rule("Each layer names only an entry of the format's style row")];

function definition(styleRows) {
  const held = id => part(id).changes.map(c => c.value_after);
  const steps = [
    { id: 'edit#layer-order', kind: 'return', config: { value: { rows: [{ position: 1, layer: 'speech' }, { position: 2, layer: 'colour' }] } } },
    { id: 'edit#style', kind: 'return', config: { value: { rows: styleRows } } },
    { id: 'edit#layers', kind: 'ask', config: { name: 'anyone', input: { do: 'Decide every layer.' }, context: { step_id: 'edit#layers', checks: newRules } } },
    { id: 'edit#layers#checks', kind: 'return', config: { value: { held: held('edit#layers#checks') } } },
    { id: 'edit#layers#wrong', kind: 'return', config: { value: { problems: held('edit#layers#wrong').map(p => ({ ...p, held: { ...p.held, select: { ...p.held.select, path: p.held.select.path.replace(/\.\d+$/, m => `.${Number(m.slice(1)) - 2}`) } } })) } } },
    { id: 'edit#layers#refused', kind: 'fail', config: { error: 'refused' } },
    { id: 'edit#layers#keep', kind: 'return', config: { value: { kept: true } } },
  ];
  const edges = [
    { from: 'edit#layer-order', to: 'edit#style', kind: 'always' },
    { from: 'edit#style', to: 'edit#layers', kind: 'always' },
    { from: 'edit#layers', to: 'edit#layers#checks', kind: 'always' },
    { from: 'edit#layers#checks', to: 'edit#layers#wrong', kind: 'on_result', config: { $kind: 'binding', select: { from: 'input', path: 'output.held' }, transform: [{ op: 'op:core.array_contains', args: { value: false } }] } },
    { from: 'edit#layers#wrong', to: 'edit#layers#refused', kind: 'always' },
    { from: 'edit#layers#checks', to: 'edit#layers#keep', kind: 'on_result', config: { $kind: 'binding', select: { from: 'input', path: 'output.held' }, transform: [{ op: 'op:core.array_contains', args: { value: false } }, { op: 'op:core.not' }] } },
  ];
  return [{ id: 'w:edit', name: 'w:edit', kind: 'workflow', is_active: true, version: 1, steps, edges }];
}
const style = [{ layer: 'colour', id: 'layer_plan:format:short-form:colour', follow: [] }, { layer: 'speech', id: 'layer_plan:format:short-form:speech', follow: [] }];
const decided = (speech, colour) => ({ layers: [{ layer: 'speech', decisions: [], ...(speech ? { style: speech } : {}) }, { layer: 'colour', decisions: [], ...(colour ? { style: colour } : {}) }] });
const run = (rows, answer) => runWorkflow({ definitions: definition(rows), workflow_id: 'w:edit', input: {}, answers: { 'edit#layers': answer }, partition: 'person' });

test('an answer that names the style entry of every layer the row sets passes', async () => {
  const ran = await run(style, decided(style[1].id, style[0].id));
  assert.equal(ran.status, 'completed', JSON.stringify(ran.error_message));
});

test('a layer the style row sets that names no entry is refused', async () => {
  const ran = await run(style, decided(style[1].id, null));
  assert.equal(ran.status, 'failed');
});

test('a name the style row does not hold is refused', async () => {
  const ran = await run(style, decided(style[1].id, 'layer_plan:format:short-form:invented'));
  assert.equal(ran.status, 'failed');
});

test('a format with no style row reads no rows and an answer naming none passes as before', async () => {
  const ran = await run([], decided(null, null));
  assert.equal(ran.status, 'completed', JSON.stringify(ran.error_message));
});

test('the record adds edit#style before edit#layers once, and a second apply changes nothing', () => {
  const added = record.steps.find(p => p.added_step).added_step;
  assert.equal(added.id, 'edit#style');
  assert.equal(added.config.name, 'tool:run-sql-in-my-database');
  assert.match(added.config.input.sql, /reference->'layer_plan'->'layers'/);
  const edges = record.steps.find(p => p.edges_changed).edges_changed;
  assert.ok(edges.some(e => e.before?.from === 'edit#layer-order' && e.after?.to === 'edit#style'));
  assert.ok(edges.some(e => !e.before && e.after.from === 'edit#style' && e.after.to === 'edit#layers'));
  const shell = { steps: [], edges: [{ from: 'edit#layer-order', to: 'edit#layers', kind: 'always' }] };
  const only = { ...record, steps: record.steps.filter(p => p.added_step || p.edges_changed) };
  const once = correctedDefinition(shell, only);
  assert.equal(once.changed, true);
  assert.equal(correctedDefinition(once.definition, only).changed, false);
});
