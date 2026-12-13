// Read-only native admission proof for an exact private correction; this program has no apply mode.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { verifyPreparedHashResolution } from './verify-prepared-hash-resolution.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [commit, requestPath, out, dependencyRoot, ...extra] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !isAbsolute(out ?? '') || !isAbsolute(dependencyRoot ?? '') || extra.length) throw new Error('Exact source commit, reviewed request, output and dependency folders are required.');
const report = { scope: 'Actual private correction admission and read-only native inspect; no recipe apply, business-step execution or full E2E claim', started_at: new Date().toISOString(), ok: false,
  source_commit: commit, request_path: requestPath, database_writes: false, business_steps_executed: false,
  capacity: { logical_cores: cpus().length, load_average: loadavg(), free_memory_bytes: freemem(), total_memory_bytes: totalmem() }, node: process.version };
let failure;
try {
  const packagePath = join(dependencyRoot, '@noble', 'hashes', 'package.json');
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
  assert.equal(pkg.name, '@noble/hashes'); assert.equal(pkg.version, '2.4.0');
  const dependencyProof = JSON.parse(readFileSync(join(dirname(dependencyRoot), 'dependency-verification.json'), 'utf8'));
  const sourceLock = execFileSync('git', ['--no-replace-objects', '-C', root, 'rev-parse', `${commit}:package-lock.json`], { encoding: 'utf8' }).trim();
  assert.equal(dependencyProof.source_commit, commit); assert.equal(dependencyProof.source_lock_git_blob, sourceLock);
  assert.equal(dependencyProof.dependency.name, pkg.name); assert.equal(dependencyProof.dependency.version, pkg.version);
  assert.equal(dependencyProof.installer.status, 0); assert.equal(dependencyProof.installer.scripts_disabled, true);
  assert.equal(dependencyProof.installed_lock_matches_reviewed_entry, true);
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  const link = join(root, 'node_modules', '@noble'); const target = join(dependencyRoot, '@noble');
  if (existsSync(link)) assert.equal(realpathSync(link), realpathSync(target), 'Do not replace a different dependency source.');
  else symlinkSync(target, link, 'dir');
  report.dependency = { ...dependencyProof, actual_import_resolution: verifyPreparedHashResolution(root, dependencyRoot) };
  const owner = await import('../do-work/correct-a-stored-step-on-this-computer.mjs');
  const { hash } = await import('../do-work/correct-checks-read-bindings.mjs');
  const path = owner.requestInSource(root, requestPath, commit);
  const payload = await owner.readReviewedPayload(path, root);
  assert.ok(payload.private_input, 'This check must exercise the actual private reference path.');
  const admitted = owner.admittedSource(root, requestPath, payload.request.correction_name, commit, execFileSync, payload.private_input);
  const tested = ['tools/workflows/test/correct-a-stored-step-on-this-computer.test.mjs', 'tools/workflows/test/correct-reviewed-private-parts.test.mjs', 'tools/workflows/test/correct-original-read-token.test.mjs', 'tools/workflows/test/verify-prepared-hash-resolution.test.mjs', 'tools/workflows/test/darwin-private-acl.test.mjs'];
  const proofSources = [...tested, 'tools/workflows/test/native-reviewed-private-correction.mjs', 'tools/workflows/test/prepare-reviewed-hash-dependency.mjs', 'tools/workflows/test/verify-prepared-hash-resolution.mjs', 'checks/reviewed-private-correction-native.json', 'tools/workflows/test/darwin-private-acl.mac-fixture.mjs'];
  const git = args => execFileSync('git', ['--no-replace-objects', '-C', root, ...args], { encoding: 'utf8' }).trim();
  git(['ls-files', '--error-unmatch', '--', ...proofSources]);
  assert.equal(git(['status', '--porcelain', '--untracked-files=all', '--', ...proofSources]), '');
  admitted.files.push(...proofSources.map(file => ({ path: file, git_blob: git(['rev-parse', `${commit}:${file}`]) })));
  report.admitted_source = admitted;
  if (process.platform === 'darwin') {
    const aclFixture = spawnSync(process.execPath, ['tools/workflows/test/darwin-private-acl.mac-fixture.mjs'], { cwd: root, encoding: 'utf8', maxBuffer: 16384, timeout: 60000, killSignal: 'SIGKILL' });
    assert.equal(aclFixture.status, 0, 'Disposable Darwin ACL fixture must pass before private qualification.');
    assert.equal(aclFixture.signal, null); assert.equal(aclFixture.error, undefined);
    report.darwin_acl = JSON.parse(aclFixture.stdout);
    assert.equal(report.darwin_acl.passed, true);
  } else {
    report.darwin_acl = { executed: false, reason: 'Not a Darwin host; no Mac ACL proof is asserted.' };
  }
  const testedProcess = spawnSync(process.execPath, ['--test', ...tested], { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 120000 });
  const testText = String(testedProcess.stdout ?? '') + String(testedProcess.stderr ?? '');
  writeFileSync(join(out, 'focused-tests.txt'), testText, { flag: 'wx' });
  report.tests = { status: testedProcess.status, signal: testedProcess.signal, error: testedProcess.error?.code ?? null, log_bytes: Buffer.byteLength(testText) };
  assert.equal(testedProcess.status, 0); assert.equal(testedProcess.signal, null); assert.equal(testedProcess.error, undefined);
  const native = owner.nativeAsk();
  report.native_sql_calls = [];
  const ask = input => {
    const result = native(input);
    report.native_sql_calls.push({ database: input.database, statements: input.statements?.map(one => ({ sql_sha256: hash(one.sql), params_sha256: hash(one.params) })),
      result_error: result?.error ?? null, statements_answered: result?.result?.statements?.length ?? null });
    return result;
  };
  const deps = { source: admitted, ask, loadRule: payload.loadRule };
  const before = await owner.runCorrection('inspect', payload.request, deps);
  assert.equal(before.read_only, true); assert.equal(before.mutation_attempted, false);
  assert.equal(before.planned_definition_sha256, payload.request.reviewed_head.corrected_definition_sha256);
  assert.equal(Object.hasOwn(before, 'claim_key'), false);
  assert.equal(JSON.stringify(before).includes(payload.request.claim_key), false);
  report.before = before;
  const controls = [
    ['stale-full-row', { ...payload.request, reviewed_head: { ...payload.request.reviewed_head, original_row_md5: '0'.repeat(32) } }, 'current_claim_refused'],
    ['wrong-claim-key', { ...payload.request, claim_key: payload.request.claim_key + '-stale' }, 'current_claim_refused'],
    ['different-complete-candidate', { ...payload.request, reviewed_head: { ...payload.request.reviewed_head, corrected_definition_sha256: '0'.repeat(64) } }, 'reviewed_candidate_differs'],
  ];
  report.controls = [];
  for (const [name, request, expected] of controls) {
    let refusal;
    try { await owner.runCorrection('inspect', request, deps); } catch (error) { refusal = { code: error.code ?? null, message: error.message }; }
    assert.ok(refusal, `${name} must refuse, never become a passing inspect.`);
    assert.ok(refusal.code === expected || refusal.message === expected, `${name} refused for a different reason.`);
    report.controls.push({ name, expected, refused: true, ...refusal });
  }
  const after = await owner.runCorrection('inspect', payload.request, deps);
  assert.equal(Object.hasOwn(after, 'claim_key'), false);
  assert.equal(JSON.stringify(after).includes(payload.request.claim_key), false);
  assert.equal(after.before_definition_sha256, before.before_definition_sha256);
  assert.equal(after.before_input_schema_sha256, before.before_input_schema_sha256);
  assert.equal(after.before_source_sha256, before.before_source_sha256);
  assert.equal(after.planned_definition_sha256, before.planned_definition_sha256);
  report.after = after; report.unchanged_after = true; report.ok = true;
} catch (error) {
  failure = error; report.error = { code: error.code ?? null, message: error.message };
} finally {
  report.finished_at = new Date().toISOString();
  writeFileSync(join(out, 'private-correction-inspection.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
process.stdout.write(JSON.stringify({ ok: report.ok, source_commit: commit, proof: join(out, 'private-correction-inspection.json'), error: report.error ?? null }) + '\n');
if (failure) process.exitCode = 1;
