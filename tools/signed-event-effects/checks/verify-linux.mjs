// Exercise the original Rust Docker build and tests on the deployment target.
// This starts no service, reads no key and changes no host compiler controls.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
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
function run(id, argv, seconds = 2700) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd: args.root, env: process.env,
    encoding: 'utf8', timeout: seconds * 1000, maxBuffer: 24 * 1024 * 1024 });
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
