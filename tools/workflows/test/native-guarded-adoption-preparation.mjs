// Actual native READ-ONLY canonical adoption preparation, plus explicitly synthetic pg_temp rollback cases.
// This check program never invokes apply against a canonical recipe.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [commit, requestPath, out, dependencyRoot, ...extra] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !isAbsolute(out ?? '') || !isAbsolute(dependencyRoot ?? '') || extra.length)
  throw new Error('Exact source commit, reviewed request, output and dependency folders are required.');
const report = { scope: 'Read-only preparation of the exact canonical correction plus synthetic PostgreSQL temporary rollback controls; no canonical application or full E2E verdict',
  started_at: new Date().toISOString(), source_commit: commit, request_path: requestPath, ok: false,
  canonical_mutations: false, temporary_fixture_mutations: true, business_steps_executed: false,
  capacity: { logical_cores: cpus().length, load_average: loadavg(), free_memory_bytes: freemem(), total_memory_bytes: totalmem() }, node: process.version };
let failure;
try {
  const pkg = JSON.parse(readFileSync(join(dependencyRoot, '@noble', 'hashes', 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@noble/hashes'); assert.equal(pkg.version, '2.4.0');
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  const link = join(root, 'node_modules', '@noble'), target = join(dependencyRoot, '@noble');
  if (existsSync(link)) assert.equal(realpathSync(link), realpathSync(target)); else symlinkSync(target, link, 'dir');
  report.dependency = { name: pkg.name, version: pkg.version };
  const owner = await import('../do-work/correct-a-stored-step-on-this-computer.mjs');
  const adoption = await import('../do-work/adopt-reviewed-correction-with-backup.mjs');
  const { hash } = await import('../do-work/correct-checks-read-bindings.mjs');
  const { syntheticPostgresFixtures } = await import('./guarded-adoption-postgres-fixtures.mjs');
  const payload = owner.readReviewedPayload(owner.requestInSource(root, requestPath, commit), root);
  assert.ok(payload.private_input);
  const admitted = adoption.admittedAdoptionSource(root, requestPath, payload.request.correction_name, commit, execFileSync, payload.private_input);
  const proofFiles = ['tools/workflows/test/native-guarded-adoption-preparation.mjs', 'tools/workflows/test/guarded-adoption-postgres-fixtures.mjs',
    'tools/workflows/test/adopt-reviewed-correction-with-backup.test.mjs', 'checks/guarded-adoption-preparation-native.json'];
  const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git(['ls-files', '--error-unmatch', '--', ...proofFiles]);
  assert.equal(git(['status', '--porcelain', '--untracked-files=all', '--', ...proofFiles]), '');
  admitted.files.push(...proofFiles.map(path => ({ path, git_blob: git(['rev-parse', `${commit}:${path}`]) })));
  report.admitted_source = admitted;
  const tests = spawnSync(process.execPath, ['--test', 'tools/workflows/test/adopt-reviewed-correction-with-backup.test.mjs'],
    { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000 });
  const text = String(tests.stdout ?? '') + String(tests.stderr ?? '');
  writeFileSync(join(out, 'focused-tests.txt'), text, { flag: 'wx' });
  report.tests = { status: tests.status, signal: tests.signal, error: tests.error?.code ?? null, log_bytes: Buffer.byteLength(text) };
  assert.equal(tests.status, 0); assert.equal(tests.signal, null); assert.equal(tests.error, undefined);
  const native = owner.nativeAsk();
  report.native_calls = [];
  const ask = input => {
    const result = native(input);
    report.native_calls.push({ database: input.database, sql_sha256: input.sql ? hash(input.sql) : null,
      statement_sql_sha256: input.statements?.map(s => hash(s.sql)) ?? null,
      input_bytes: Buffer.byteLength(JSON.stringify(input)), error: result?.error ?? null,
      statements_answered: result?.result?.statements?.length ?? null });
    return result;
  };
  const plan = await adoption.prepareAdoption(payload.request, { source: admitted, ask, loadRule: payload.loadRule });
  assert.equal(plan.summary.mutation_attempted, false); assert.equal(plan.summary.read_only, true);
  assert.equal(plan.summary.owner_completed, false); assert.equal(plan.summary.owner_stopped_before_mutation, true);
  assert.equal(plan.summary.planned_definition_sha256, payload.request.reviewed_head.corrected_definition_sha256);
  assert.equal(plan.statements[2].sql, plan.mutation.sql); assert.deepEqual(plan.statements[2].params, plan.mutation.params);
  report.preparation = plan.summary;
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
    rawCases.push({ name: item.name, expected: item.expected, request: item.input, result });
    const statements = result?.result?.statements;
    assert.ok(Array.isArray(statements));
    if (item.expected === 'pass') {
      assert.equal(result.error, undefined);
      assert.equal(statements.length, item.input.statements.length);
      assert.equal(statements.at(-1).rows[0].verified_exact_receipt, 1);
    } else {
      const at = item.expected === 'claim-head-refusal' ? item.guard_index : item.expected === 'backup-refusal' ? item.backup_index : item.receipt_index;
      assert.ok(result.error); assert.equal(statements.length, at + 1, 'The actual native owner must stop at the first refusal, before any later statement.');
      assert.equal(statements.at(-1).statement, at); assert.match(statements.at(-1).error, /division by zero/i);
    }
    report.temporary_postgres_cases.push({ name: item.name, expected: item.expected, passed_expected_control: true,
      statements_answered: statements.length, final_statement: statements.at(-1).statement,
      owner_statement_reached: statements.some(s => s.statement === item.owner_index), transaction_requested: 'rollback' });
    // Preserve every completed case even if a later fixture or transport fails.
    writeFileSync(join(out, 'temporary-postgres-cases.json'), JSON.stringify({ scope: fixtures.scope, cases: rawCases }, null, 2) + '\n');
  }
  const final = owner.guardedRows(payload.request, ask, plan.summary.recipe)(
    'select md5(to_jsonb(w)::text) as row_md5,kept_at::text as read_kept_at from public.workflow_recipes w where recipe=$1', [plan.summary.recipe]);
  assert.equal(final.length, 1); assert.equal(final[0].row_md5, payload.request.reviewed_head.original_row_md5);
  assert.equal(final[0].read_kept_at, plan.summary.original_read_kept_at);
  report.final_original = final[0]; report.ok = true;
} catch (error) {
  failure = error; report.error = { code: error.code ?? null, message: error.message };
} finally {
  report.finished_at = new Date().toISOString();
  writeFileSync(join(out, 'adoption-preparation.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
process.stdout.write(JSON.stringify({ ok: report.ok, source_commit: commit, proof: join(out, 'adoption-preparation.json'), error: report.error ?? null }) + '\n');
if (failure) process.exitCode = 1;
