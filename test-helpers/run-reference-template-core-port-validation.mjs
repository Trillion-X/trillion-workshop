// Diagnostic-only invocation of the candidate's unchanged port-contract owner in a correctly named real checkout.
// The committed candidate literal must be filled before this helper is committed. No source path or command input.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const CANDIDATE = 'fd753fcf1b7124307accff92ac87832aa8b1fd60';
const BASE = 'd8140f3a96cbd649bbd16926149ce83251873df0';
const HISTORICAL = 'e854b028bb7ba2ed3163f9987ca7edf8daf667cd';
const HISTORICAL_VALIDATOR = 'tools/check-a-port-against-its-source/do-work/validate-reference-adaptation-contract.mjs';
const HISTORICAL_VALIDATOR_BLOB = 'e6c4524cb9b38184cc39f111e81aafca018fb557';
const CHECKER = 'tools/check-a-port-against-its-source/do-work/check-a-repository-for-port-contracts.mjs';
const CANONICAL = 'https://github.com/Trillion-X/trillion-workshop.git';
const SHA = /^[0-9a-f]{40}$/;
const [runnerCommit, askedOut, ...extra] = process.argv.slice(2);
assert.ok(SHA.test(runnerCommit ?? '') && SHA.test(CANDIDATE), 'Commit the exact reviewed candidate literal and supply the exact runner commit.');
assert.ok(isAbsolute(askedOut ?? '') && extra.length === 0, 'Supply only the runner commit and native output folder.');
const out = realpathSync(askedOut);
assert.ok(statSync(out).isDirectory());
const candidateRoot = join(out, 'trillion-workshop');
assert.ok(!existsSync(candidateRoot), 'The diagnostic clone destination must be new.');
const deadline = Date.now() + 570000; // Leave the native 600-second manifest time for final reporting and owned cleanup.
const steps = [];
const save = (name, bytes) => writeFileSync(join(out, name), bytes, { flag: 'wx', mode: 0o600 });

function run(id, program, args, cwd, { mostMs = 180000, acceptFailure = false } = {}) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('The diagnostic time budget ended before the next fixed owner call.');
  const at = Date.now();
  const result = spawnSync(program, args, { cwd, encoding: 'utf8', maxBuffer: 32 << 20,
    timeout: Math.min(mostMs, remaining), killSignal: 'SIGTERM', stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = result.stdout ?? '', stderr = result.stderr ?? '';
  save(`${id}.stdout.txt`, stdout);
  save(`${id}.stderr.txt`, stderr);
  steps.push({ id, status: result.status, signal: result.signal, seconds: (Date.now() - at) / 1000,
    error_code: result.error?.code ?? null, stdout: `${id}.stdout.txt`, stderr: `${id}.stderr.txt` });
  if (result.error || result.signal || (!acceptFailure && result.status !== 0)) {
    throw new Error(`${id} did not complete: ${result.error?.code ?? result.signal ?? result.status}; inspect its retained output.`);
  }
  return { ...result, stdout, stderr };
}
const git = (id, root, args, options) => run(id, 'git', ['-C', root, ...args], root, options).stdout.trim();

let report;
try {
  assert.equal(git('runner-head', ROOT, ['rev-parse', 'HEAD']), runnerCommit);
  assert.equal(realpathSync(git('runner-top', ROOT, ['rev-parse', '--show-toplevel'])), ROOT);
  const sourceOrigin = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).repository?.url;
  assert.equal(sourceOrigin, CANONICAL, 'Fetch only this repository declared canonical origin.');
  // This is a standalone clone, not a linked worktree: gitReaders.self uses the checkout's actual basename.
  run('clone-reviewed-source', 'git', ['clone', '--shared', '--no-checkout', ROOT, candidateRoot], out);
  assert.equal(basename(realpathSync(candidateRoot)), 'trillion-workshop');
  git('set-canonical-origin', candidateRoot, ['remote', 'set-url', 'origin', sourceOrigin]);
  git('set-main-fetch', candidateRoot, ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main']);
  git('fetch-real-source-objects', candidateRoot, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin',
    '+refs/heads/main:refs/remotes/origin/main',
    `${CANDIDATE}:refs/diagnostics/reference-template-candidate`,
    `${HISTORICAL}:refs/diagnostics/reference-template-historical`]);
  assert.equal(git('verify-candidate-object', candidateRoot, ['rev-parse', '--verify', `${CANDIDATE}^{commit}`]), CANDIDATE);
  assert.equal(git('verify-base-object', candidateRoot, ['rev-parse', '--verify', `${BASE}^{commit}`]), BASE);
  assert.equal(git('verify-historical-object', candidateRoot, ['rev-parse', '--verify', `${HISTORICAL}^{commit}`]), HISTORICAL);
  assert.equal(git('verify-historical-validator', candidateRoot, ['rev-parse', '--verify', `${HISTORICAL}:${HISTORICAL_VALIDATOR}`]), HISTORICAL_VALIDATOR_BLOB);
  git('check-base-ancestry', candidateRoot, ['merge-base', '--is-ancestor', BASE, CANDIDATE]);
  const canonicalMain = git('canonical-main', candidateRoot, ['rev-parse', '--verify', 'refs/remotes/origin/main']);
  git('checkout-reviewed-candidate', candidateRoot, ['checkout', '--quiet', '--detach', CANDIDATE]);
  assert.equal(git('candidate-head', candidateRoot, ['rev-parse', 'HEAD']), CANDIDATE);
  assert.equal(JSON.parse(readFileSync(join(candidateRoot, 'package.json'), 'utf8')).repository?.url, CANONICAL);
  run('install-candidate-dependencies', 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], candidateRoot);
  assert.equal(git('verify-clean-candidate', candidateRoot, ['status', '--porcelain', '--untracked-files=no']), '');
  const checkerBlob = git('candidate-checker-blob', candidateRoot, ['rev-parse', '--verify', `${CANDIDATE}:${CHECKER}`]);
  const judged = run('original-port-contract-owner', process.execPath, [join(candidateRoot, CHECKER),
    '--root', candidateRoot, '--range', `${BASE}..${CANDIDATE}`,
    '--search-repositories', 'trillion-workshop', '--repositories', JSON.stringify({ 'trillion-workshop': candidateRoot })],
  candidateRoot, { mostMs: 300000, acceptFailure: true });
  // Preserve the owner's original JSON bytes. A nonzero exit, malformed JSON or unjudged range cannot become a pass.
  save('reference-template-core-port-verdict.json', judged.stdout);
  const verdict = JSON.parse(judged.stdout);
  const passed = judged.status === 0 && verdict.valid === true && !verdict.unjudged
    && Array.isArray(verdict.judged) && verdict.judged.length > 0;
  report = { protocol: 'reference-template-core-port-validation/1', runner_commit: runnerCommit,
    reviewed_candidate: CANDIDATE, base_commit: BASE, historical_commit: HISTORICAL,
    historical_validator_blob: HISTORICAL_VALIDATOR_BLOB, canonical_main_commit: canonicalMain,
    checker_blob: checkerBlob, range: `${BASE}..${CANDIDATE}`, repository_name: 'trillion-workshop',
    passed, original_exit: judged.status, judged_files: verdict.judged?.length ?? null,
    verdict_file: 'reference-template-core-port-verdict.json', production_mutation: false, steps };
} catch (error) {
  report = { protocol: 'reference-template-core-port-validation/1', runner_commit: runnerCommit,
    reviewed_candidate: CANDIDATE, base_commit: BASE, historical_commit: HISTORICAL,
    passed: false, production_mutation: false, error: String(error.message).slice(0, 1500), steps };
}
save('reference-template-core-port-validation.json', `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(report)}\n`);
if (!report.passed) process.exitCode = 1;
