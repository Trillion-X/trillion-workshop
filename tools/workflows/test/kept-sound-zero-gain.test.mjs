import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { correctedDefinition, correctedInputSchema, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

// This immutable fixture is the inspected canonical row, not an alternate editable workflow.
const baseline = JSON.parse(readFileSync(new URL('./fixtures/kept-sound-zero-gain-20261212.json', import.meta.url), 'utf8'));
const rule = correction('kept-sound-explicit-zero-gain');
const request = JSON.parse(readFileSync(new URL('../checks/requests/kept-sound-zero-gain-20261212.request.json', import.meta.url), 'utf8'));
const program = definition => definition.steps.find(step => step.id === 'lay').config.input.argv[2];
const fixed = () => correctedDefinition(baseline.definition, rule);
const pythonAdapter = `import ast,json,sys
g=json.load(sys.stdin)
tree=ast.parse(g['program'])
n=next(n for n in ast.walk(tree) if isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id=='s_layers' for t in n.targets))
code=compile(ast.fix_missing_locations(ast.Expression(n.value)),'actual stored lay adapter','eval')
answer=eval(code,{'sounds':g['sounds'],'url':lambda identity:'namespace:'+identity})
print(json.dumps(answer))
`;
const layers = (definition, sounds) => JSON.parse(execFileSync('python3', ['-I', '-c', pythonAdapter], {
  input: JSON.stringify({ program: program(definition), sounds }), encoding: 'utf8', timeout: 10000
}));
const cue = (id, value) => ({ id, identity: `synthetic:${id}`, at_s: 2.625, hit_peak_s: 0.125, ...value });

test('the exact stored adapter keeps explicit zero silent instead of substituting its default', () => {
  const sounds = [cue('zero', { volume: 0 }), cue('float-zero', { volume: 0.0 })];
  const before = layers(baseline.definition, sounds), after = layers(fixed().definition, sounds);
  assert.deepEqual(before.map(row => row.volume), [0.8, 0.8], 'preserve the actual failure the correction fixes');
  assert.deepEqual(after.map(row => row.volume), [0, 0]);
  assert.deepEqual(after.map(({ volume, ...row }) => row), before.map(({ volume, ...row }) => row));
});

test('omitted and null values keep the existing default; nonzero and multiple cues keep gain and timing', () => {
  const sounds = [cue('missing', {}), cue('null', { volume: null }), cue('quarter', { volume: 0.25 }), cue('unity', { volume: 1 })];
  const before = layers(baseline.definition, sounds), after = layers(fixed().definition, sounds);
  assert.deepEqual(after, before);
  assert.deepEqual(after.map(row => row.volume), [0.8, 0.8, 0.25, 1]);
  assert.deepEqual(after.map(row => row.start), [2.5, 2.5, 2.5, 2.5]);
  const mixed = [cue('zero', { volume: 0 }), ...sounds];
  assert.deepEqual(layers(fixed().definition, mixed).slice(1), after);
});

test('the unchanged correction owner changes only the reviewed expression and preserves the whole recipe and schema', () => {
  const before = structuredClone(baseline), corrected = fixed();
  assert.equal(corrected.changed, true);
  const restored = structuredClone(corrected.definition);
  restored.steps.find(step => step.id === 'lay').config.input.argv[2] = program(baseline.definition);
  assert.deepEqual(restored, baseline.definition);
  assert.deepEqual(baseline, before, 'the caller snapshot is not mutated');
  assert.deepEqual(correctedInputSchema(baseline.input_schema, rule), { changed: false, input_schema: baseline.input_schema });
  assert.equal(correctedDefinition(corrected.definition, rule).changed, false);
});

test('the existing whole-step guard refuses a competing adapter edit instead of overwriting it', () => {
  const changed = structuredClone(baseline.definition);
  changed.steps.find(step => step.id === 'lay').config.input.argv[2] += '\n# Another current owner changed this step.\n';
  assert.throws(() => correctedDefinition(changed, rule), /step_changed/);
});

test('the entire original intermediate program keeps the exact explicit-zero timeline without rendering', () => {
  const input = { video: 'synthetic:video', chosen: { sounds: [cue('zero', { volume: 0 })], pictures: [] } };
  const run = definition => JSON.parse(execFileSync('python3', ['-I', '-c', program(definition)], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 10000
  }));
  const before = run(baseline.definition), after = run(fixed().definition);
  assert.deepEqual(after, before);
  assert.equal(after.kept, false);
  assert.equal(after.laid, null);
  assert.equal(after.timeline.sounds[0].volume, 0);
});

test('the source-bound request names the exact rule, whole steps and observed original row', () => {
  const { name, ...rawRule } = rule;
  assert.equal(request.correction_name, name);
  assert.equal(request.rule_sha256, hash(rawRule));
  assert.deepEqual(request.step_hashes, rule.steps.map(row => ({ step: row.step, original: row.original_step_sha256, corrected: row.corrected_step_sha256 })));
  assert.equal(rule.baseline_observation.kept_at, baseline.kept_at);
  assert.equal(rule.baseline_observation.definition_sha256, hash(baseline.definition));
  assert.equal(rule.baseline_observation.input_schema_sha256, hash(baseline.input_schema));
  assert.equal(rule.baseline_observation.source_sha256, hash({ is_sql_null: baseline.source_is_sql_null, value: baseline.source }));
});
