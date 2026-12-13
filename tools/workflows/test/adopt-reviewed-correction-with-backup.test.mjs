// Fixture protocol tests. Actual native/temporary PostgreSQL proofs are recorded separately.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectDirectOwnerReceipt, writeDirectOwnerControlArtifact } from './direct-owner-proof-artifacts.mjs';
import { applyCorrection, correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';
import { reviewedPartHashes, REVIEWED_CLAIM_GUARD } from '../do-work/correct-a-stored-step-on-this-computer.mjs';
import { BACK_UP_ORIGINAL, EXACT_RECEIPT, FULL_ORIGINAL, prepareAdoption, ROLLBACK_RECEIPT, REFUSED_ROLLBACK_RECEIPT, STOP_ON_ERROR_PROBE, TERMINAL_ROLLBACK,
  runAdoption, nativeAdoptionAsk, ADOPTION_SQL_OWNER_SHA256, BEFORE_OWNER_ROLLBACK_RECEIPT,
  RECIPE_SCOPE_LOCK, boundedAdoptionFailure, boundedSqlStatements } from '../do-work/adopt-reviewed-correction-with-backup.mjs';

const fixtureMd5 = value => createHash('md5').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const SELF = 'tools/workflows/do-work/adopt-reviewed-correction-with-backup.mjs';
function fixture(options = {}) {
  const first = { id: 'first', kind: 'return', config: { value: 'before' } };
  const changed = { ...first, config: { value: 'after' } };
  const row = { recipe: 'workflow:fixture', definition: { steps: [first], edges: [] },
    input_schema: { type: 'object' }, source: options.nullSource ? null : { prior: 'preserved' },
    kept_at: '2026-12-12T20:00:00.123456+00:00', title: 'Other metadata stays' };
  const raw = { recipe: row.recipe, source_key: 'fixture', why: 'Exercise the existing reviewed correction owner.',
    steps: [{ step: 'first', original_step_sha256: hash(first), corrected_step_sha256: hash(changed),
      changes: [{ path: ['config', 'value'], value_before: 'before', value_after: 'after' }] }] };
  if (options.schema) raw.input_schema = { original_sha256: hash(row.input_schema), corrected_sha256: hash({ ...row.input_schema, description: 'reviewed' }),
    changes: [{ path: ['description'], value_after: 'reviewed' }] };
  const rule = { ...raw, name: 'fixture-adoption' };
  if (options.already) row.definition = correctedDefinition(row.definition, rule).definition;
  if (options.largeMetadata) row.metadata = { exact: '__large_integer__' };
  const originalText = JSON.stringify(row).replace('"__large_integer__"', '9007199254740993');
  Object.assign(row, JSON.parse(originalText));
  const original = structuredClone(row);
  const ownerRow = () => ({ recipe: row.recipe, definition: structuredClone(row.definition), input_schema: row.input_schema,
    source: row.source, source_is_sql_null: options.nullSource === true, read_kept_at: '2026-12-12 20:00:00.123456+00' });
  const request = { database: 'fixture', by: 'ai:actual-actor', task_id: 'record:calendar-task:original',
    taken_at: '2026-12-12T20:00:00Z', claim_key: 'actual-claim', correction_name: rule.name,
    rule_sha256: hash(raw), part_hashes: reviewedPartHashes(rule), reviewed_head: {
      original_row_md5: fixtureMd5(originalText), corrected_definition_sha256: hash(correctedDefinition(row.definition, rule).definition) } };
  const source = { commit: 'a'.repeat(40), files: [{ path: SELF, git_blob: 'b'.repeat(40) }],
    private_input: { identity: '1f:' + 'c'.repeat(64), path: '/tmp/private-fixture.json', bytes: 1234 } };
  const calls = []; let applications = 0; let emittedMutation = null;
  const receipt = { verified_exact_receipt: 1, transaction_id: '123', history_transaction_id: '123', backup_id: '456', history_position: '789',
    read_kept_at: '2026-12-13 00:00:00.654321+00', row_md5: 'd'.repeat(32), definition_md5: 'e'.repeat(32), source_md5: 'f'.repeat(32) };
  const ask = input => {
    calls.push(structuredClone(input));
    if (input.sql) {
      assert.equal(applications, 1, 'Post-application readback is a separate real read, not a held answer.');
      if (options.readbackLost) throw new Error(options.privateError ?? 'lost post-application readback');
      if (input.sql === ROLLBACK_RECEIPT) return { result: { rows: [{ original_restored: !options.restorationMismatch, backup_rolled_back: true, history_rolled_back: true }] } };
      if (input.sql === BEFORE_OWNER_ROLLBACK_RECEIPT) return { result: { rows: [{ original_restored: !options.restorationMismatch, backup_count_restored: true }] } };
      if (input.sql === REFUSED_ROLLBACK_RECEIPT) {
        assert.deepEqual(input.params.slice(3), ['456', '123']);
        return { result: { rows: [{ original_restored: !options.restorationMismatch, backup_rolled_back: true, history_transaction_rolled_back: true }] } };
      }
      assert.equal(input.sql, EXACT_RECEIPT);
      assert.equal(input.params[6], receipt.transaction_id, 'A new connection reads the confirmed write transaction, not its own txid.');
      return { result: { rows: [{ ...receipt, ...(options.readbackMismatch ? { row_md5: '0'.repeat(32) } : {}),
        ...(options.readbackWrongTransaction ? { history_transaction_id: '122' } : {}) }] } };
    }
    const statements = input.statements;
    if (statements[0].sql === STOP_ON_ERROR_PROBE[0].sql) {
      assert.equal(input.then, 'commit');
      return { error: 'deliberate read-only refusal', result: { then: 'commit', statements: [
        { statement: 0, error: 'division by zero' },
        ...(options.continuesAfterError ? [{ statement: 1, rows: [{ continuation: 'was incorrectly run' }] }] : []),
      ] } };
    }
    if (statements.length === 2) {
      assert.equal(statements[0].sql, REVIEWED_CLAIM_GUARD);
      assert.equal(statements[0].params[5], request.reviewed_head.original_row_md5);
      if (options.noClaim) return { error: 'guard refused', result: { statements: [{ statement: 0, error: 'division by zero' }] } };
      let rows;
      if (statements[1].sql === FULL_ORIGINAL) rows = [{ row_before: structuredClone(row), row_before_text: options.corruptOriginalText ? originalText + ' ' : originalText,
        row_md5: fixtureMd5(originalText), read_kept_at: ownerRow().read_kept_at,
        source_is_sql_null: options.nullSource === true, claim_signature: options.noSignature ? null : '1f:' + '1'.repeat(64), backup_count: '0' }];
      else {
        assert.match(statements[1].sql, /^select recipe,definition,input_schema,source/);
        assert.doesNotMatch(statements[1].sql, /update/i);
        const next = ownerRow();
        if (options.changedSource && statements[1].sql.includes('read_kept_at')) next.source = { newer: 'other owner' };
        if (options.changedToken && statements[1].sql.includes('read_kept_at')) next.read_kept_at = '2026-12-12 20:00:00.123457+00';
        rows = [next];
      }
      return { result: { statements: [{ statement: 0, rows: [{ verified_claim: 1 }] }, { statement: 1, rows }] } };
    }
    assert.ok(statements.length === 5 || statements.length === 6); applications++;
    assert.equal(statements[0].sql, RECIPE_SCOPE_LOCK);
    assert.equal(statements[1].sql, REVIEWED_CLAIM_GUARD);
    assert.equal(statements[1].params[5], request.reviewed_head.original_row_md5);
    assert.equal(input.then, 'commit');
    if (statements.length === 6) assert.deepEqual(statements[5], TERMINAL_ROLLBACK);
    assert.equal(statements[2].sql, BACK_UP_ORIGINAL); assert.equal(statements[4].sql, EXACT_RECEIPT);
    assert.equal(statements[2].params[1], originalText);
    assert.equal(statements[2].params[6], '1f:' + '1'.repeat(64));
    assert.equal(statements[2].params[7], statements[3].params[0]);
    assert.match(statements[3].sql, /^update public\.workflow_recipes/);
    emittedMutation = structuredClone(statements[3]);
    if (options.transportLost) throw Object.assign(new Error(options.privateError ?? 'native reader terminated after the transaction was sent'), { code: 'reader_outcome_unknown' });
    if (options.refuseAt !== undefined) return { error: options.privateError ?? 'SQL owner refused and rolled back', result: { statements: statements.slice(0, options.refuseAt + 1).map((s, i) => ({ statement: i, ...(i === options.refuseAt ? { error: options.privateError ?? 'division by zero' } : { rows: i === 0 ? [] : [i === 2 ? {
      verified_backup: 1, backup_id: '456', ...(options.missingBackupTransaction ? {} : { transaction_id: '123' }),
    } : {}] }) })) } };
    if (options.partialReply) return { result: { statements: [{ statement: 0, rows: [{ verified_claim: 1 }] }] } };
    const result = { result: { then: input.then, statements: [
      { statement: 0, rows: [] },
      { statement: 1, rows: [{ verified_claim: 1 }] },
      { statement: 2, rows: [{ verified_backup: 1, backup_id: '456', transaction_id: '123' }] },
      { statement: 3, rows: [{ recipe: row.recipe }] },
      { statement: 4, rows: [{ ...receipt }] },
    ] } };
    if (options.badReceipt) result.result.statements[4].rows[0].backup_id = '999';
    if (options.wrongHistoryTransaction) result.result.statements[4].rows[0].history_transaction_id = '122';
    if (options.wrongEnd) result.result.then = input.then === 'commit' ? 'rollback' : 'commit';
    if (statements.length === 6) {
      result.error = 'division by zero'; result.result.statements.push({ statement: 5, error: 'division by zero' });
    }
    return result;
  };
  return { request, source, rule, original, originalText, ownerRow, calls, receipt, ask,
    deps: { source, ask, loadRule: () => structuredClone(rule) }, applications: () => applications,
    emitted: () => emittedMutation };
}

test('inspection captures the unchanged owner mutation using a pre-mutation exception and returns no fake owner success', async () => {
  const f = fixture(); const plan = await prepareAdoption(f.request, f.deps);
  assert.equal(plan.summary.owner_completed, false); assert.equal(plan.summary.owner_stopped_before_mutation, true);
  assert.equal(plan.summary.read_only, true); assert.equal(plan.summary.mutation_attempted, false); assert.equal(f.applications(), 0);
  assert.equal(f.calls.length, 4); assert.equal(plan.statements[3].sql, plan.mutation.sql); assert.deepEqual(plan.statements[3].params, plan.mutation.params);
  let captured; const stop = Symbol();
  await assert.rejects(applyCorrection({ database: f.request.database, by: f.request.by, rule: f.rule, source_identity: f.source.private_input.identity }, {
    sqlRows: (sql, params) => {
      if (sql.startsWith('select recipe')) return [f.ownerRow()];
      captured = { sql, params }; throw Object.assign(new Error('stop fixture owner'), { stop });
    },
  }), error => error.stop === stop);
  assert.deepEqual(plan.mutation, captured);
  const provenance = JSON.parse(plan.mutation.params[1]).fixture;
  assert.equal(provenance.source_identity, f.source.private_input.identity); assert.equal(Object.hasOwn(provenance, 'source_path'), false);
});

test('inspect does not submit a mutation transaction', async () => {
  const f = fixture(); const result = await runAdoption('inspect', f.request, f.deps);
  assert.equal(result.outcome, 'prepared_read_only'); assert.equal(result.confirmed, true); assert.equal(f.applications(), 0);
  assert.equal(Object.hasOwn(result, 'statements'), false, 'The public result stays bounded.');
});

test('a diagnostic SQL transport that continues after error is refused before a production read or write', async () => {
  const f = fixture({ continuesAfterError: true });
  await assert.rejects(runAdoption('apply', f.request, f.deps, 'commit'), /native_sql_owner_stop_on_first_error_not_proved/);
  assert.equal(f.calls.length, 1); assert.equal(f.applications(), 0);
});

test('changed source, changed exact token, missing actual signature and lost claim refuse during real preparation', async () => {
  for (const options of [{ changedSource: true }, { changedToken: true }, { noSignature: true }, { noClaim: true }, { corruptOriginalText: true }]) {
    const f = fixture(options);
    await assert.rejects(runAdoption('apply', f.request, f.deps, 'commit'), /owner_original_changed|complete_original_or_actual_claim_missing|refused the current task/);
    assert.equal(f.applications(), 0);
  }
});

test('application requires explicit mode and explicit transaction end before any SQL', async () => {
  for (const [mode, end] of [['apply', undefined], ['apply', 'wrong'], ['inspect', 'commit'], ['wrong', 'commit']]) {
    const f = fixture(); await assert.rejects(runAdoption(mode, f.request, f.deps, end), /explicit_inspect_or_apply/); assert.equal(f.calls.length, 0);
  }
});

test('byte-bound private source and exact reviewed complete candidate are mandatory before mutation', async () => {
  const a = fixture(); delete a.deps.source.private_input;
  await assert.rejects(runAdoption('inspect', a.request, a.deps), /reviewed_private_adoption_source_required/); assert.equal(a.calls.length, 0);
  const b = fixture(); b.request.reviewed_head.corrected_definition_sha256 = '0'.repeat(64);
  await assert.rejects(runAdoption('inspect', b.request, b.deps), /reviewed_candidate_differs/); assert.equal(b.applications(), 0);
});

test('one complete commit receipt is followed by an independent read without old-head claim guard', async () => {
  const f = fixture(); const result = await runAdoption('apply', f.request, f.deps, 'commit');
  assert.equal(result.outcome, 'verified_committed'); assert.equal(result.confirmed, true); assert.equal(f.applications(), 1);
  assert.equal(result.read_only, false); assert.equal(result.mutation_attempted, true);
  assert.equal(f.calls.at(-1).sql, EXACT_RECEIPT); assert.equal(f.calls.at(-1).statements, undefined);
  assert.equal(result.transaction_receipt.backup_id, result.independent_readback.backup_id);
});

test('rollback application is a mutation attempt and requires original row plus backup/history restoration', async () => {
  const f = fixture(); const result = await runAdoption('apply', f.request, f.deps, 'rollback');
  assert.equal(result.outcome, 'verified_rolled_back'); assert.equal(result.read_only, false); assert.equal(result.mutation_attempted, true);
  assert.equal(f.calls.at(-1).sql, ROLLBACK_RECEIPT); assert.equal(f.applications(), 1);
  const g = fixture({ restorationMismatch: true }); const refused = await runAdoption('apply', g.request, g.deps, 'rollback');
  assert.equal(refused.outcome, 'rolled_back_readback_failed'); assert.equal(refused.confirmed, false); assert.equal(g.applications(), 1);
});

test('every actual SQL refusal rolls the application back; no rejected stage is reported as committed', async () => {
  for (let refuseAt = 0; refuseAt < 5; refuseAt++) {
    const f = fixture({ refuseAt }); const result = await runAdoption('apply', f.request, f.deps, 'commit');
    assert.equal(result.outcome, refuseAt <= 1 ? 'refused_before_owner_mutation' : 'refused_rolled_back'); assert.equal(result.confirmed, false); assert.equal(f.applications(), 1);
    assert.equal(f.calls.length, refuseAt <= 1 ? 5 : 6, 'A refusal is not retried; any reached backup is independently checked after rollback.');
  }
});

test('a failure after owner mutation cannot claim rollback restoration from the error envelope alone', async () => {
  const f = fixture({ refuseAt: 4, restorationMismatch: true });
  const result = await runAdoption('apply', f.request, f.deps, 'commit');
  assert.equal(result.outcome, 'rolled_back_readback_failed'); assert.equal(result.confirmed, false);
  assert.equal(f.calls.at(-1).sql, REFUSED_ROLLBACK_RECEIPT); assert.equal(f.applications(), 1);
});

test('a refusal after the owner requires the real preceding backup transaction receipt', async () => {
  const f = fixture({ refuseAt: 4, missingBackupTransaction: true });
  const result = await runAdoption('apply', f.request, f.deps, 'commit');
  assert.equal(result.outcome, 'outcome_unknown'); assert.equal(result.confirmed, false);
  assert.equal(f.calls.at(-1).sql, undefined, 'No historical scan stands in for the absent current transaction receipt.');
});

test('lost transport, partial reply, mismatched backup and wrong transaction end remain unknown without replay', async () => {
  for (const options of [{ transportLost: true }, { partialReply: true }, { badReceipt: true }, { wrongEnd: true }, { wrongHistoryTransaction: true }]) {
    const f = fixture(options); const result = await runAdoption('apply', f.request, f.deps, 'commit');
    assert.equal(result.outcome, 'outcome_unknown'); assert.equal(result.confirmed, false); assert.equal(f.applications(), 1); assert.equal(f.calls.length, 5);
  }
});

test('a confirmed commit is retained when its later readback is lost or observes a newer row', async () => {
  for (const options of [{ readbackLost: true }, { readbackMismatch: true }, { readbackWrongTransaction: true }]) {
    const f = fixture(options); const result = await runAdoption('apply', f.request, f.deps, 'commit');
    assert.equal(result.outcome, 'committed_readback_failed'); assert.equal(result.confirmed, false);
    assert.equal(result.transaction_receipt.history_position, '789'); assert.equal(f.applications(), 1);
  }
});

test('schema changes and SQL-null source retain the existing owner parameter contract', async () => {
  const f = fixture({ schema: true, nullSource: true }); const plan = await prepareAdoption(f.request, f.deps);
  assert.equal(plan.mutation.params[4], null);
  assert.equal(plan.receiptParams[5], plan.mutation.params[5]);
  assert.equal(JSON.parse(plan.receiptParams[5]).description, 'reviewed');
  assert.equal(plan.mutation.params.at(-1), '2026-12-12 20:00:00.123456+00');
});

test('an already-current reviewed definition returns the real owner no-op without a backup or application', async () => {
  const f = fixture({ already: true }); const result = await runAdoption('apply', f.request, f.deps, 'commit');
  assert.equal(result.outcome, 'verified_already_current'); assert.equal(result.owner_completed, true);
  assert.equal(result.owner_answer.changed, false); assert.equal(result.owner_stopped_before_mutation, false); assert.equal(f.applications(), 0);
});

test('raw PostgreSQL full-row text preserves an untouched integer that JavaScript rounds', async () => {
  const f = fixture({ largeMetadata: true }); const plan = await prepareAdoption(f.request, f.deps);
  assert.notEqual(JSON.stringify(f.original), f.originalText);
  assert.match(f.originalText, /9007199254740993/);
  assert.equal(plan.statements[2].params[1], f.originalText);
  assert.equal(plan.receiptParams[1], f.originalText);
  const committed = await runAdoption('apply', f.request, f.deps, 'commit');
  assert.equal(committed.outcome, 'verified_committed');
  assert.equal(f.calls.at(-1).params[1], f.originalText);
});

test('bounded report projections omit raw claim key and signature while SQL keeps the real values', async () => {
  for (const [mode, end] of [['inspect', undefined], ['apply', 'commit'], ['apply', 'rollback']]) {
    const f = fixture(); const result = await runAdoption(mode, f.request, f.deps, end);
    const report = JSON.stringify(result);
    assert.equal(Object.hasOwn(result, 'claim_key'), false); assert.equal(Object.hasOwn(result, 'claim_signature'), false);
    assert.equal(report.includes(f.request.claim_key), false); assert.equal(report.includes('1f:' + '1'.repeat(64)), false);
    assert.equal(f.calls[1].statements[0].params[3], f.request.claim_key);
  }
});

test('driver DETAIL and CONTEXT values never enter CLI or proof failure projections', async () => {
  const privateError = 'division by zero\nDETAIL: actual-claim and 1f:' + '1'.repeat(64) + '\nCONTEXT: synthetic-private-row-value';
  for (const options of [
    ...Array.from({ length: 5 }, (_, refuseAt) => ({ refuseAt })),
    { transportLost: true }, { readbackLost: true },
  ]) {
    const f = fixture({ ...options, privateError });
    const result = await runAdoption('apply', f.request, f.deps, 'commit');
    const encoded = JSON.stringify(result);
    for (const secret of ['actual-claim', '1f:' + '1'.repeat(64), 'synthetic-private-row-value', 'DETAIL:', 'CONTEXT:'])
      assert.equal(encoded.includes(secret), false);
  }
  const error = Object.assign(new Error(privateError), { code: privateError });
  assert.deepEqual(boundedAdoptionFailure(error), { category: 'adoption_not_confirmed' });
  assert.deepEqual(boundedSqlStatements([{ statement: 2, error: privateError, rows: [{ secret: privateError }] }]),
    [{ statement: 2, refusal: 'sql_statement_refused', row_count: 1 }]);
});

test('single-recipe preparation locks writers before checking the exact refresh-trigger dependency predicate', async () => {
  const f = fixture(); const plan = await prepareAdoption(f.request, f.deps);
  assert.deepEqual(plan.statements[0], { sql: RECIPE_SCOPE_LOCK });
  assert.equal(plan.statements[2].params[7], plan.mutation.params[0]);
  assert.match(BACK_UP_ORIGINAL, /l\.mode='ShareRowExclusiveLock' and l\.granted/);
  assert.match(BACK_UP_ORIGINAL, /u->>'id'=r\.recipe and u is distinct from \$8::jsonb/);
  assert.match(BACK_UP_ORIGINAL, /r\.definition is not distinct from \$8::jsonb or not exists/);
  assert.deepEqual(plan.statements[3], plan.mutation, 'The original owner UPDATE is still unchanged.');
});

test('native proof artifacts never persist child connection diagnostics or extra receipt fields', () => {
  const out = mkdtempSync(join(tmpdir(), 'direct-owner-proof-'));
  const privateText = 'synthetic-private-native-context';
  try {
    const error = Object.assign(new Error(privateText), { code: privateText });
    const processProof = writeDirectOwnerControlArtifact(out, 'direct-owner-native',
      { status: 1, signal: null, stdout: privateText, stderr: 'DETAIL: ' + privateText, error });
    assert.equal(processProof.ok, false); assert.equal(processProof.child_streams_persisted, false);
    const receipt = projectDirectOwnerReceipt({ ok: true, owner_sha256: 'a'.repeat(64),
      python_version: '3.10.9', psycopg2_version: '2.9.12', error: privateText,
      qualification: { category: 'division_by_zero', statements_answered: 1, first_statement: 0,
        later_statement_not_executed: true, diagnostic: privateText },
      refusal: { category: 'not_held', exit: 3, diagnostic: privateText },
      later_ownership_loss_is_injected: true, forward_calls: 0, mutation_statement_calls: 0,
      canonical_mutations: false, vault_or_settings_changed: false, unexpected: privateText }, 'a'.repeat(64));
    writeFileSync(join(out, 'direct-owner-loss-after-qualification.json'), JSON.stringify(receipt));
    writeFileSync(join(out, 'adoption-preparation.json'), JSON.stringify({ ok: false, error: boundedAdoptionFailure(error) }));
    assert.equal(readdirSync(out).length, 3);
    for (const name of readdirSync(out)) {
      const text = readFileSync(join(out, name), 'utf8');
      assert.equal(text.includes(privateText), false); assert.equal(text.includes('DETAIL:'), false);
    }
    assert.throws(() => projectDirectOwnerReceipt({ ...receipt, forward_calls: 1 }, 'a'.repeat(64)), /not_confirmed/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('native application pins the reviewed configured source and uses only its direct-only CLI', () => {
  const ownerBytes = readFileSync(new URL('../../run-sql-in-my-database/do-work/sql_here.py', import.meta.url));
  assert.equal(createHash('sha256').update(ownerBytes).digest('hex'), ADOPTION_SQL_OWNER_SHA256);
  const argv = ['/configured/python3', '-I', '-B', '/configured/sql_here.py', '--lines'];
  let current = argv, sourceBytes = ownerBytes, programBytes = Buffer.from('configured interpreter'), runs = [];
  const run = (program, args, options) => { runs.push({ program, args, options }); return '{"result":{"rows":[]}}'; };
  const read = path => path.endsWith('/sql_here.py') ? sourceBytes : programBytes;
  const ask = nativeAdoptionAsk(run, () => current, read, path => path);
  ask({ database: 'fixture', sql: 'select 1' });
  assert.deepEqual(runs[0].args, ['-I', '-B', '/configured/sql_here.py', '--direct-lines']);
  assert.equal(ask.direct_owner.checked_before_every_call, true);
  sourceBytes = Buffer.from('old owner without direct-only support');
  assert.throws(() => ask({ database: 'fixture', sql: 'update a_fixture set value=1' }), /reviewed_direct_sql_owner_changed/);
  sourceBytes = ownerBytes; current = [...argv.slice(0, -1), '--answer'];
  assert.throws(() => ask({ database: 'fixture', sql: 'update a_fixture set value=1' }), /reviewed_direct_sql_owner_changed/);
  current = argv; programBytes = Buffer.from('changed interpreter');
  assert.throws(() => ask({ database: 'fixture', sql: 'update a_fixture set value=1' }), /reviewed_direct_sql_owner_changed/);
  assert.equal(runs.length, 1, 'No mutation is sent after any source, executable or route change.');
});
