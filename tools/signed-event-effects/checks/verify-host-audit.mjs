// Build and exercise the same original Rust audit on its intended Darwin host.
// Only pinned source and synthetic fixtures are read. No retained records, keys,
// installed sources or production services are opened or changed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
const [root, out, commit] = process.argv.slice(2);
assert(isAbsolute(root ?? '') && isAbsolute(out ?? '') && /^[a-f0-9]{40}$/.test(commit ?? ''));
assert.equal(process.platform, 'darwin', 'Build on the Mac that will run the audit');
mkdirSync(out, { recursive: false });
const receipt = { commit, steps: [], ok: false, activated: false };
const context = join(root, 'tools/signed-event-effects/rust');
const target = join(root, '.proof/signed-event-effects/host-target');
let compilerTmp;
function run(id, argv, seconds, input) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd: root,
    env: { ...process.env, CARGO_TERM_COLOR: 'never', GIT_OPTIONAL_LOCKS: '0',
      ...(compilerTmp ? { TMPDIR: compilerTmp, TMP: compilerTmp, TEMP: compilerTmp } : {}) },
    encoding: 'utf8', input, timeout: seconds * 1000, maxBuffer: 24 * 1024 * 1024 });
  const stdout = result.stdout ?? '', stderr = result.stderr ?? '';
  writeFileSync(join(out, id + '.log'), stdout + stderr);
  receipt.steps.push({ id, status: result.status, signal: result.signal,
    error: result.error?.message, stdout_bytes: Buffer.byteLength(stdout),
    stderr_bytes: Buffer.byteLength(stderr) });
  if (result.status !== 0) throw new Error(id + ' failed: ' + (result.error?.message ?? 'exit ' + result.status));
  return stdout.trim();
}
try {
  assert.equal(run('source-pin', ['git', 'rev-parse', 'HEAD'], 30), commit);
  assert.equal(run('source-clean', ['git', 'status', '--porcelain', '--untracked-files=no',
    '--', 'tools/signed-event-effects'], 30), '');
  const host = run('rust-host', ['rustc', '-vV'], 30).match(/^host: (.+)$/m)?.[1];
  const arch = { 'aarch64-apple-darwin': 'arm64', 'x86_64-apple-darwin': 'x64' }[host];
  assert(arch, 'An installed native Darwin Rust toolchain is required');
  receipt.rust_host = host;
  receipt.platform = 'darwin/' + arch;
  // The inherited compiler-budget wrapper uses sccache's startup Unix socket.
  // Long sandbox temp paths exceed Darwin's sun_path limit. Shorten only this
  // run's private temporary directory; preserve the wrapper and cache daemon.
  compilerTmp = realpathSync(mkdtempSync('/tmp/ethos-audit-'));
  assert(Buffer.byteLength(compilerTmp) < 48, 'Compiler temporary path is too long');
  const common = ['--locked', '--release', '--manifest-path', join(context, 'Cargo.toml'),
    '--package', 'check-license-online', '--target', host, '--target-dir', target];
  const tests = run('host-audit-tests', ['cargo', 'test', ...common, '--lib',
    'retained_event_audit::tests'], 1800);
  assert.match(tests, /test result: ok\. 6 passed; 0 failed; 0 ignored/);
  run('host-audit-build', ['cargo', 'build', ...common, '--bin', 'audit-retained-signed-events'], 1800);
  const outputDirectory = join(root, '.proof/signed-event-effects/built/native');
  mkdirSync(outputDirectory, { recursive: true });
  const program = join(outputDirectory, 'audit-retained-signed-events');
  copyFileSync(join(target, host, 'release', 'audit-retained-signed-events'), program);
  chmodSync(program, 0o755);
  const bytes = readFileSync(program);
  assert(bytes.length >= 32 && bytes.readUInt32LE(0) === 0xfeedfacf, 'Expected native Mach-O 64');
  assert.equal(bytes.readUInt32LE(4), arch === 'arm64' ? 0x0100000c : 0x01000007);
  const runtimeLibraries = run('host-audit-libraries', ['/usr/bin/otool', '-L', program], 30);
  const fixture = JSON.parse(readFileSync(join(context,
    'crates/check-license-online/tests/fixtures/retained-event-audit.json'), 'utf8'));
  const answer = JSON.parse(run('host-audit-fixture', [program], 30, JSON.stringify(fixture.audit_input))).result;
  assert.equal(answer.envelopes.signature_valid, 3);
  assert.equal(answer.envelopes.signature_invalid, 0);
  assert.equal(answer.legacy_indexes.event_matches, 3);
  assert.equal(answer.legacy_indexes.idempotency_matches, 3);
  assert.equal(answer.rust_reserialization.timestamp_text_changed, 1);
  assert.equal(answer.rust_reserialization.signature_valid, 2);
  assert.equal(answer.scope.authority_or_namespace_admission_checked, false);
  assert.equal(answer.scope.state_written_or_migrated, false);
  receipt.audit_program = { path: program, bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    runtime_libraries: runtimeLibraries, fixture_result: answer };
  receipt.ok = true;
} catch (error) {
  receipt.error = error.message;
  process.exitCode = 1;
} finally {
  if (compilerTmp) {
    try { rmSync(compilerTmp, { recursive: true, force: true }); }
    catch (error) { receipt.ok = false; receipt.error = 'Compiler temporary cleanup failed: ' + error.message; process.exitCode = 1; }
  }
  const path = join(out, 'verification.json');
  writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ ok: receipt.ok, receipt: path, platform: receipt.platform,
    activated: false, error: receipt.error }) + '\n');
}
