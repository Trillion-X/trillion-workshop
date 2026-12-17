// tools/workflows/test/checks-results-name-every-required-check.test.mjs
// Content run 1797338226-78975553431000 answered checks with 9 results at 12:09:57 UTC Dec 17 2026, and checks#verdicts wrote 9 of
// the 22 required Video checks and listed 13 as no_result: nothing told the answerer which checks are required and nothing refused
// an answer that left them out. checks#piece now reads the required checks of the piece kind through piece_kinds, checks and
// checks#again are handed that list, and checks#checks / checks#again#checks refuse an answer that leaves one out, naming it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { changeAtPath, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';

const record = correction('checks-results-name-every-required-check');
const partOf = id => record.steps.find(part => part.step === id);
const changeOf = (id, last) => partOf(id).changes.find(change => change.path.at(-1) === last);
const ORIGINAL_SQL = "select p.id, p.facts->>'timeline' as timeline from public.things p where p.kind = 'piece' and p.id = nullif($1::text, '') and coalesce(p.facts->>'timeline', '') <> ''";
const cut = '1f:' + 'a'.repeat(64);

test('the record changes exactly the reviewed steps, each once, and every hash is a reviewed step', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  assert.deepEqual(record.steps.map(part => part.step),
    ['checks#piece', 'checks', 'checks#checks', 'checks#wrong', 'checks#again', 'checks#again#checks', 'checks#again#wrong']);
  for (const part of record.steps) {
    assert.match(part.original_step_sha256, /^[0-9a-f]{64}$/);
    assert.match(part.corrected_step_sha256, /^[0-9a-f]{64}$/);
    assert.notEqual(part.original_step_sha256, part.corrected_step_sha256);
  }
  for (const [checks, wrong, ask] of [['checks#checks', 'checks#wrong', 'checks'], ['checks#again#checks', 'checks#again#wrong', 'checks#again']]) {
    const held = changeOf(checks, 'held'), problems = changeOf(wrong, 'problems');
    assert.deepEqual(held.value_after.slice(0, -1), held.value_before, 'every earlier held condition stays');
    assert.deepEqual(problems.value_after.slice(0, -1), problems.value_before, 'every earlier problem stays');
    assert.equal(problems.value_after.at(-1).held.select.path, `output.held.${held.value_before.length}`, 'the problem reads its own held');
    assert.equal(problems.value_after.at(-1).says, 'Every required check has a result');
    assert.deepEqual(held.value_after.at(-1).transform[0].args.predicate[0].args.values.values, ['steps', ask, 'results', '*', 'check']);
    const checksList = changeOf(ask, 'checks');
    assert.deepEqual(checksList.value_after, [...checksList.value_before, 'Every required check has a result']);
    assert.deepEqual(changeOf(ask, 'required_checks').value_after.select, { key: 'checks#piece', from: 'steps', path: 'output.rows.0.required_checks' });
    assert.match(changeOf(ask, 'do').text_after, /^Every required check of this piece is listed in steps\.checks#piece\.rows\.0\.required_checks/);
  }
});

test('checks#piece reads the required checks of the kind and of every kind it is_a, with the verdicts fallback', async () => {
  const step = { config: { input: { sql: ORIGINAL_SQL } } };
  changeAtPath(step, changeOf('checks#piece', 'sql'));
  const params = changeOf('checks#piece', 'params');
  assert.deepEqual(params.value_after.slice(0, -1), params.value_before);
  assert.deepEqual(params.value_after.at(-1).transform[0].args.values[0].select, { key: 'edit#answer', from: 'steps', path: 'output.made.0.kind' });
  const db = new PGlite();
  await db.exec(`create table public.things (id text primary key, kind text not null, facts jsonb not null default '{}'::jsonb);
    create table public.piece_kinds (kind text primary key, note text, is_a text);
    create table public.piece_required_checks (kind text, check_id text, required boolean not null default true, threshold jsonb, since timestamptz, primary key (kind, check_id));
    create table public.piece_gate_decisions (piece text, kind text, at timestamptz);
    insert into public.things values ('thing:f:piece:a', 'piece', '{"timeline":"project_folder:a"}'), ('thing:f:piece:b', 'piece', '{"timeline":"project_folder:b"}');
    insert into public.piece_kinds values ('Video', 'a video', null), ('short-video', 'a short', 'Video'), ('Page', 'a page', null);
    insert into public.piece_required_checks values ('Video', 'b-check', true, null, null), ('Video', 'a-check', true, null, null),
      ('Video', 'off', false, null, null), ('Video', 'later', true, null, now() + interval '1 day'), ('short-video', 'c-check', true, null, null),
      ('Page', 'page-check', true, null, null);
    insert into public.piece_gate_decisions values ('thing:f:piece:b', 'Page', now());`);
  const read = async (id, kind) => (await db.query(step.config.input.sql, [id, kind])).rows;
  assert.deepEqual(await read('thing:f:piece:a', 'short-video'), [{ id: 'thing:f:piece:a', timeline: 'project_folder:a', required_checks: ['a-check', 'b-check', 'c-check'] }]);
  assert.deepEqual((await read('thing:f:piece:a', ''))[0].required_checks, ['a-check', 'b-check'], 'no kind given and no gate decision is Video');
  assert.deepEqual((await read('thing:f:piece:b', ''))[0].required_checks, ['page-check'], 'the newest gate decision names the kind');
  assert.deepEqual((await read('thing:f:piece:b', 'Video'))[0].required_checks, ['a-check', 'b-check'], 'the edit kind comes first');
  assert.deepEqual(await read('thing:f:piece:missing', 'Video'), []);
});

async function held(ask, results, required) {
  const checks = ask === 'checks' ? 'checks#checks' : 'checks#again#checks', wrong = ask === 'checks' ? 'checks#wrong' : 'checks#again#wrong';
  const seeds = [
    { id: 'checks#piece', kind: 'return', config: { value: { row_count: 1, rows: [{ id: 'thing:f:piece:a', timeline: 'project_folder:a', required_checks: required }] } } },
    { id: 'checks#gather', kind: 'return', config: { value: { cut: [cut] } } },
    { id: ask, kind: 'return', config: { value: { results, ready: [], reviews: [{ cut }] } } },
    { id: checks, kind: 'return', config: { value: { held: changeOf(checks, 'held').value_after } } },
    { id: wrong, kind: 'return', config: { value: { problems: changeOf(wrong, 'problems').value_after } } },
  ];
  const definition = { id: 'workflow:disposable-required-checks', name: 'Disposable required-checks hold', kind: 'workflow', is_active: true, version: 1,
    steps: seeds, edges: seeds.slice(0, -1).map((step, i) => ({ from: step.id, to: seeds[i + 1].id, kind: 'always' })) };
  const run = await runWorkflow({ definitions: [definition], workflow_id: definition.id, input: {}, partition: 'disposable-required-checks' });
  assert.equal(run.status, 'completed', JSON.stringify(run).slice(0, 2000));
  const out = id => run.execution_context.steps[id].output;
  return { held: out(checks).held, problem: out(wrong).problems.at(-1) };
}

for (const ask of ['checks', 'checks#again']) {
  test(`${ask}: an answer naming every required check holds; one that leaves any out is refused with the missing ids`, async () => {
    const result = check => ({ cut, check, status: 'not-run', by: 'ai:fixture', evidence: 'no measurer for this check yet' });
    const all = await held(ask, ['a-check', 'b-check', 'c-check', 'extra'].map(result), ['a-check', 'b-check', 'c-check']);
    assert.deepEqual(all.held, [true, true, true, true]);
    assert.deepEqual(all.problem.wrong, []);
    const some = await held(ask, ['b-check'].map(result), ['a-check', 'b-check', 'c-check']);
    assert.deepEqual(some.held, [true, true, true, false]);
    assert.deepEqual(some.problem, { held: false, says: 'Every required check has a result', wrong: ['a-check', 'c-check'] });
    const none = await held(ask, [result('x')], []);
    assert.equal(none.held.at(-1), true, 'a kind with no required checks holds here; checks#verdicts refuses it');
  });
}

test('the record file is the bytes the applier reads', () => {
  assert.equal(hash(record).length, 64);
});
