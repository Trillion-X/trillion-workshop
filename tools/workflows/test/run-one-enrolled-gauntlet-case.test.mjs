import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const definition = JSON.parse(readFileSync(new URL('./fixtures/run-one-enrolled-gauntlet-case.json', import.meta.url)));
const recipe = JSON.parse(readFileSync(new URL('../recipes/run-one-drawn-gauntlet-case.json', import.meta.url))).records[0].payload;
const nativeWorkflow = process.env.GAUNTLET_TEST_WF;
const nativeDatabase = process.env.GAUNTLET_TEST_DATABASE;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// The verifier owns this enrollment. The drawn row never supplies it.
const enrollments = new Map([
  [1, { method: 'tools:list', input: { tool: 'tool:evaluate-a-formula' } }],
  [2, { method: 'tools:read', input: {} }],
  [3, { method: 'tools:read', input: { workflow_run: 'fixture-missing-dynamic-interface-gauntlet-case' } }],
]);

function enrolledRun(row) {
  assert.ok(isObject(row.call), 'a case must carry a call object');
  const call = Object.hasOwn(row.call, 'method') ? row.call : { method: 'tools:list', input: row.call };
  assert.ok(isObject(call.input), 'a named call must carry an input object');
  const enrolled = enrollments.get(row.k);
  assert.ok(enrolled, 'the case is not enrolled');
  assert.deepEqual(call, enrolled, 'the case differs from its enrolled method or input');
  return { input: { definition, input: { call: enrolled } } };
}

const legacy = { k: 1, call: { tool: 'tool:evaluate-a-formula' }, drawn_by: 'formula-fixture' };
const named = { k: 2, call: { method: 'tools:read', input: {} }, drawn_by: 'formula-fixture' };
const refused = {
  k: 3,
  call: { method: 'tools:read', input: { workflow_run: 'fixture-missing-dynamic-interface-gauntlet-case' } },
  drawn_by: 'formula-fixture',
};

test('legacy calls retain their list meaning and named calls keep their exact method and input', () => {
  assert.deepEqual(enrolledRun(legacy).input.input.call, { method: 'tools:list', input: legacy.call });
  assert.deepEqual(enrolledRun(named).input.input.call, named.call);
  assert.equal(definition.wakes, undefined);
  assert.equal(definition.records, undefined);
});

test('row claims and malformed or changed calls cannot supply enrollment', () => {
  assert.throws(() => enrolledRun({ ...named, k: 4, enrolled: true }), /not enrolled/);
  assert.throws(() => enrolledRun({ ...named, call: { method: 'tools:read' } }), /input object/);
  assert.throws(() => enrolledRun({ ...named, call: { ...named.call, input: { fact: 'another-fixture' } } }), /differs/);
  assert.throws(() => enrolledRun({ ...legacy, call: named.call }), /differs/);
  assert.throws(() => enrolledRun({ ...named, call: { ...named.call, address: 'https://example.com' } }), /differs/);
});

function walkDefinition(request) {
  const run = spawnSync(nativeWorkflow, ['woken'], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    timeout: 90000,
  });
  if (run.error) throw run.error;
  const { result, error } = JSON.parse(run.stdout);
  assert.ok(result, error ?? 'The native workflow did not return a result');
  assert.equal(run.status, result.status === 'failed' ? 1 : 0);
  return result;
}

function walk(row) {
  const result = walkDefinition(enrolledRun(row));
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.waiting, []);
  return result.steps;
}

test('native workflow returns real answers for a legacy list and a different named read', { skip: !nativeWorkflow }, () => {
  const list = walk(legacy);
  assert.equal(list.answer.output.answered.id, legacy.call.tool);
  assert.equal(list.refusal.status, 'skipped');

  const read = walk(named);
  assert.ok(Array.isArray(read.answer.output.answered.sessions));
  assert.equal(read.refusal.status, 'skipped');
});

test('native workflow preserves the actual named read refusal as an answer', { skip: !nativeWorkflow }, () => {
  const run = walk(refused);
  assert.equal(run.call.status, 'failed');
  assert.equal(run.answer.status, 'skipped');
  assert.match(run.refusal.output.answered.error, /ask:tools:read.*No session of this account has this request key/s);
});

test('the standing condition admits legacy cases, while the named branch depends on enrollment input', () => {
  const condition = recipe.fires_when[0];
  assert.deepEqual(condition.condition.fields.find(field => field.id === 'named_method')?.path, ['after', 'call', 'method']);
  assert.ok(condition.condition.tree.rules.some(rule => rule.field === 'named_method' && rule.operator === 'is_empty'));
  const operation = recipe.definition.steps.find(step => step.id === 'call-enrolled-case');
  assert.equal(operation.config.name.select.path, 'enrollment.case.call.method');
  assert.equal(operation.config.input.select.path, 'enrollment.case.call.input');
});

function walkEnrolled(row, { wrongCase = false, wrongSource = false } = {}) {
  const source = { where: nativeDatabase, place: 'gauntlet_fixture_cases', change: 'added' };
  const fact = { ...source, place: wrongSource ? 'other_cases' : source.place, key: 'fixture-key' };
  const expected = { k: row.k, call: row.call };
  const readCase = wrongCase ? { ...expected, call: { method: 'tools:list', input: {} } } : expected;
  // These statements only echo fixture values. The real workflow supplies its owner's read and keep statements.
  const quoted = JSON.stringify(readCase).replaceAll("'", "''");
  const enrollment = {
    source,
    case: expected,
    credential_name: nativeDatabase,
    read_case_sql: `SELECT '${quoted}'::jsonb AS case WHERE $1::text = 'fixture-key'`,
    keep_result_sql: 'SELECT $1::text AS key, $2::integer AS k, $3::jsonb AS answer',
  };
  return walkDefinition({ input: { definition: recipe.definition, input: { enrollment, fact } } });
}

test('the production definition runs the exact enrolled read and routes its answer or refusal to the keeper', { skip: !nativeWorkflow || !nativeDatabase }, () => {
  const good = walkEnrolled(named);
  assert.equal(good.status, 'completed');
  const kept = good.steps['keep-enrolled-answer'].output.rows[0];
  assert.equal(kept.k, named.k);
  assert.ok(Array.isArray(kept.answer.sessions));
  assert.equal(good.steps.list.status, 'skipped');

  const denied = walkEnrolled(refused);
  assert.equal(denied.status, 'completed');
  assert.equal(denied.steps['call-enrolled-case'].status, 'failed');
  assert.match(denied.steps['keep-enrolled-refusal'].output.rows[0].answer.error, /No session of this account has this request key/s);
});

test('the production definition refuses changed case data and the wrong source before dispatch', { skip: !nativeWorkflow || !nativeDatabase }, () => {
  for (const scenario of [{ wrongCase: true }, { wrongSource: true }]) {
    const result = walkEnrolled(named, scenario);
    assert.equal(result.status, 'failed');
    assert.equal(result.steps['refuse-unmatched-case'].status, 'failed');
    assert.equal(result.steps['call-enrolled-case'].status, 'skipped');
    assert.equal(result.steps['read-enrolled-case'].status, scenario.wrongSource ? 'skipped' : 'completed');
  }
});
