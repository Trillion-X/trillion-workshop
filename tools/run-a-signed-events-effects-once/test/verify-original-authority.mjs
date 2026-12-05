// Run only the original service's fixture tests in an isolated, pinned checkout.
// This never reads a production signing seed or contacts the deployed authority.
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';

const args = Object.fromEntries(Array.from({ length: (process.argv.length - 2) / 2 }, (_, index) => [
  process.argv[2 + index * 2].replace(/^--/, ''), process.argv[3 + index * 2],
]));
if (!isAbsolute(args.repository ?? '') || !isAbsolute(args.out ?? '') || !isAbsolute(args.patch ?? '') || !isAbsolute(args.work ?? '')
  || !/^[a-f0-9]{40}$/.test(args.commit ?? '')) throw new Error('Absolute source, patch, work and output paths and an exact source commit are required.');
const within = (parent, child) => resolve(child) === resolve(parent) || resolve(child).startsWith(resolve(parent) + sep);
if (within(args.out, args.work) || within(args.repository, args.work)) throw new Error('The work directory must be outside the artifact output and original repository.');

await mkdir(args.out, { recursive: false });
const checkout = join(args.work, 'source');
const target = join(args.work, 'target');
const receipt = { repository: args.repository, commit: args.commit, work: args.work, checkout, target, patch: args.patch, steps: [], ok: false };
const receiptPath = join(args.out, 'verification.json');
// The inherited sccache compiler wrapper creates a Unix-domain reply socket in
// TMPDIR. A deeply nested clean-checkout path exceeds macOS SUN_LEN before rustc
// can run. Keep this run's temporary socket directory short; retain the original
// RUSTC_WRAPPER, byte-budget check and heavy-work admission unchanged.
const compilerTemp = await mkdtemp('/tmp/ethos-authority-');
// Keep the proof receipt bounded; source and build products remain in --work.
const outputTail = value => (value ?? '').slice(-16 * 1024);

function run(id, program, argv, cwd, seconds = 900) {
  const result = spawnSync(program, argv, { cwd, encoding: 'utf8', timeout: seconds * 1000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, CARGO_TARGET_DIR: target, TMPDIR: compilerTemp } });
  const step = { id, program, argv, status: result.status, signal: result.signal,
    stdout: outputTail(result.stdout), stderr: outputTail(result.stderr),
    stdout_bytes: Buffer.byteLength(result.stdout ?? ''), stderr_bytes: Buffer.byteLength(result.stderr ?? ''), error: result.error?.message };
  receipt.steps.push(step);
  if (result.status !== 0) throw new Error(`${id} failed: ${result.error?.message ?? `exit ${result.status}`}`);
  return result.stdout;
}

try {
  await mkdir(args.work, { recursive: true });
  run('clone-original-repository', 'git', ['clone', '--no-hardlinks', '--local', '--no-checkout', args.repository, checkout], args.work, 120);
  run('pin-original-source', 'git', ['checkout', '--detach', args.commit], checkout, 120);
  if (run('read-source-pin', 'git', ['rev-parse', 'HEAD'], checkout, 30).trim() !== args.commit) throw new Error('Original source pin changed.');
  run('check-reviewed-patch', 'git', ['apply', '--check', args.patch], checkout, 30);
  run('apply-reviewed-patch', 'git', ['apply', args.patch], checkout, 30);
  run('genuine-authority-routes', 'cargo', ['test', '--locked', '-p', 'check-license-online', '--test', 'signed_event_effect_routes_test'], checkout);
  run('original-core-signing-helper', 'cargo', ['test', '--locked', '-p', 'check-license-online', '--lib', 'signed_event_admission'], checkout);
  receipt.ok = true;
} catch (error) {
  receipt.error = error.message;
  process.exitCode = 1;
} finally {
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2));
  await rm(compilerTemp, { recursive: true, force: true });
  process.stdout.write(JSON.stringify({ ok: receipt.ok, receipt: receiptPath, steps: receipt.steps.map(({ id, status }) => ({ id, status })), error: receipt.error }) + '\n');
}
