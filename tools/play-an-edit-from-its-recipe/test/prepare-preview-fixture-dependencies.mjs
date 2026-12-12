// The native fixture needs only the byte hasher already declared by this repository. No application install or build.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [out] = process.argv.slice(2);
assert.ok(isAbsolute(out ?? ''), 'The native checker names its output folder.');
assert.equal(JSON.parse(readFileSync(join(root, 'package.json'))).dependencies['@noble/hashes'], '^2.4.0');
const target = join(root, 'node_modules/@noble/hashes');
if (!existsSync(join(target, 'package.json'))) {
  const dependencies = join(out, 'preview-fixture-dependencies');
  mkdirSync(dependencies, { recursive: true });
  writeFileSync(join(dependencies, 'package.json'), JSON.stringify({ private: true, dependencies: { '@noble/hashes': '2.4.0' } }), { flag: 'wx' });
  execFileSync('npm', ['install', '--prefix', dependencies, '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund'],
    { stdio: 'inherit', timeout: 90000 });
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(join(dependencies, 'node_modules/@noble/hashes'), target, 'dir');
}
const version = JSON.parse(readFileSync(join(target, 'package.json'))).version;
assert.equal(version, '2.4.0', 'Record and use the exact hasher dependency of this fixture.');
writeFileSync(join(out, 'preview-fixture-dependencies.json'), JSON.stringify({ node: process.version, package: '@noble/hashes', version, application_install: false }) + '\n', { flag: 'wx' });
