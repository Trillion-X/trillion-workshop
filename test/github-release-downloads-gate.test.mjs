import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { newReleaseDownloads } from '../test-helpers/github-release-downloads-gate.mjs';

const CARD = 'tools/example/what-this-tool-does-and-how-to-run-it.json';
const MANIFEST = 'tools/example/models/manifest.json';
const OWN = 'https://github.com/example-company/our-program/releases/download/v1/program.tgz';
const EXTERNAL = 'https://github.com/upstream/project/releases/download/v1/program.tgz';
const B2 = 'https://f005.backblazeb2.com/file/example-downloads/program.tgz';
const RELEASES = 'third_party_github_release_downloads';

function upstream(url = EXTERNAL, repository = 'upstream/project') {
  return { repository, reason: 'The upstream publishes this pinned binary.', urls: [url] };
}

function makeRepo(t) {
  const repo = mkdtempSync(join(tmpdir(), 'workshop-downloads-gate-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Workshop gate test');
  git('config', 'user.email', 'test@example.invalid');
  const commit = files => {
    for (const [path, contents] of Object.entries(files)) {
      const file = join(repo, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
    }
    git('add', '--all');
    git('commit', '--quiet', '--allow-empty', '-m', 'Test tree');
    return git('rev-parse', 'HEAD');
  };
  return { commit, check: (base, tip) => newReleaseDownloads(repo, base, tip, ['example-company']) };
}

test('refuses a new first-party card URL including JSON-escaped and normalized variants', t => {
  const { commit, check } = makeRepo(t);
  const base = commit({ [CARD]: { url: B2 } });
  const tip = commit({ [CARD]: JSON.stringify({
    urls: [OWN, OWN.replace('github.com', 'GITHUB.COM.').replace('/releases/', '/%72eleases/latest/')],
  }).replaceAll('/', '\\/') });
  assert.equal(check(base, tip).length, 2);
});

test('refuses undeclared upstream and permits only the exact URL declared in its owning card', t => {
  const { commit, check } = makeRepo(t);
  const base = commit({ [CARD]: {}, [MANIFEST]: {} });
  const tip = commit({
    [CARD]: { [RELEASES]: [upstream()] },
    [MANIFEST]: { urls: [EXTERNAL, EXTERNAL.replace('v1/', 'v2/')] },
    'tools/another/setup/manifest.json': { url: EXTERNAL },
  });
  assert.deepEqual(check(base, tip).sort(), [
    `${MANIFEST}: ${EXTERNAL.replace('v1/', 'v2/')}`,
    `tools/another/setup/manifest.json: ${EXTERNAL}`,
  ].sort());
  assert.deepEqual(check(tip, commit({ [CARD]: { [RELEASES]: [upstream()] } })), []);
});

test('refuses a false third-party declaration and release asset API and CDN links', t => {
  const { commit, check } = makeRepo(t);
  const base = commit({ [CARD]: {} });
  const tip = commit({ [CARD]: { [RELEASES]: [upstream(OWN, 'example-company/our-program')], url: OWN } });
  assert.throws(() => check(base, tip), /must name an independent upstream/);
  const api = 'https://api.github.com/repos/example-company/our-program/releases/assets/1234';
  const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/example';
  const next = commit({ [CARD]: { urls: [api, cdn] } });
  assert.deepEqual(check(base, next), [`${CARD}: ${api}`, `${CARD}: ${cdn}`]);
});

test('accepts B2, untouched historical URLs, test fixtures and repository source links', t => {
  const { commit, check } = makeRepo(t);
  const base = commit({ [CARD]: { historic: OWN } });
  const tip = commit({
    [CARD]: { historic: OWN, url: B2, source: 'https://github.com/example-company/workshop/releases/tag/v1' },
    'tools/example/test/fixtures/manifest.json': { url: OWN },
  });
  assert.deepEqual(check(base, tip), []);
  assert.deepEqual(check(tip, commit({ [CARD]: { url: B2 } })), []);
});

test('checks a packed manifest, shared pins and addresses inside a build command', t => {
  const { commit, check } = makeRepo(t);
  const base = commit({ [CARD]: {} });
  const pack = 'tools/use-your-tools-from-a-shell/do-work/packs/tools/example/read-data/ways.json';
  const tip = commit({
    [CARD]: { [RELEASES]: [upstream()] },
    [pack]: { run: `curl "${EXTERNAL}"` },
    'pinned-files.json': { program: OWN },
    'tools/example/setup/manifest.yaml': `run: curl '${OWN}'`,
  });
  assert.deepEqual(check(base, tip).sort(), [
    `pinned-files.json: ${OWN}`,
    `tools/example/setup/manifest.yaml: ${OWN}`,
  ]);
  const withdrawn = commit({ [CARD]: {} });
  assert.deepEqual(check(tip, withdrawn), [`${pack}: ${EXTERNAL}`]);
});

test('an existing address counts as new when added to another field or another manifest', t => {
  const { commit, check } = makeRepo(t);
  const base = commit({ [CARD]: { first: OWN } });
  const tip = commit({ [CARD]: { first: OWN, second: OWN }, [MANIFEST]: { url: OWN } });
  assert.deepEqual(check(base, tip).sort(), [`${CARD}: ${OWN}`, `${MANIFEST}: ${OWN}`].sort());
});

test('checks an address used as a manifest key', t => {
  const { commit, check } = makeRepo(t);
  const base = commit({ [MANIFEST]: {} });
  const tip = commit({ [MANIFEST]: { downloads: { [OWN]: { version: 'v1' } } } });
  assert.deepEqual(check(base, tip), [`${MANIFEST}: ${OWN}`]);
});
