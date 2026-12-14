import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkKeptWorkPlace, rowsThroughOwner } from '../do-work/check-kept-work-place.mjs';
import { judgeDatabaseRules } from '../do-work/judge-database-rules.mjs';

const request = { database: 'work_owner', rules_in: 'rules_owner', id: "kept:one'quoted", rules: ['grade_rule:first', 'grade_rule:second'] };
const rules = [{ id: 'first' }, { id: 'second' }];
const report = () => ({ calibration: [{ rubric: 'first' }, { rubric: 'second' }], refused: [], findings: [], verdicts: [], elapsed_ms: 2 });
function fixture({ rows = [{ ids: [request.id] }], ruleRows = [{ rules }], answer = report(), failure } = {}) {
  const calls = [];
  let judged = 0;
  const dependencies = {
    readRows: async (database, sql, params) => {
      calls.push({ database, sql, params });
      if (failure) throw failure;
      return calls.length === 1 ? rows : ruleRows;
    },
    judge: async input => {
      judged++;
      assert.deepEqual(input.rubrics, rules);
      assert.deepEqual(input.subjects, [{ kind: 'database', name: request.database }]);
      assert.equal(input.readRows, dependencies.readRows);
      return answer;
    },
  };
  return { calls, dependencies, get judged() { return judged; } };
}

test('the persisted thing is read with parameters, and active rule facts stay with the existing judge', async () => {
  const f = fixture();
  const actual = await checkKeptWorkPlace(request, f.dependencies);
  assert.deepEqual(actual, { checked: true, things: [request.id], rules: ['first', 'second'], readings: 0, findings: 0, elapsed_ms: 2 });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].database, 'work_owner');
  assert.deepEqual(f.calls[0].params, [request.id]);
  assert.equal(f.calls[0].sql.includes(request.id), false);
  assert.equal(f.calls[1].database, 'rules_owner');
  assert.deepEqual(f.calls[1].params, [request.rules]);
  assert.equal(f.judged, 1);
});

test('no identifier and no recorded source path preserve the existing unchecked outcomes', async () => {
  const noId = fixture();
  const { id, ...withoutId } = request;
  assert.equal((await checkKeptWorkPlace(withoutId, noId.dependencies)).checked, false);
  assert.equal(noId.calls.length, 0);
  const noPath = fixture({ rows: [{ ids: [] }] });
  assert.equal((await checkKeptWorkPlace(request, noPath.dependencies)).checked, false);
  assert.equal(noPath.calls.length, 1);
  assert.equal(noPath.judged, 0);
});

test('an identity selector stays a parameter when no id was kept', async () => {
  const f = fixture();
  const { id, ...withoutId } = request;
  await checkKeptWorkPlace({ ...withoutId, identity: '1f:' + 'a'.repeat(64) }, f.dependencies);
  assert.match(f.calls[0].sql, /WHERE identity = \$1/);
});

test('missing, duplicate or wrong active rule facts cannot turn into a pass', async () => {
  for (const actualRules of [[], [{ id: 'first' }], [{ id: 'first' }, { id: 'first' }], [{ id: 'first' }, { id: 'other' }]]) {
    const f = fixture({ ruleRows: [{ rules: actualRules }] });
    await assert.rejects(checkKeptWorkPlace(request, f.dependencies), /active rules read/);
    assert.equal(f.judged, 0);
  }
});

test('the existing judge owns failed calibration and an undecided rule', async () => {
  const failedCalibration = report();
  failedCalibration.refused.push({ rubric: 'first', why: 'a known bad case passed' });
  await assert.rejects(checkKeptWorkPlace(request, fixture({ answer: failedCalibration }).dependencies), /a rule was not decided/);
  const missingDecision = report();
  missingDecision.calibration.pop();
  await assert.rejects(checkKeptWorkPlace(request, fixture({ answer: missingDecision }).dependencies), /a rule was not decided/);
});

test('a prior render finding does not reject this keep, while a finding for this thing does', async () => {
  const other = report();
  other.findings.push({ rubric: 'first', values: { name: 'older:render' }, says: 'old render was in a source tree' });
  assert.equal((await checkKeptWorkPlace(request, fixture({ answer: other }).dependencies)).checked, true);
  other.findings.push({ rubric: 'second', values: { name: request.id }, says: 'this thing was outside its project' });
  await assert.rejects(checkKeptWorkPlace(request, fixture({ answer: other }).dependencies), /this thing was outside its project/);
});

test('unreadable or malformed SQL and judge answers refuse instead of acknowledging a check', async () => {
  await assert.rejects(checkKeptWorkPlace(request, fixture({ failure: new Error('read unavailable') }).dependencies), /read unavailable/);
  for (const rows of [[], [{}], [{ ids: 'not an array' }], [{ ids: [null] }]]) {
    await assert.rejects(checkKeptWorkPlace(request, fixture({ rows }).dependencies), /kept things/);
  }
  await assert.rejects(checkKeptWorkPlace(request, fixture({ answer: {} }).dependencies), /complete report/);
});

test('the transport invokes only the existing SQL owner and propagates a refusal', async () => {
  const seen = [];
  const readRows = rowsThroughOwner({ run: async (...args) => { seen.push(args); return { rows: [{ n: 1 }] }; } });
  assert.deepEqual(await readRows('owner', 'SELECT $1', ['one']), [{ n: 1 }]);
  assert.deepEqual(seen, [['tool:run-sql-in-my-database', { database: 'owner', sql: 'SELECT $1', params: ['one'], statement_timeout_ms: 120000 }]]);
  await assert.rejects(rowsThroughOwner({ run: async () => { throw new Error('tool authority refused'); } })('owner', 'SELECT 1'), /tool authority refused/);
  await assert.rejects(rowsThroughOwner({ run: async () => ({ error: 'failed' }) })('owner', 'SELECT 1'), /complete rows/);
});

test('callers cannot add an executable, environment or source path', async () => {
  for (const key of ['program', 'argv', 'env', 'source_path', 'computer']) {
    await assert.rejects(checkKeptWorkPlace({ ...request, [key]: 'unexpected' }, fixture().dependencies), /work-place check needs/);
  }
});

test('the existing database judge and the two canonical rule facts keep their actual measured pass and refusal', async () => {
  const held = JSON.parse(readFileSync(new URL('./fixtures/active-work-place-rules.json', import.meta.url)));
  const input = { ...request, rules: held.map(row => row.id) };
  for (const under_tool_source of [false, true]) {
    const readRows = async (database, sql) => {
      if (sql.includes('jsonb_agg(id)')) return [{ ids: [input.id] }];
      if (sql.includes('jsonb_agg(facts)')) return [{ rules: held.map(row => row.facts) }];
      assert.equal(database, input.database);
      assert.ok(held.some(row => row.facts.reads.sql === sql));
      return [{ name: input.id, source_path: 'existing measured path', under_tool_source, outside_any_project: false }];
    };
    const check = checkKeptWorkPlace(input, { readRows, judge: judgeDatabaseRules });
    if (under_tool_source) await assert.rejects(check, /inside a tool source repository/);
    else {
      const result = await check;
      assert.equal(result.checked, true);
      assert.equal(result.readings, 2);
    }
  }
});

test('the original guarded correction changes only the named check and rejects a newer step', async () => {
  const { correctedDefinition } = await import('../../workflows/do-work/correct-checks-read-bindings.mjs');
  const before = JSON.parse(readFileSync(new URL('./fixtures/current-check-work-place.json', import.meta.url)));
  const after = JSON.parse(readFileSync(new URL('./fixtures/proposed-check-work-place.json', import.meta.url)));
  const rule = JSON.parse(readFileSync(new URL('../../workflows/corrections/keep-work-place-uses-registered-owners.json', import.meta.url)));
  const original = { id: 'workflow:keep-a-thing', steps: [{ id: 'keep', kind: 'ask', config: { input: { original: 'persisted keep' } } }, before], edges: [{ from: 'keep', to: 'check-work-place' }] };
  const result = correctedDefinition(original, rule);
  assert.equal(result.changed, true);
  assert.deepEqual(result.definition.steps, [original.steps[0], after]);
  assert.deepEqual(result.definition.edges, original.edges);
  assert.deepEqual(original.steps[1], before);
  assert.equal(correctedDefinition(result.definition, rule).changed, false);
  const newer = structuredClone(original);
  newer.steps[1].config.context.title += ' newer owner change';
  assert.throws(() => correctedDefinition(newer, rule), /step_changed/);
});
