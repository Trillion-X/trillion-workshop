// Exercise the original Rust Docker build and tests on the deployment target.
// This starts no service, reads no key and changes no host compiler controls.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
const args = Object.fromEntries(Array.from({ length: (process.argv.length - 2) / 2 }, (_, i) => [
  process.argv[2 + i * 2].replace(/^--/, ''), process.argv[3 + i * 2],
]));
if (!isAbsolute(args.root ?? '') || !isAbsolute(args.out ?? '') || !/^[a-f0-9]{40}$/.test(args.commit ?? '')) {
  throw new Error('An exact reviewed Workshop commit and absolute checkout/output folders are required.');
}
mkdirSync(args.out, { recursive: false });
const receipt = { commit: args.commit, platform: 'linux/amd64', steps: [], ok: false, activated: false };
const context = join(args.root, 'tools/signed-event-effects/rust');
const dockerfile = join(context, 'crates/check-license-online/Dockerfile');
const tag = 'ethos-signed-effects-' + args.commit.slice(0, 12) + '-' + process.pid;
function run(id, argv, seconds = 2700, input) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd: args.root, env: process.env,
    encoding: 'utf8', input, timeout: seconds * 1000, maxBuffer: 24 * 1024 * 1024 });
  const stdout = result.stdout ?? '', stderr = result.stderr ?? '';
  writeFileSync(join(args.out, id + '.log'), stdout + stderr);
  receipt.steps.push({ id, argv, status: result.status, signal: result.signal, error: result.error?.message,
    stdout_bytes: Buffer.byteLength(stdout), stderr_bytes: Buffer.byteLength(stderr),
    stdout_tail: stdout.slice(-12000), stderr_tail: stderr.slice(-12000) });
  if (result.status !== 0) throw new Error(id + ' failed: ' + (result.error?.message ?? 'exit ' + result.status));
  return stdout.trim();
}
try {
  if (run('source-pin', ['git', 'rev-parse', 'HEAD'], 30) !== args.commit) throw new Error('Workshop checkout pin differs.');
  run('linux-rust-tests', ['docker', 'build', '--platform', 'linux/amd64', '--progress=plain', '--target', 'verification',
    '--tag', tag + ':verified', '--file', dockerfile, context]);
  receipt.verified_image = run('verified-image', ['docker', 'image', 'inspect', tag + ':verified', '--format', '{{.Id}}'], 30);
  run('linux-production-image', ['docker', 'build', '--platform', 'linux/amd64', '--progress=plain', '--target', 'runtime',
    '--tag', tag + ':runtime', '--file', dockerfile, context], 600);
  receipt.runtime_image = run('runtime-image', ['docker', 'image', 'inspect', tag + ':runtime', '--format', '{{.Id}}'], 30);
  run('native-commerce-loader', ['docker', 'run', '--rm', '--network', 'none', '--entrypoint',
    '/usr/local/bin/signed-commerce', tag + ':runtime', '--help'], 30);
  run('native-audit-loader', ['docker', 'run', '--rm', '--network', 'none', '--read-only',
    '--cap-drop=ALL', '--security-opt', 'no-new-privileges', '--entrypoint',
    '/usr/local/bin/audit-retained-signed-events', tag + ':runtime', '--help'], 30);
  const fixture = JSON.parse(readFileSync(join(context, 'crates/check-license-online/tests/fixtures/retained-event-audit.json'), 'utf8'));
  const fixtureResult = JSON.parse(run('native-audit-fixture', ['docker', 'run', '--rm', '-i', '--network', 'none',
    '--read-only', '--cap-drop=ALL', '--security-opt', 'no-new-privileges', '--entrypoint',
    '/usr/local/bin/audit-retained-signed-events', tag + ':runtime'], 30, JSON.stringify(fixture.audit_input)));
  if (fixtureResult.result?.envelopes?.signature_valid !== 3
    || fixtureResult.result?.legacy_indexes?.event_matches !== 3
    || fixtureResult.result?.rust_reserialization?.timestamp_text_changed !== 1
    || fixtureResult.result?.rust_reserialization?.signature_valid !== 2
    || fixtureResult.result?.scope?.authority_or_namespace_admission_checked !== false
    || fixtureResult.result?.scope?.state_written_or_migrated !== false) {
    throw new Error('The actual Linux audit fixture did not preserve the expected original-byte proof boundary.');
  }
  const ldd = run('native-audit-ldd', ['docker', 'run', '--rm', '--network', 'none', '--read-only',
    '--entrypoint', '/usr/bin/ldd', tag + ':runtime', '/usr/local/bin/audit-retained-signed-events'], 30);
  if (ldd.includes('not found')) throw new Error('The runtime image is missing an audit program library.');
  const outputDirectory = join(args.root, '.proof/signed-event-effects/built/native');
  mkdirSync(outputDirectory, { recursive: true });
  const auditProgram = join(outputDirectory, 'audit-retained-signed-events');
  const extractionContainer = tag + '-audit-artifact';
  let extractionCreated = false;
  try {
    run('audit-artifact-container', ['docker', 'create', '--name', extractionContainer, '--network', 'none',
      '--entrypoint', '/usr/local/bin/audit-retained-signed-events', receipt.runtime_image, '--help'], 30);
    extractionCreated = true;
    run('audit-artifact-copy', ['docker', 'cp', extractionContainer + ':/usr/local/bin/audit-retained-signed-events', auditProgram], 30);
  } finally {
    if (extractionCreated) run('audit-artifact-container-remove', ['docker', 'rm', '-f', extractionContainer], 30);
  }
  chmodSync(auditProgram, 0o755);
  const auditBytes = readFileSync(auditProgram);
  if (auditBytes.subarray(0, 4).toString('hex') !== '7f454c46' || auditBytes[4] !== 2
    || auditBytes[5] !== 1 || auditBytes.readUInt16LE(18) !== 62) {
    throw new Error('The exported audit program is not the verified ELF Linux x86_64 artifact.');
  }
  receipt.audit_program = { path: auditProgram, bytes: auditBytes.length,
    sha256: createHash('sha256').update(auditBytes).digest('hex'), ldd, fixture_result: fixtureResult.result };
  receipt.ok = true;
} catch (error) {
  receipt.error = error.message;
  process.exitCode = 1;
} finally {
  const path = join(args.out, 'verification.json');
  writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ ok: receipt.ok, receipt: path, verified_image: receipt.verified_image,
    runtime_image: receipt.runtime_image, activated: false, error: receipt.error }) + '\n');
}
