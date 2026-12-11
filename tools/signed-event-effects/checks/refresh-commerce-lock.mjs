// Resolve the declared ICU addition through the original Docker build owner.
// No compilation, key read or service start. Never update a retained version.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
const args = Object.fromEntries(Array.from({ length: (process.argv.length - 2) / 2 }, (_, i) => [
  process.argv[2 + i * 2].replace(/^--/, ''), process.argv[3 + i * 2],
]));
if (!isAbsolute(args.root ?? '') || !isAbsolute(args.out ?? '') || !/^[a-f0-9]{40}$/.test(args.commit ?? '')) {
  throw new Error('Use an exact reviewed Workshop commit and absolute clean-checkout/output folders.');
}
mkdirSync(args.out, { recursive: false });
const receipt = { commit: args.commit, ok: false, compilation_run: false, activated: false };
const context = join(args.root, 'tools/signed-event-effects/rust');
const before = readFileSync(join(context, 'Cargo.lock'), 'utf8');
function run(id, argv, seconds) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd: args.root, env: process.env, encoding: 'utf8',
    timeout: seconds * 1000, maxBuffer: 4 * 1024 * 1024 });
  writeFileSync(join(args.out, id + '.log'), (result.stdout ?? '') + (result.stderr ?? ''));
  if (result.status !== 0) throw new Error(`${id} failed: ${result.error?.message ?? result.status}`);
  return result.stdout.trim();
}
function packages(lock) {
  if (/^\[\[(?!package\]\])/m.test(lock)) throw new Error('Review the non-package lockfile section explicitly.');
  return lock.split(/^\[\[package\]\]\r?\n/m).slice(1).map(block => {
    const field = name => block.match(new RegExp('^' + name + ' = "([^"\\r\\n]*)"$', 'm'))?.[1];
    const row = { name: field('name'), version: field('version'), source: field('source') ?? '', checksum: field('checksum') ?? '' };
    if (!row.name || !row.version) throw new Error('Unexpected package identity in generated lockfile.');
    return row;
  });
}
try {
  if (run('source-pin', ['git', 'rev-parse', 'HEAD'], 30) !== args.commit) throw new Error('Workshop source pin differs.');
  const resolved = join(args.out, 'resolved');
  run('resolve-lock', ['docker', 'build', '--platform', 'linux/amd64', '--progress=plain',
    '--target', 'commerce-lockfile', '--output', 'type=local,dest=' + resolved,
    '--file', join(context, 'crates/check-license-online/Dockerfile'), context], 780);
  const after = readFileSync(join(resolved, 'Cargo.lock'), 'utf8');
  const old = packages(before), current = packages(after);
  const key = row => JSON.stringify([row.name, row.version, row.source]);
  const byKey = new Map(old.map(row => [key(row), row]));
  const oldNames = new Set(old.map(row => row.name));
  const changed = current.filter(row => oldNames.has(row.name)
    && (!byKey.has(key(row)) || byKey.get(key(row)).checksum !== row.checksum));
  if (changed.length) throw new Error('The resolver changed retained package versions/checksums: ' + JSON.stringify(changed));
  const currentKeys = new Set(current.map(key));
  receipt.added = current.filter(row => !byKey.has(key(row)));
  receipt.unused_removed = old.filter(row => !currentKeys.has(key(row)));
  receipt.before_sha256 = createHash('sha256').update(before).digest('hex');
  receipt.after_sha256 = createHash('sha256').update(after).digest('hex');
  receipt.before_bytes = Buffer.byteLength(before);
  receipt.after_bytes = Buffer.byteLength(after);
  receipt.output = 'resolved/Cargo.lock';
  receipt.ok = true;
} catch (error) {
  receipt.error = error.message;
  process.exitCode = 1;
} finally {
  writeFileSync(join(args.out, 'verification.json'), JSON.stringify(receipt, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ ok: receipt.ok, commit: receipt.commit, receipt: join(args.out, 'verification.json'),
    lockfile: receipt.output, added: receipt.added?.length, unused_removed: receipt.unused_removed?.length, error: receipt.error }) + '\n');
}
