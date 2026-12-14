// Source generation only. Keep the existing generators' original owners and main-line freshness guard.
// Returns compressed reviewed source artifacts for the next commit; changes no account row or live installation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { olderThanMain, packageFilesAfter } from '../../../test-helpers/write-package-files.mjs';
import { catalogueBlock, readReadme, spliceCatalogue } from '../../../test-helpers/tool-catalogue.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [commit, output, ...extra] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !isAbsolute(output ?? '') || extra.length) throw new Error('Exact source commit and absolute artifact output are required.');
const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 32 << 20 }).trim();
assert.equal(git(['rev-parse', 'HEAD']), commit);
// check-a-commit makes a disposable standalone checkout whose origin is its bare object cache. That cache holds
// refs/checker-cache, not main. Give this checkout the repository's own published origin before the unchanged
// freshness owner fetches it; never treat the cache's existing objects or an old main ref as current main.
const sourceRepository = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).repository?.url;
if (sourceRepository !== 'https://github.com/Trillion-X/trillion-workshop.git') throw new Error('This release helper only reads this repository\'s declared canonical origin.');
git(['remote', 'set-url', 'origin', sourceRepository]);
git(['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main']);
const stale = olderThanMain({ repo: root });
if (stale) throw new Error(`The package-files owner refused generation: ${stale}`);
const base = git(['rev-parse', 'origin/main']);
const made = new Map([
  ['package-files.json', packageFilesAfter({ repo: root, base, ref: commit })],
  ['README.md', spliceCatalogue(readReadme(), catalogueBlock())],
]);
const artifacts = [...made].map(([path, text]) => {
  const bytes = Buffer.from(text);
  const held = readFileSync(join(root, path));
  return { path, bytes: bytes.length, changed: !held.equals(bytes),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    git_blob: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
    encoding: 'gzip+base64', content: gzipSync(bytes, { level: 9 }).toString('base64') };
});
const packages = JSON.parse(made.get('package-files.json'));
if (!packages['tool:check-a-script-keeps-its-word-template']) throw new Error('The generated package map does not contain the new gate.');
const result = { protocol: 'reference-template-release-artifacts/1', source_commit: commit, baseline_main_commit: base,
  canonical_source: sourceRepository,
  production_mutation: false, owner: 'test-helpers/write-package-files.mjs packageFilesAfter; test-helpers/tool-catalogue.mjs',
  package_rows: Object.keys(packages).length, artifacts,
  next_action: 'Verify each decompressed SHA256 and Git blob, commit the changed generated artifacts with the reviewed source, then run native acceptance against that exact new commit.' };
writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
process.stdout.write(JSON.stringify({ source_commit: commit, baseline_main_commit: base, production_mutation: false,
  package_rows: result.package_rows, artifacts: artifacts.map(({ content, ...metadata }) => metadata) }) + '\n');
