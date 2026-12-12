import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hash } from '../do-work/correct-checks-read-bindings.mjs';
import { admittedSource, checkedRequest, CLAIM_GUARD, requestInSource, runCorrection } from '../do-work/correct-a-stored-step-on-this-computer.mjs';

const source = { commit: 'a'.repeat(40), files: [] };
function fixture(options = {}) {
  const step = { id: 'asked', kind: 'ask', config: { input: { do: 'Read the old operation.' } } };
  const fixed = structuredClone(step); fixed.config.input.do = 'Read the current operation.';
  const raw = { version: 1, recipe: 'workflow:fixture', source_key: 'fixture_correction', why: 'This fixture corrects only one existing instruction.',
    steps: [{ step: 'asked', original_step_sha256: hash(step), corrected_step_sha256: hash(fixed), changes: [{ path: ['config', 'input', 'do'], text_before: 'old', text_after: 'current' }] }] };
  const rule = { ...raw, name: 'fixture' };
  const request = { database: 'fixture', by: 'ai:actual', task_id: 'record:calendar-task:original', taken_at: '2026-12-12T20:00:00Z', claim_key: 'exact-current-claim', correction_name: 'fixture', rule_sha256: hash(raw), step_hashes: [{ step: 'asked', original: hash(step), corrected: hash(fixed) }] };
  let row = { recipe: 'workflow:fixture', definition: { steps: [step, { id: 'other', kind: 'return', config: { value: 'preserved' } }], edges: [] }, input_schema: { type: 'object' }, source: { original: 'preserved' }, source_is_sql_null: false };
  const calls = [];
  let writes = 0;
  const ask = transaction => {
    calls.push(structuredClone(transaction));
    assert.equal(transaction.database, request.database);
    assert.equal(transaction.then, 'commit');
    assert.equal(transaction.statements.length, 2);
    assert.deepEqual(transaction.statements[0], { sql: CLAIM_GUARD, params: [request.task_id, request.by, request.taken_at, request.claim_key] });
    const owner = transaction.statements[1];
    const changing = owner.sql.startsWith('update public.workflow_recipes ');
    if (options.noClaim || (options.loseClaimBeforeWrite && changing)) return { error: 'claim guard refused', result: { statements: [{ statement: 0, error: 'division by zero' }] } };
    let rows;
    if (changing) {
      if (options.concurrentChange) row.definition.steps[1].config.value = 'newer independent work';
      const [definition, nextSource, recipe, previous, previousSource, schema, previousSchema] = owner.params;
      const matches = recipe === row.recipe && previous === JSON.stringify(row.definition) && previousSource === JSON.stringify(row.source) && previousSchema === JSON.stringify(row.input_schema);
      if (!matches) rows = [];
      else { row = { ...row, definition: JSON.parse(definition), source: JSON.parse(nextSource), input_schema: schema === null ? row.input_schema : JSON.parse(schema) }; writes++; rows = [{ recipe }]; }
    } else { assert.match(owner.sql, /^select recipe,definition,input_schema,source/); rows = [structuredClone(row)]; }
    return { result: { statements: [{ statement: 0, rows: [{ verified_claim: 1 }] }, { statement: 1, rows }] } };
  };
  return { request, rule, calls, ask, current: () => structuredClone(row), writes: () => writes, deps: { source, ask, loadRule: () => rule } };
}

test('inspection checks the exact reviewed source, rule, current claim and target without asking for a write', async () => {
  const f = fixture(); const before = f.current();
  const result = await runCorrection('inspect', f.request, f.deps);
  assert.equal(result.read_only, true); assert.equal(result.mutation_attempted, false); assert.equal(result.change_needed, true);
  assert.equal(f.writes(), 0); assert.deepEqual(f.current(), before);
  assert.equal(f.calls.length, 1); assert.match(f.calls[0].statements[1].sql, /^select /);
});

test('explicit apply delegates the unchanged full-row CAS, preserves other content and source, and reads back', async () => {
  const f = fixture(); const before = f.current();
  const result = await runCorrection('apply', f.request, f.deps);
  assert.equal(result.mode, 'apply'); assert.equal(result.applied.changed, true); assert.equal(result.read_back, true); assert.equal(f.writes(), 1);
  assert.deepEqual(f.current().definition.steps[1], before.definition.steps[1]);
  assert.deepEqual(f.current().input_schema, before.input_schema); assert.equal(f.current().source.original, 'preserved');
  const update = f.calls.find(call => call.statements[1].sql.startsWith('update ')).statements[1];
  assert.match(update.sql, /definition=\$4::jsonb and input_schema is not distinct from \$7::jsonb and source is not distinct from \$5::jsonb/);
  assert.equal(result.after_definition_sha256, hash(f.current().definition));
});

test('a missing current claim prevents even the owner statement, and a claim lost before write rolls back without mutation', async () => {
  for (const option of [{ noClaim: true }, { loseClaimBeforeWrite: true }]) {
    const f = fixture(option); const before = f.current();
    await assert.rejects(runCorrection('apply', f.request, f.deps), error => error.code === 'current_claim_refused');
    assert.equal(f.writes(), 0); assert.deepEqual(f.current(), before);
  }
});

test('a transport failure is never recorded as a proved stale-claim refusal', async () => {
  const f = fixture();
  await assert.rejects(runCorrection('inspect', f.request, { ...f.deps, ask: () => ({ error: 'connection terminated unexpectedly' }) }), error => error.code !== 'current_claim_refused');
  assert.equal(f.writes(), 0);
});

test('the existing full-row CAS refuses a concurrent unrelated edit and preserves the newer content', async () => {
  const f = fixture({ concurrentChange: true });
  await assert.rejects(runCorrection('apply', f.request, f.deps), /original_recipe_changed/);
  assert.equal(f.writes(), 0); assert.equal(f.current().definition.steps[1].config.value, 'newer independent work');
  assert.equal(f.current().definition.steps[0].config.input.do, 'Read the old operation.');
});

test('reapplying the exact already-corrected rule verifies its claim and makes no second write', async () => {
  const f = fixture(); await runCorrection('apply', f.request, f.deps); const current = f.current();
  const result = await runCorrection('apply', f.request, f.deps);
  assert.equal(result.applied.changed, false); assert.equal(result.read_back, true); assert.equal(f.writes(), 1); assert.deepEqual(f.current(), current);
});

test('unreviewed rule bytes, different reviewed step hashes and absent source admission fail before any SQL', async () => {
  const f = fixture();
  await assert.rejects(runCorrection('apply', { ...f.request, rule_sha256: 'b'.repeat(64) }, f.deps), /reviewed_rule_differs/);
  await assert.rejects(runCorrection('apply', { ...f.request, step_hashes: [{ ...f.request.step_hashes[0], corrected: 'b'.repeat(64) }] }, f.deps), /reviewed_steps_differ/);
  await assert.rejects(runCorrection('apply', f.request, { ...f.deps, source: null }), /source_admission/);
  assert.equal(f.calls.length, 0);
});

test('a tool input cannot choose SQL, a program, a reader or an implicit apply mode', async () => {
  const f = fixture();
  for (const key of ['sql', 'program', 'sql_reader', 'apply', 'source_commit']) assert.throws(() => checkedRequest({ ...f.request, [key]: true }), /Only the reviewed/);
  await assert.rejects(runCorrection(undefined, f.request, f.deps), /explicit_inspect_or_apply/);
  assert.equal(f.calls.length, 0);
});

test('request path traversal and mismatched or modified native source are refused before data execution', () => {
  let calls = 0;
  const git = (program, args) => { calls++; return args.includes('HEAD') ? source.commit : ''; };
  assert.throws(() => requestInSource('/fixture', '../../private.json', source.commit, git), /reviewed_correction_request/);
  assert.equal(calls, 0);
  const request = 'tools/workflows/checks/requests/fixture.request.json';
  assert.throws(() => admittedSource('/fixture', request, 'fixture', 'b'.repeat(40), git), /source_commit_differs/);
  const modified = (_program, args) => args.includes('HEAD') ? source.commit : args.includes('status') ? ' M tools/workflows/do-work/correct-checks-read-bindings.mjs' : '';
  assert.throws(() => admittedSource('/fixture', request, 'fixture', source.commit, modified), /reviewed_source_is_changed/);
});

