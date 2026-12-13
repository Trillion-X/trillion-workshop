// Exact private-input Python verification. No content run, deployment or account writer is invoked.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { gunzipSync } from 'node:zlib';

const [commit, bundlePath, bundleSha256, out, ...extra] = process.argv.slice(2);
assert.match(commit ?? '', /^[0-9a-f]{40}$/);
assert.ok(isAbsolute(bundlePath ?? '') && isAbsolute(out ?? '') && extra.length === 0);
assert.match(bundleSha256 ?? '', /^[0-9a-f]{64}$/);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const report = {
  protocol: 'native-private-python-checks/1', started_at: new Date().toISOString(), ok: false,
  source_commit: commit, private_input_sha256: bundleSha256,
  scope: 'Actual sequential native Python executions on exact retained inputs and isolated negatives. No content run, accepted answer, production write, publication, semantic approval or whole-workflow verdict.',
  machine: { platform: process.platform, architecture: process.arch, node: process.version,
    logical_cores: cpus().length, load_average: loadavg(), free_memory_bytes: freemem(), total_memory_bytes: totalmem() },
  concurrency: 1, programs: {}, cases: [], business_steps_executed: false, database_writes: false,
};
let failed;
try {
  assert.equal(process.platform, 'darwin', 'This proof must run on the actual Mac.');
  const checkedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(checkedCommit, commit);
  const verifierPath = 'tools/workflows/checks/verify-private-python-checks.mjs';
  const manifestPath = 'checks/private-topic-opening-python-native.json';
  execFileSync('git', ['ls-files', '--error-unmatch', '--', verifierPath, manifestPath], { encoding: 'utf8' });
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', verifierPath, manifestPath], { encoding: 'utf8' }), '');
  report.source = [verifierPath, manifestPath].map(path => ({ path,
    git_blob: execFileSync('git', ['rev-parse', `${commit}:${path}`], { encoding: 'utf8' }).trim(),
    sha256: sha256(readFileSync(path)) }));
  const staged = readFileSync(bundlePath);
  assert.ok(staged.length < 1024 * 1024);
  assert.equal(sha256(staged), bundleSha256, 'The private staged document changed.');
  const envelope = JSON.parse(staged.toString('utf8'));
  assert.equal(envelope.protocol, 'private-python-checks-envelope/1');
  assert.equal(envelope.encoding, 'gzip-base64');
  const decoded = gunzipSync(Buffer.from(envelope.content, 'base64'), { maxOutputLength: 2 * 1024 * 1024 });
  assert.equal(decoded.length, envelope.decoded_bytes);
  assert.equal(sha256(decoded), envelope.decoded_sha256);
  report.private_input = { path: bundlePath, bytes: staged.length, sha256: bundleSha256,
    decoded_bytes: decoded.length, decoded_sha256: envelope.decoded_sha256 };
  const payload = JSON.parse(decoded.toString('utf8'));
  assert.equal(payload.protocol, 'private-python-checks/1');
  assert.equal(Object.keys(payload.programs).length, 4);
  assert.equal(Object.keys(payload.inputs).length, 12);
  assert.equal(payload.cases.length, 18);

  const foundHost = spawnSync('/usr/bin/which', ['wf'], { encoding: 'utf8', timeout: 10000 });
  if (foundHost.status === 0 && isAbsolute(foundHost.stdout.trim()) && !foundHost.stdout.trim().includes('\n')) {
    const hostPath = foundHost.stdout.trim();
    const hostRealPath = realpathSync(hostPath);
    const info = spawnSync(hostPath, ['build-info'], { encoding: 'utf8', timeout: 10000, maxBuffer: 65536 });
    let parsed = null;
    try { parsed = JSON.parse(info.stdout); } catch { /* An older host may not expose this read-only command. */ }
    report.workflow_host_in_this_environment = { resolved_path: hostPath, real_path: hostRealPath,
      executable_sha256: sha256(readFileSync(hostRealPath)), build_info_exit: info.status,
      build_info: parsed, build_info_available: parsed?.protocol === 'workflow-host-build/1',
      build_info_stdout: info.stdout, build_info_stderr: info.stderr };
  } else {
    report.workflow_host_in_this_environment = { resolved: false, which_exit: foundHost.status };
  }

  // This is the bare-program resolution used by workflow-host run_program_here:
  // /usr/bin/which python3, then inherited PATH. No private interpreter path is guessed.
  const resolved = execFileSync('/usr/bin/which', ['python3'], { encoding: 'utf8' }).trim();
  assert.ok(isAbsolute(resolved) && !resolved.includes('\n'));
  const executable = realpathSync(resolved);
  const executableBefore = sha256(readFileSync(executable));
  const identityProgram = 'import json,platform,sys; print(json.dumps({"executable":sys.executable,"version":sys.version,"implementation":sys.implementation.name,"platform":platform.system(),"machine":platform.machine(),"prefix":sys.prefix,"base_prefix":sys.base_prefix}))';
  const identity = spawnSync(resolved, ['-I', '-c', identityProgram], { encoding: 'utf8', timeout: 10000, maxBuffer: 65536 });
  assert.equal(identity.status, 0); assert.equal(identity.signal, null); assert.equal(identity.error, undefined);
  report.python = { resolved_path: resolved, real_path: executable, executable_sha256: executableBefore,
    identity: JSON.parse(identity.stdout), stderr: identity.stderr,
    resolution: '/usr/bin/which python3 using inherited clean-checkout-owner PATH; same resolution rule as the inspected workflow-host source, not a claim that distinct host environments have identical PATH.' };
  for (const [name, program] of Object.entries(payload.programs)) {
    assert.match(name, /^(opening|topic)_(original|candidate)$/);
    assert.equal(typeof program.source, 'string');
    assert.equal(sha256(Buffer.from(program.source)), program.sha256);
    report.programs[name] = { bytes: Buffer.byteLength(program.source), sha256: program.sha256 };
  }
  for (const [name, input] of Object.entries(payload.inputs)) {
    assert.equal(sha256(Buffer.from(input.stdin)), input.sha256, `Input ${name} changed.`);
    JSON.parse(input.stdin);
  }
  const names = new Set();
  for (const test of payload.cases) {
    assert.ok(!names.has(test.name)); names.add(test.name);
    const program = payload.programs[test.program]; const input = payload.inputs[test.input];
    assert.ok(program && input);
    const began = Date.now();
    const result = spawnSync(resolved, ['-I', '-c', program.source], {
      input: input.stdin, encoding: 'utf8', timeout: 10000, maxBuffer: 2 * 1024 * 1024,
    });
    const observed = { name: test.name, program: test.program, program_sha256: program.sha256,
      input: test.input, input_sha256: input.sha256, input_kind: input.kind,
      elapsed_ms: Date.now() - began, exit_code: result.status, signal: result.signal,
      error: result.error ? { code: result.error.code, message: result.error.message } : null,
      stdout: result.stdout, stderr: result.stderr, matches_reference: false };
    report.cases.push(observed);
    assert.equal(result.status, 0, test.name); assert.equal(result.signal, null, test.name); assert.equal(result.error, undefined, test.name);
    observed.output = JSON.parse(result.stdout);
    assert.deepEqual(observed.output, test.expected_output, `${test.name} differs from the retained local reference.`);
    const problems = test.program.startsWith('opening') ? observed.output.unfilled : observed.output.problems;
    assert.equal(Array.isArray(problems) && problems.length > 0, test.expected_problems);
    observed.matches_reference = true;
  }
  report.python.executable_sha256_after = sha256(readFileSync(executable));
  assert.equal(report.python.executable_sha256_after, executableBefore);
  assert.equal(sha256(readFileSync(bundlePath)), bundleSha256);
  report.private_input_unchanged_after = true;
  report.machine_after = { load_average: loadavg(), free_memory_bytes: freemem() };
  report.ok = true;
} catch (error) {
  failed = error;
  report.error = { code: error.code ?? null, message: error.message };
} finally {
  report.finished_at = new Date().toISOString();
  writeFileSync(join(out, 'native-python-checks.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
process.stdout.write(JSON.stringify({ ok: report.ok, checked_cases: report.cases.length,
  source_commit: commit, proof: join(out, 'native-python-checks.json'), error: report.error ?? null }) + '\n');
if (failed) process.exitCode = 1;
