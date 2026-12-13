// Prepare the native check's existing hash dependency from the exact reviewed lock entry.
// This writes only a fresh check-output directory; it does not install or replace a host tool.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const self = 'tools/workflows/test/prepare-reviewed-hash-dependency.mjs';
const [commit, folder, ...extra] = process.argv.slice(2);
assert.match(commit ?? '', /^[0-9a-f]{40}$/);
assert.ok(isAbsolute(folder ?? '') && !extra.length, 'Exact source commit and an absolute fresh dependency output folder are required.');
const git = args => execFileSync('git', ['--no-replace-objects', '-C', root, ...args], { encoding: 'utf8', maxBuffer: 4 << 20 }).trim();
assert.equal(git(['rev-parse', 'HEAD']), commit);
git(['ls-files', '--error-unmatch', '--', self, 'package-lock.json']);
assert.equal(git(['status', '--porcelain', '--untracked-files=all', '--', self, 'package-lock.json']), '');
const lockBlob = git(['rev-parse', `${commit}:package-lock.json`]);
const lockText = execFileSync('git', ['--no-replace-objects', '-C', root, 'cat-file', 'blob', lockBlob], { encoding: 'utf8', maxBuffer: 4 << 20 });
const lock = JSON.parse(lockText);
const name = '@noble/hashes';
const locked = lock.packages?.['node_modules/' + name];
assert.equal(locked?.version, '2.4.0', 'This exact native check retains its existing dependency version.');
assert.match(locked.integrity ?? '', /^sha512-[A-Za-z0-9+/]+={0,2}$/);
assert.equal(typeof locked.resolved, 'string');
assert.deepEqual(locked.dependencies ?? {}, {}, 'A non-leaf lock entry needs its full dependency graph; do not silently make a partial lock.');
const pkg = { name: 'reviewed-hash-dependency', version: '1.0.0', private: true, dependencies: { [name]: locked.version } };
const pinned = { name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true,
  packages: { '': { name: pkg.name, version: pkg.version, dependencies: pkg.dependencies }, ['node_modules/' + name]: structuredClone(locked) } };
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', { flag: 'wx' });
writeFileSync(join(folder, 'package-lock.json'), JSON.stringify(pinned, null, 2) + '\n', { flag: 'wx' });
const args = ['ci', '--prefix', folder, '--ignore-scripts', '--no-audit', '--no-fund'];
const installed = spawnSync('npm', args, { encoding: 'utf8', maxBuffer: 1 << 20, timeout: 180000 });
writeFileSync(join(folder, 'install.txt'), String(installed.stdout ?? '') + String(installed.stderr ?? ''), { flag: 'wx' });
assert.equal(installed.status, 0, 'npm ci must validate the reviewed lock integrity before dependency code can load.');
assert.equal(installed.signal, null); assert.equal(installed.error, undefined);
const actual = JSON.parse(readFileSync(join(folder, 'node_modules/.package-lock.json'), 'utf8')).packages['node_modules/' + name];
for (const key of ['version', 'resolved', 'integrity']) assert.equal(actual[key], locked[key]);
const report = { source_commit: commit, source_lock_git_blob: lockBlob,
  source_lock_sha256: createHash('sha256').update(lockText).digest('hex'),
  dependency: { name, version: locked.version, resolved: locked.resolved, integrity: locked.integrity },
  installer: { program: 'npm', args, status: installed.status, scripts_disabled: true },
  installed_lock_matches_reviewed_entry: true, finished_at: new Date().toISOString() };
writeFileSync(join(folder, 'dependency-verification.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
process.stdout.write(JSON.stringify(report) + '\n');
