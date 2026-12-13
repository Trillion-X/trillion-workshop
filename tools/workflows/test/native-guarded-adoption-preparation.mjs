// Actual native READ-ONLY canonical adoption preparation, plus explicitly synthetic pg_temp rollback cases.
// This check program never invokes apply against a canonical recipe.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { verifyPreparedHashResolution } from './verify-prepared-hash-resolution.mjs';
import { projectDirectOwnerReceipt, writeDirectOwnerControlArtifact } from './direct-owner-proof-artifacts.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [commit, requestPath, out, dependencyRoot, ...extra] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !isAbsolute(out ?? '') || !isAbsolute(dependencyRoot ?? '') || extra.length)
  throw new Error('Exact source commit, reviewed request, output and dependency folders are required.');
const report = { scope: 'Read-only preparation of the exact canonical correction plus synthetic PostgreSQL temporary rollback controls; no canonical application or full E2E verdict',
  started_at: new Date().toISOString(), source_commit: commit, request_path: requestPath, ok: false,
  canonical_mutations: false, temporary_fixture_mutations: true, business_steps_executed: false,
  capacity: { logical_cores: cpus().length, load_average: loadavg(), free_memory_bytes: freemem(), total_memory_bytes: totalmem() }, node: process.version };
let failure;
let boundedFailure = () => ({ category: 'native_preparation_not_confirmed' });
try {
  const pkg = JSON.parse(readFileSync(join(dependencyRoot, '@noble', 'hashes', 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@noble/hashes'); assert.equal(pkg.version, '2.4.0');
  const dependencyProof = JSON.parse(readFileSync(join(dirname(dependencyRoot), 'dependency-verification.json'), 'utf8'));
  assert.equal(dependencyProof.source_commit, commit);
  assert.equal(dependencyProof.installed_lock_matches_reviewed_entry, true);
  assert.equal(dependencyProof.dependency.name, pkg.name); assert.equal(dependencyProof.dependency.version, pkg.version);
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  const link = join(root, 'node_modules', '@noble'), target = join(dependencyRoot, '@noble');
  if (existsSync(link)) assert.equal(realpathSync(link), realpathSync(target)); else symlinkSync(target, link, 'dir');
  report.dependency = dependencyProof;
  report.dependency_resolution = verifyPreparedHashResolution(root, dependencyRoot);
  const owner = await import('../do-work/correct-a-stored-step-on-this-computer.mjs');
  const adoption = await import('../do-work/adopt-reviewed-correction-with-backup.mjs');
  boundedFailure = adoption.boundedAdoptionFailure;
  const { hash } = await import('../do-work/correct-checks-read-bindings.mjs');
  const { syntheticPostgresFixtures } = await import('./guarded-adoption-postgres-fixtures.mjs');
  const { keptReader, sqlReader } = await import('../../run-sql-in-my-database/do-work/sql-reader.mjs');
  const { makeHashCodeHexFromBytes } = await import('../../content-identity/read-data/identity.mjs');
  const payload = await owner.readReviewedPayload(owner.requestInSource(root, requestPath, commit), root);
  assert.ok(payload.private_input);
  const admitted = adoption.admittedAdoptionSource(root, requestPath, payload.request.correction_name, commit, execFileSync, payload.private_input);
  const proofFiles = ['tools/workflows/test/native-guarded-adoption-preparation.mjs', 'tools/workflows/test/guarded-adoption-postgres-fixtures.mjs',
    'tools/workflows/test/adopt-reviewed-correction-with-backup.test.mjs', 'checks/guarded-adoption-preparation-native.json',
    'tools/workflows/test/prepare-reviewed-hash-dependency.mjs', 'tools/workflows/test/verify-prepared-hash-resolution.mjs',
    'tools/run-sql-in-my-database/test/test_direct_only.py', 'tools/workflows/test/direct-owner-proof-artifacts.mjs'];
  const git = args => execFileSync('git', ['--no-replace-objects', '-C', root, ...args], { encoding: 'utf8' }).trim();
  git(['ls-files', '--error-unmatch', '--', ...proofFiles]);
  assert.equal(git(['status', '--porcelain', '--untracked-files=all', '--', ...proofFiles]), '');
  admitted.files.push(...proofFiles.map(path => ({ path, git_blob: git(['rev-parse', `${commit}:${path}`]) })));
  report.admitted_source = admitted;
  const actualReader = sqlReader();
  assert.ok(Array.isArray(actualReader));
  const readerSourcePath = actualReader.find(value => isAbsolute(value) && value.endsWith('/sql_here.py'));
  assert.ok(readerSourcePath, 'This scoped proof must use the actual inspected native reader source.');
  const readerBytes = readFileSync(readerSourcePath);
  const readerIdentity = makeHashCodeHexFromBytes(readerBytes);
  report.configured_reader = { source: { path: readerSourcePath, real_path: realpathSync(readerSourcePath), bytes: readerBytes.length,
    identity: readerIdentity, sha256: createHash('sha256').update(readerBytes).digest('hex') },
    executable: { path: actualReader[0], real_path: realpathSync(actualReader[0]),
      sha256: createHash('sha256').update(readFileSync(actualReader[0])).digest('hex') },
    interface: '--lines', source_contract: 'commit policy rolls back and returns on first psycopg2.Error; diagnostic rollback policy uses per-statement savepoints; connections are retained in the same process' };
  // Test the revised EXISTING owner from this exact clean checkout. The installed owner stays intact.
  // The production default must refuse its older source; a match means a separate owner has installed
  // these exact reviewed bytes. Neither outcome authorizes or attempts canonical application here.
  const candidateOwner = join(root, 'tools/run-sql-in-my-database/do-work/sql_here.py');
  assert.equal(createHash('sha256').update(readFileSync(candidateOwner)).digest('hex'), adoption.ADOPTION_SQL_OWNER_SHA256);
  try {
    adoption.nativeAdoptionAsk();
    assert.equal(report.configured_reader.source.sha256, adoption.ADOPTION_SQL_OWNER_SHA256);
    report.installed_route_admission = { admitted: true, matching_reviewed_owner: true, sql_sent: false };
  } catch (error) {
    assert.match(error.message, /reviewed_direct_sql_owner_changed_or_unavailable/);
    assert.notEqual(report.configured_reader.source.sha256, adoption.ADOPTION_SQL_OWNER_SHA256);
    report.installed_route_admission = { admitted: false, refused_before_any_sql: true, reason: error.message };
  }
  const candidateReaderOf = () => {
    const current = sqlReader(); assert.deepEqual(current, actualReader, 'Do not hide changed computer settings during a native check.');
    return current.map(value => value === readerSourcePath ? candidateOwner : value);
  };
  const candidateReader = [...candidateReaderOf().slice(0, -1), '--direct-lines'];
  report.candidate_owner_route = { source: candidateOwner, source_sha256: adoption.ADOPTION_SQL_OWNER_SHA256,
    actual_configured_interpreter: actualReader[0], interface: '--direct-lines', installed_source_unchanged: true,
    scope: 'Explicit clean-checkout source test; not production installation or canonical application' };
  const tests = spawnSync(process.execPath, ['--test', 'tools/workflows/test/adopt-reviewed-correction-with-backup.test.mjs'],
    { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000 });
  const text = String(tests.stdout ?? '') + String(tests.stderr ?? '');
  writeFileSync(join(out, 'focused-tests.txt'), text, { flag: 'wx' });
  report.tests = { status: tests.status, signal: tests.signal, error: tests.error?.code ?? null, log_bytes: Buffer.byteLength(text) };
  assert.equal(tests.status, 0); assert.equal(tests.signal, null); assert.equal(tests.error, undefined);
  const pythonFlags = actualReader.slice(1, actualReader.indexOf(readerSourcePath));
  const directTest = 'tools/run-sql-in-my-database/test/test_direct_only.py';
  for (const [name, args] of [
    ['direct-owner-unit', [join(root, directTest)]],
    ['direct-owner-native', [join(root, directTest), '--native', payload.request.database, join(out, 'direct-owner-loss-after-qualification.json')]],
  ]) {
    const control = spawnSync(actualReader[0], [...pythonFlags, ...args], { cwd: root, encoding: 'utf8', maxBuffer: 4 << 20, timeout: 90000 });
    writeDirectOwnerControlArtifact(out, name, control);
    assert.equal(control.status, 0, name); assert.equal(control.signal, null); assert.equal(control.error, undefined);
  }
  report.direct_owner_loss_after_qualification = projectDirectOwnerReceipt(
    JSON.parse(readFileSync(join(out, 'direct-owner-loss-after-qualification.json'), 'utf8')), adoption.ADOPTION_SQL_OWNER_SHA256);
  assert.equal(report.direct_owner_loss_after_qualification.owner_sha256, adoption.ADOPTION_SQL_OWNER_SHA256);
  assert.equal(report.direct_owner_loss_after_qualification.forward_calls, 0);
  assert.equal(report.direct_owner_loss_after_qualification.mutation_statement_calls, 0);

  // The same configured reader process retains the same database connection. Verify an actual
  // temporary write is restored after failure, with an unchanged backend PID and a new transaction.
  // A fresh connection whose old temporary table disappeared cannot pass this control.
  const shared = keptReader(candidateReader);
  try {
    const database = payload.request.database;
    const setup = await shared({ database, statements: [
      { sql: 'CREATE TEMP TABLE ws3_adoption_same_connection_fixture(id integer PRIMARY KEY, value text) ON COMMIT PRESERVE ROWS' },
      { sql: "INSERT INTO pg_temp.ws3_adoption_same_connection_fixture VALUES (1,'before')" },
      { sql: 'SELECT pg_backend_pid() AS backend_pid,txid_current()::text AS transaction_id,id,value FROM pg_temp.ws3_adoption_same_connection_fixture' },
    ], then: 'commit' });
    assert.equal(setup.exit_code, 0);
    const before = setup.result.statements[2].rows[0]; assert.equal(before.value, 'before');
    const failed = await shared({ database, statements: [
      { sql: "UPDATE pg_temp.ws3_adoption_same_connection_fixture SET value='after' WHERE id=1 RETURNING id,value" },
      { sql: 'SELECT 1/0 AS fail_after_actual_temporary_write' },
      { sql: "INSERT INTO pg_temp.ws3_adoption_same_connection_fixture VALUES (2,'must not run')" },
    ], then: 'commit' });
    assert.equal(failed.exit_code, 1); assert.match(failed.error, /division by zero/i);
    const reread = await shared({ database,
      sql: 'SELECT pg_backend_pid() AS backend_pid,txid_current()::text AS transaction_id,id,value,(SELECT count(*) FROM pg_temp.ws3_adoption_same_connection_fixture) AS records FROM pg_temp.ws3_adoption_same_connection_fixture WHERE id=1' });
    assert.equal(reread.exit_code, 0); assert.equal(reread.result.rows.length, 1);
    const restored = reread.result.rows[0];
    assert.equal(restored.backend_pid, before.backend_pid); assert.notEqual(restored.transaction_id, before.transaction_id);
    assert.equal(restored.value, 'before'); assert.equal(String(restored.records), '1');
    const cleanup = await shared({ database, sql: 'DROP TABLE pg_temp.ws3_adoption_same_connection_fixture' });
    assert.equal(cleanup.exit_code, 0);
    const afterCleanup = await shared({ database, sql: "SELECT to_regclass('pg_temp.ws3_adoption_same_connection_fixture')::text AS fixture" });
    assert.equal(afterCleanup.exit_code, 0); assert.equal(afterCleanup.result.rows[0].fixture, null);
    report.same_connection_rollback = { before,
      failed: { exit_code: failed.exit_code, refusal: 'sql_statement_refused', statements: adoption.boundedSqlStatements(failed.result?.statements) },
      restored, same_backend: true, changed_transaction: true,
      write_restored: true, later_statement_not_executed: true, cleanup_confirmed: true };
  } finally { await shared.close(); }

  const native = adoption.nativeAdoptionAsk(execFileSync, candidateReaderOf);
  report.native_calls = [];
  const ask = input => {
    const result = native(input);
    report.native_calls.push({ database: input.database, sql_sha256: input.sql ? hash(input.sql) : null,
      statement_sql_sha256: input.statements?.map(s => hash(s.sql)) ?? null,
      input_bytes: Buffer.byteLength(JSON.stringify(input)), refusal: result?.error ? 'sql_owner_refused' : null,
      statements_answered: result?.result?.statements?.length ?? null });
    return result;
  };
  Object.defineProperty(ask, 'direct_owner', { value: native.direct_owner });
  const plan = await adoption.prepareAdoption(payload.request, { source: admitted, ask, loadRule: payload.loadRule });
  assert.equal(plan.summary.mutation_attempted, false); assert.equal(plan.summary.read_only, true);
  assert.equal(plan.summary.owner_completed, false); assert.equal(plan.summary.owner_stopped_before_mutation, true);
  assert.equal(plan.summary.planned_definition_sha256, payload.request.reviewed_head.corrected_definition_sha256);
  assert.equal(plan.statements[3].sql, plan.mutation.sql); assert.deepEqual(plan.statements[3].params, plan.mutation.params);
  report.preparation = plan.summary;
  for (const key of ['claim_key', 'claim_signature']) assert.equal(Object.hasOwn(report.preparation, key), false);
  assert.equal(JSON.stringify(report).includes(payload.request.claim_key), false);
  assert.equal(JSON.stringify(report).includes(plan.original.claim_signature), false);
  report.prepared_transaction = { sent: false, bytes: Buffer.byteLength(JSON.stringify({ database: payload.request.database, statements: plan.statements, then: 'commit' })),
    sha256: hash({ database: payload.request.database, statements: plan.statements, then: 'commit' }),
    owner_sql_unchanged: true, expected_backup: true, expected_exact_history: true };

  const fixtures = await syntheticPostgresFixtures();
  const digestRead = ask({ database: payload.request.database, sql: 'select md5($1::jsonb::text) as row_md5', params: [fixtures.native_md5_needed] });
  assert.equal(digestRead.error, undefined);
  const fixtureMd5 = digestRead.result.rows[0].row_md5;
  assert.match(fixtureMd5, /^[0-9a-f]{32}$/);
  report.temporary_postgres_cases = [];
  const rawCases = [];
  for (const item of fixtures.fixtures) {
    item.input.database = payload.request.database;
    for (const statement of item.input.statements) if (statement.params)
      statement.params = statement.params.map(value => value === 'ACTUAL_POSTGRES_ROW_MD5' ? fixtureMd5 : value);
    const result = ask(item.input);
    const statements = result?.result?.statements;
    const receiptFields = ['verified_exact_receipt', 'transaction_id', 'history_transaction_id', 'backup_id', 'history_position', 'read_kept_at', 'row_md5', 'definition_md5', 'source_md5'];
    const receipt = statements?.[item.receipt_index]?.rows?.[0];
    rawCases.push({ name: item.name, expected: item.expected, request: item.input,
      reply: { refusal: result?.error ? 'sql_owner_refused' : null, statements: adoption.boundedSqlStatements(statements),
        receipt: receipt ? Object.fromEntries(receiptFields.filter(key => Object.hasOwn(receipt, key)).map(key => [key, receipt[key]])) : null } });
    assert.ok(Array.isArray(statements));
    const fullOriginal = statements[item.full_original_index].rows[0];
    assert.equal(typeof fullOriginal.row_before_text, 'string');
    assert.match(fullOriginal.row_before_text, /9007199254740993/);
    assert.equal(createHash('md5').update(fullOriginal.row_before_text).digest('hex'), fullOriginal.row_md5);
    assert.notEqual(JSON.stringify(fullOriginal.row_before).includes('9007199254740993'), true,
      'The native JSON projection loses this integer, while the exact PostgreSQL text preserves it.');
    if (item.expected === 'pass') {
      assert.ok(result.error);
      assert.equal(statements.length, item.input.statements.length);
      assert.equal(statements[item.receipt_index].rows[0].verified_exact_receipt, 1);
      assert.equal(statements[item.receipt_index].rows[0].transaction_id, statements[item.receipt_index].rows[0].history_transaction_id);
      assert.notEqual(statements[item.receipt_index].rows[0].history_transaction_id, '1');
      if (item.schema_only) assert.equal(statements[item.embedding_receipt_index].rows[0].verified_embedding_unchanged, 1);
      assert.equal(statements.at(-1).statement, item.terminal_index);
      assert.match(statements.at(-1).error, /division by zero/i);
    } else {
      const at = item.expected === 'claim-head-refusal' ? item.guard_index : item.expected === 'backup-refusal' ? item.backup_index : item.receipt_index;
      assert.ok(result.error); assert.equal(statements.length, at + 1, 'The actual native owner must stop at the first refusal, before any later statement.');
      assert.equal(statements.at(-1).statement, at); assert.match(statements.at(-1).error, /division by zero/i);
    }
    report.temporary_postgres_cases.push({ name: item.name, expected: item.expected, passed_expected_control: true,
      raw_postgres_large_integer_preserved: true, historical_exact_match_seeded: item.historical_exact_match_seeded,
      schema_only: item.schema_only, embedding_unchanged: item.schema_only ? true : null,
      statements_answered: statements.length, final_statement: statements.at(-1).statement,
      owner_statement_reached: statements.some(s => s.statement === item.owner_index), transaction_requested: 'commit policy with terminal refusal for rollback' });
    // Preserve every completed case even if a later fixture or transport fails.
    writeFileSync(join(out, 'temporary-postgres-cases.json'), JSON.stringify({ scope: fixtures.scope, cases: rawCases }, null, 2) + '\n');
  }
  const final = owner.guardedRows(payload.request, ask, plan.summary.recipe)(
    'select md5(to_jsonb(w)::text) as row_md5,kept_at::text as read_kept_at from public.workflow_recipes w where recipe=$1', [plan.summary.recipe]);
  assert.equal(final.length, 1); assert.equal(final[0].row_md5, payload.request.reviewed_head.original_row_md5);
  assert.equal(final[0].read_kept_at, plan.summary.original_read_kept_at);
  assert.equal(makeHashCodeHexFromBytes(readFileSync(readerSourcePath)), readerIdentity);
  report.configured_reader.source_identity_unchanged_after = true;
  report.final_original = final[0]; report.ok = true;
  assert.equal(JSON.stringify(report).includes(payload.request.claim_key), false);
  assert.equal(JSON.stringify(report).includes(plan.original.claim_signature), false);
} catch (error) {
  failure = error; report.error = boundedFailure(error);
} finally {
  report.finished_at = new Date().toISOString();
  writeFileSync(join(out, 'adoption-preparation.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
process.stdout.write(JSON.stringify({ ok: report.ok, source_commit: commit, proof: join(out, 'adoption-preparation.json'), error: report.error ?? null }) + '\n');
if (failure) process.exitCode = 1;
