import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hash } from '../do-work/correct-checks-read-bindings.mjs';
import { admittedSource, blobId, checkedRequest, CLAIM_GUARD, nativeAsk, requestInSource, runCorrection } from '../do-work/correct-a-stored-step-on-this-computer.mjs';

const source = { commit: 'a'.repeat(40), files: [] };
function fixture(options = {}) {
  const step = { id: 'asked', kind: 'ask', config: { input: { do: 'Read the old operation.' } } };
  const fixed = structuredClone(step); fixed.config.input.do = 'Read the current operation.';
  const raw = { version: 1, recipe: 'workflow:fixture', source_key: 'fixture_correction', why: 'This fixture corrects only one existing instruction.',
    steps: [{ step: 'asked', original_step_sha256: hash(step), corrected_step_sha256: hash(fixed), changes: [{ path: ['config', 'input', 'do'], text_before: 'old', text_after: 'current' }] }] };
  const rule = { ...raw, name: 'fixture' };
  const request = { database: 'fixture', by: 'ai:actual', task_id: 'record:calendar-task:original', taken_at: '2026-12-12T20:00:00Z', claim_key: 'exact-current-claim', correction_name: 'fixture', rule_sha256: hash(raw), step_hashes: [{ step: 'asked', original: hash(step), corrected: hash(fixed) }] };
  let row = { recipe: 'workflow:fixture', definition: { steps: [step, { id: 'other', kind: 'return', config: { value: 'preserved' } }], edges: [] }, input_schema: { type: 'object' }, source: { original: 'preserved' }, source_is_sql_null: false, read_kept_at: '2026-12-12 20:00:00.123456+00' };
  const calls = [];
  let writes = 0;
  const ask = transaction => {
    calls.push(structuredClone(transaction));
    assert.equal(transaction.database, request.database);
    if (transaction.sql) {
      assert.equal(writes, 1, 'Only confirmed post-commit readback omits the claim guard.');
      assert.match(transaction.sql, /^select recipe,definition,input_schema,source from public\.workflow_recipes/);
      if (options.failReadback) throw new Error('readback connection ended');
      return { result: { rows: [structuredClone(row)] } };
    }
    assert.equal(transaction.then, 'commit');
    assert.equal(transaction.statements.length, 2);
    assert.deepEqual(transaction.statements[0], { sql: CLAIM_GUARD, params: [request.task_id, request.by, request.taken_at, request.claim_key, rule.recipe] });
    const owner = transaction.statements[1];
    const changing = owner.sql.startsWith('update public.workflow_recipes ');
    if (options.noClaim || (options.loseClaimBeforeWrite && changing) || (options.releaseAfterCommit && writes)) return { error: 'claim guard refused', result: { statements: [{ statement: 0, error: 'division by zero' }] } };
    let rows;
    if (changing) {
      if (options.concurrentChange) row.definition.steps[1].config.value = 'newer independent work';
      const [definition, nextSource, recipe, previous, previousSource, schema, previousSchema] = owner.params;
      const matches = recipe === row.recipe && previous === JSON.stringify(row.definition) && previousSource === JSON.stringify(row.source) && previousSchema === JSON.stringify(row.input_schema);
      if (!matches) rows = [];
      else { row = { ...row, definition: JSON.parse(definition), source: JSON.parse(nextSource), input_schema: schema === null ? row.input_schema : JSON.parse(schema) }; writes++; rows = [{ recipe }]; }
      if (options.unknownWrite) throw Object.assign(new Error('reader ended after printing'), { code: 'reader_outcome_unknown' });
    } else { assert.match(owner.sql, /^select recipe,definition,input_schema,source/); if (options.schemaBeforeFirstRead && calls.length === 1) row.input_schema = { type: 'object', description: 'new independent schema' }; rows = [structuredClone(row)]; }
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
  const update = f.calls.find(call => call.statements?.[1].sql.startsWith('update ')).statements[1];
  assert.match(update.sql, /definition=\$4::jsonb and input_schema is not distinct from \$7::jsonb and source is not distinct from \$5::jsonb/);
  assert.equal(result.after_definition_sha256, hash(f.current().definition));
});

test('a missing current claim prevents even the owner statement, and a claim lost before write rolls back without mutation', async () => {
  for (const option of [{ noClaim: true }, { loseClaimBeforeWrite: true }]) {
    const f = fixture(option); const before = f.current();
    const result = await runCorrection('apply', f.request, f.deps);
    assert.equal(result.confirmed, false); assert.equal(result.outcome, 'refused_before_write');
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
  const result = await runCorrection('apply', f.request, f.deps);
  assert.equal(result.outcome, 'refused_before_write'); assert.match(result.error, /original_recipe_changed/);
  assert.equal(f.writes(), 0); assert.equal(f.current().definition.steps[1].config.value, 'newer independent work');
  assert.equal(f.current().definition.steps[0].config.input.do, 'Read the old operation.');
});

test('the owner fresh schema is preserved without comparison to an older preliminary snapshot', async () => {
  const f = fixture({ schemaBeforeFirstRead: true });
  const result = await runCorrection('apply', f.request, f.deps);
  assert.equal(result.outcome, 'verified_committed'); assert.equal(result.confirmed, true);
  assert.equal(f.current().input_schema.description, 'new independent schema');
  assert.equal(result.before_input_schema_sha256, result.after_input_schema_sha256);
});

test('a claim released after commit does not prevent readback, and readback failure is labeled as a committed effect', async () => {
  const released = fixture({ releaseAfterCommit: true });
  const success = await runCorrection('apply', released.request, released.deps);
  assert.equal(success.outcome, 'verified_committed'); assert.equal(released.writes(), 1);
  const unavailable = fixture({ failReadback: true });
  const failure = await runCorrection('apply', unavailable.request, unavailable.deps);
  assert.equal(failure.confirmed, false); assert.equal(failure.outcome, 'committed_readback_failed'); assert.equal(unavailable.writes(), 1);
});

test('an uncertain write remains unknown even when a simulated reader may already have committed', async () => {
  const f = fixture({ unknownWrite: true });
  const result = await runCorrection('apply', f.request, f.deps);
  assert.equal(result.outcome, 'outcome_unknown'); assert.equal(result.confirmed, false); assert.equal(f.writes(), 1);
});

test('success-shaped stdout after nonzero exit, signal or timeout never confirms native SQL success', () => {
  for (const exit of [{ status: 1 }, { status: null, signal: 'SIGTERM' }, { status: null, signal: 'SIGTERM', code: 'ETIMEDOUT' }]) {
    const run = () => { throw Object.assign(new Error('abnormal exit'), { ...exit, stdout: JSON.stringify({ result: { rows: [{ recipe: 'workflow:fixture' }] } }) }); };
    assert.throws(() => nativeAsk(run, () => ['fixture-reader'])({ database: 'fixture', sql: 'select 1' }), error => error.code === 'reader_outcome_unknown');
  }
});

test('a normal SQL-owner refusal preserves its structured error after exit one without accepting success', () => {
  const refusal = { error: 'division by zero', result: { statements: [{ statement: 0, error: 'division by zero' }] } };
  const run = () => { throw Object.assign(new Error('SQL refused'), { status: 1, signal: null, stdout: JSON.stringify(refusal) }); };
  assert.deepEqual(nativeAsk(run, () => ['fixture-reader'])({ database: 'fixture', sql: 'select 1' }), refusal);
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

// The reviewed source is judged from the installed Workshop tree (its record's source_commit and its own bytes), never from the HEAD,
// index or working tree of the shared checkout, which changes no run (Brian, Dec 8 and Dec 9 2026).
const INSTALLED = '/installed/workshop/treehash';
const installedFiles = (commit, bytes = 'reviewed bytes') => (path) => {
  if (path === `/installed/workshop/records/treehash.json`) return JSON.stringify({ tool_id: 'tool:the-workshop', source_commit: commit });
  if (path.startsWith(INSTALLED + '/')) return Buffer.from(bytes);
  throw new Error('ENOENT');
};

test('request path traversal and mismatched source are refused before data execution', () => {
  let reads = 0;
  const read = (path) => { reads++; return installedFiles(source.commit)(path); };
  assert.throws(() => requestInSource(INSTALLED, '../../private.json', source.commit, read), /reviewed_correction_request/);
  assert.equal(reads, 0);
  const request = 'tools/workflows/checks/requests/fixture.request.json';
  assert.throws(() => admittedSource(INSTALLED, request, 'fixture', 'b'.repeat(40), read), /source_commit_differs/);
  assert.throws(() => requestInSource(INSTALLED, request, 'b'.repeat(40), read), /source_commit_differs/);
});

test('a tree with no installed record, a checkout, or a missing file is refused: the shared checkout is never the source', () => {
  const request = 'tools/workflows/checks/requests/fixture.request.json';
  const noRecord = () => { throw new Error('ENOENT'); };
  assert.throws(() => requestInSource('/dev/trillion-workshop', request, source.commit, noRecord), /root_is_not_an_installed_workshop_tree/);
  assert.throws(() => admittedSource('/dev/trillion-workshop', request, 'fixture', source.commit, noRecord), /root_is_not_an_installed_workshop_tree/);
  const missing = (path) => { if (path.endsWith('.json') && path.includes('/records/')) return installedFiles(source.commit)(path); throw new Error('ENOENT'); };
  assert.throws(() => requestInSource(INSTALLED, request, source.commit, missing), /reviewed_request_missing_in_installed_tree/);
  assert.throws(() => admittedSource(INSTALLED, request, 'fixture', source.commit, missing), /reviewed_source_file_missing_in_installed_tree/);
});

test('an installed tree at the reviewed commit admits the request and names each file by its git blob id from its own bytes', () => {
  const request = 'tools/workflows/checks/requests/fixture.request.json';
  const read = installedFiles(source.commit, 'hello\n');
  assert.equal(requestInSource(INSTALLED, request, source.commit, read), `${INSTALLED}/${request}`);
  const admitted = admittedSource(INSTALLED, request, 'fixture', source.commit, read);
  assert.equal(admitted.commit, source.commit);
  assert.equal(admitted.files.length, 6);
  // git hash-object of the six bytes "hello\n" is ce013625030ba8dba906f756967f9e9ca394464a
  assert.ok(admitted.files.every(file => file.git_blob === 'ce013625030ba8dba906f756967f9e9ca394464a'));
  assert.equal(blobId(Buffer.from('')), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
});


// The request names no database: the tool reads it from the account's own where_each_kind_lives row for kind workflows, starting
// from the database this computer's settings name for runs. A request that names a database is used as given and reads no map.
const settings = () => ({ pursuit: 'acme', runs_database: 'acme_runs' });
const mapAnswer = sources => ({ result: { rows: [{ sources }], row_count: 1 } });
function withMap(f, sources) {
  const mapCalls = [];
  const ask = transaction => {
    if (typeof transaction.sql === 'string' && transaction.sql.includes('where_each_kind_lives')) { mapCalls.push(structuredClone(transaction)); return mapAnswer(sources); }
    return f.ask(transaction);
  };
  return { mapCalls, deps: { ...f.deps, ask, settings } };
}

test('a request that names a database uses it and reads no map', async () => {
  const f = fixture(); const m = withMap(f, []);
  const result = await runCorrection('inspect', f.request, m.deps);
  assert.equal(result.database, 'fixture'); assert.equal(m.mapCalls.length, 0);
});

test('a request that names no database reads it from the workflows row of the account map, once, then uses it for every statement', async () => {
  const f = fixture(); const { database, ...unnamed } = f.request; assert.equal(database, 'fixture');
  const m = withMap(f, [{ table: 'other_table', writes: true, database: 'elsewhere' }, { table: 'workflow_recipes', writes: true, database: 'fixture' }]);
  const result = await runCorrection('apply', unnamed, m.deps);
  assert.equal(result.database, 'fixture'); assert.equal(result.confirmed, true); assert.equal(f.writes(), 1);
  assert.equal(m.mapCalls.length, 1);
  assert.deepEqual(m.mapCalls[0], { database: 'acme_runs', sql: 'select sources from public.where_each_kind_lives where pursuit=$1 and kind=$2', params: ['acme', 'workflows'] });
  assert.ok(f.calls.length > 0 && f.calls.every(call => call.database === 'fixture'));
});

test('an unnamed database is refused, with no write, when the map names none or several writable homes, or the settings name no pursuit', async () => {
  for (const sources of [[], [{ table: 'workflow_recipes', writes: false, database: 'fixture' }],
    [{ table: 'workflow_recipes', writes: true, database: 'one' }, { table: 'workflow_recipes', writes: true, database: 'two' }]]) {
    const f = fixture(); const { database, ...unnamed } = f.request; assert.ok(database);
    await assert.rejects(runCorrection('apply', unnamed, withMap(f, sources).deps), /workflows_map_names_no_single_writable_database/);
    assert.equal(f.writes(), 0); assert.equal(f.calls.length, 0);
  }
  const f = fixture(); const { database, ...unnamed } = f.request; assert.ok(database);
  await assert.rejects(runCorrection('apply', unnamed, { ...withMap(f, []).deps, settings: () => ({ runs_database: 'acme_runs' }) }), /computer_settings_name_no_pursuit_and_runs_database/);
  assert.throws(() => checkedRequest({ ...f.request, database: 'Not A Database' }), /existing_database_required/);
});

test('a map that lists the same home twice and other pursuits homes resolves to the runs database of the account', async () => {
  const f = fixture(); const { database, ...unnamed } = f.request; assert.ok(database);
  const listed = [{ table: 'workflow_recipes', writes: true, database: 'someone_else' }, { table: 'workflow_recipes', writes: true, database: 'acme_runs' }, { table: 'workflow_recipes', writes: true, database: 'acme_runs' }];
  const m = withMap(f, listed);
  const result = await runCorrection('inspect', unnamed, { ...m.deps, ask: transaction => transaction.database === 'acme_runs' && !String(transaction.sql).includes('where_each_kind_lives') ? f.ask({ ...transaction, database: 'fixture' }) : m.deps.ask(transaction) });
  assert.equal(result.database, 'acme_runs');
});

test('review binds ordered edge changes as well as the edited step, and replay writes once', async () => {
  const f = fixture();
  const after = { from: 'asked', kind: 'always', to: 'other' };
  f.rule.steps.push({ edges_changed: [{ after }] });
  const { name, ...raw } = f.rule;
  f.request.rule_sha256 = hash(raw);
  await assert.rejects(runCorrection('inspect', f.request, f.deps), /reviewed_steps_differ/);
  assert.equal(f.calls.length, 0);
  f.request.step_hashes.push({ step: 'edges:1', original: hash([null]), corrected: hash([after]) });
  const plan = await runCorrection('inspect', f.request, f.deps);
  assert.equal(plan.change_needed, true);
  assert.equal(f.writes(), 0);
  await runCorrection('apply', f.request, f.deps);
  assert.deepEqual(f.current().definition.edges, [after]);
  await runCorrection('apply', f.request, f.deps);
  assert.equal(f.writes(), 1);
});
