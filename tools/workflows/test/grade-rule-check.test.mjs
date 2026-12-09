// Tests for the grade-rule check kind (recipe-check-kinds.json): a step's check that names a grade_rule row is judged by the
// Workshop's rule judge as a program step the engine runs, with no AI turn: held passes on, a finding refuses the step,
// and a judge that does not answer refuses it too, never a pass. Run on the Workshop runner; the answers are made up.
import assert from 'node:assert/strict';
import test from 'node:test';

import { checkProblems, checkSteps, withCorrections } from '../read-data/check-bindings.mjs';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';

const rule = { kind: 'grade-rule', says: 'The speech this step kept was made by the one voice model', rule: 'grade_rule:one-voice-model-is-ming-tiny-with-sound-tags',
  database_at: ['this', 'rows_in'], scope: ['this', 'kept', '*', 'file'], scope_column: 'file' };
const submit = { type: 'object', properties: { rows_in: { type: 'string' }, kept: { type: 'array', items: { type: 'object', properties: { file: { type: 'string' } } } } } };
const kept = { rows_in: 'speech-db', kept: [{ file: '1f:aa' }, { file: '1f:bb' }] };

function run(report) {
  const judged = checkSteps('keep', [rule]);
  const steps = [{ id: 'keep', kind: 'ask', config: { name: 'anyone', input: { do: 'Keep the clips.' } } }, ...judged.steps,
    { id: 'after', kind: 'ask', config: { name: 'anyone', input: { do: 'Then this.' } } }];
  const id = 'workflow:sample-grade-rule-check';
  return runWorkflow({ definitions: [{ id, name: id, kind: 'workflow', is_active: true, version: 1, steps, edges: [...judged.edges, judged.onwards('after')], uses: judged.uses }],
    workflow_id: id, input: { kept_in: { database: 'rules-db' } }, answers: { keep: kept, 'keep#run-0': report }, partition: 'person' });
}

test('a grade-rule check names one grade_rule row, the database once, and the rows it judges', () => {
  const schemas = { this: submit };
  assert.deepEqual(checkProblems([rule], 'anyone', 'keep', new Set(), undefined, schemas), []);
  const problems = rules => checkProblems(rules, 'anyone', 'keep', new Set(), undefined, schemas).join(' | ');
  assert.match(problems([{ ...rule, rule: 'standing_rule:x' }]), /rule must name one grade_rule row/);
  assert.match(problems([{ ...rule, database_at: undefined }]), /must name the database the rule reads/);
  assert.match(problems([{ ...rule, database: 'speech-db' }]), /names the database twice/);
  assert.match(problems([{ ...rule, scope: undefined }]), /scope is required/);
  assert.match(problems([{ ...rule, scope: ['this', 'held', '*'] }]), /reads "held", which this step does not declare/);
});

test('the judge is a program step between the checked step and its checks, its input filled from the rule', () => {
  const judged = checkSteps('keep', [rule]);
  const ran = judged.steps.find(step => step.id === 'keep#run-0');
  assert.equal(ran.kind, 'ask');
  assert.equal(ran.config.name, 'sh');
  assert.match(ran.config.input.argv[1], /\$WF_WORKSHOP_PLACE\/tools\/page-critic\/do-work\/judge-database-rules\.mjs/);
  const { stdin } = ran.config.input;
  assert.deepEqual(stdin.rules, ['grade_rule:one-voice-model-is-ming-tiny-with-sound-tags']);
  // A shared recipe names no database: the rules are read where the run's workflow row was kept, else through its store.
  assert.deepEqual(stdin.rules_in.transform[0].args.values.map(value => value.select), [{ from: 'input', path: 'kept_in.database' }, { from: 'input', path: 'store' }]);
  assert.deepEqual(stdin.subjects[0].only.values, { $kind: 'binding', values: ['steps', 'keep', 'kept', '*', 'file'], take: 'all' });
  assert.equal(stdin.subjects[0].only.column, 'file');
  assert.deepEqual(judged.edges.filter(edge => edge.from === 'keep' || edge.from === 'keep#run-0').map(edge => [edge.from, edge.to, edge.kind]),
    [['keep', 'keep#run-0', 'always'], ['keep#run-0', 'keep#unjudged-0', 'on_failure'], ['keep#run-0', 'keep#checks', 'always']]);
  assert.equal(judged.steps.find(step => step.id === 'keep#unjudged-0').kind, 'fail');
  assert.equal(checkSteps('keep', [{ ...rule, database_at: undefined, database: 'speech-db', rules_in: 'rules-db' }]).steps[0].config.input.stdin.subjects[0].name, 'speech-db');
});

test('the judge finds nothing: the run goes on', async () => {
  const ran = await run({ held: true, problems: [], findings: [] });
  assert.deepEqual(ran.waiting.map(item => item.step_id), ['after']);
});

test('a finding refuses the step in the finding\'s own words', async () => {
  const ran = await run({ held: false, problems: ['Speech line-2 was made with mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit.'] });
  assert.equal(ran.status, 'failed');
  assert.match(String(ran.error_message), /The speech this step kept was made by the one voice model \(Speech line-2 was made with mlx-community\/Qwen3-TTS/);
});

test('a judge report with no verdict refuses the step, never passes it', async () => {
  const ran = await run({ said: 'nothing judged' });
  assert.equal(ran.status, 'failed');
  assert.equal(ran.waiting.some(item => item.step_id === 'after'), false);
});

test('a refused grade-rule check gets the correction round, and the round is judged by the same program', () => {
  const judged = checkSteps('keep', [rule]);
  const definition = { id: 'workflow:sample', steps: [{ id: 'keep', kind: 'ask', config: { name: 'anyone', input: { do: 'Keep.', submit }, context: { do: 'Keep.', submit, checks: [rule] } } }, ...judged.steps,
    { id: 'after', kind: 'return', config: { value: 1 } }], edges: [...judged.edges, judged.onwards('after')] };
  const { definition: out, subjects } = withCorrections(definition);
  assert.deepEqual(subjects, ['keep']);
  const again = out.steps.find(step => step.id === 'keep#again#run-0');
  assert.deepEqual(again.config.input.stdin.subjects[0].only.values.values, ['steps', 'keep#again', 'kept', '*', 'file']);
  assert.ok(out.edges.some(edge => edge.from === 'keep#again#run-0' && edge.to === 'keep#again#unjudged-0' && edge.kind === 'on_failure'));
});
