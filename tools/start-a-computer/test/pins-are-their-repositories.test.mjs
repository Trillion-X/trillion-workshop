// tools/start-a-computer/test/pins-are-their-repositories.test.mjs
//
// A row's unit pins a commit and names the repository it comes from. Every apply, dry run and plan refuses, in words and before
// anything is written, a pin that is not in the repository the row names, and a prebuilt program built from another commit
// (Dec 8 2026: the gateway row named trillion-rust while pinning a trillion-x commit).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyARow, checkPinsAreTheirRepositories, commitIsInRepository } from '../do-work/apply-a-computer-row.mjs';
import { keptCopies, membershipFrom } from '../do-work/contained-row-owner.mjs';
import { WORKSHOP_REPOSITORY } from '../do-work/contained-source.mjs';

const git = (folder, ...args) => execFileSync('git', ['-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
const repository = name => {
  const folder = mkdtempSync(join(tmpdir(), `pins-${name}-`));
  git(folder, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(folder, 'file'), name);
  git(folder, 'add', 'file');
  git(folder, 'commit', '--quiet', '-m', name);
  return { folder, commit: git(folder, 'rev-parse', 'HEAD') };
};
const X = repository('x'), RUST = repository('rust');
const BLAKE3 = 'a'.repeat(64);
const rowOf = source => ({ name: 'example-gateway', address: '192.0.2.7', runs: { units: [{ unit: 'gateway.service', source }] } });
const real = { commitIsIn: commitIsInRepository(mkdtempSync(join(tmpdir(), 'pins-cache-'))), programBytes: async () => null };

test('a row that names one repository and pins another repository\'s commit is refused, in words', async () => {
  await assert.rejects(checkPinsAreTheirRepositories(rowOf({ commit: X.commit, repository: RUST.folder }), real), error =>
    error.message.includes(X.commit) && error.message.includes(RUST.folder) && /not in .*the repository its row names/.test(error.message) && /Nothing was written/.test(error.message));
});

test('a row whose pin is in the repository it names passes', async () => {
  await checkPinsAreTheirRepositories(rowOf({ commit: X.commit, repository: X.folder }), real);
  await checkPinsAreTheirRepositories(rowOf({ commit: RUST.commit, repository: RUST.folder }), real);
});

test('a repository that cannot be read refuses, since the pin cannot be shown to be in it', async () => {
  await assert.rejects(checkPinsAreTheirRepositories(rowOf({ commit: X.commit, repository: join(tmpdir(), 'pins-no-such-repository') }), real), /could not be read/);
});

test('a prebuilt program whose bytes do not record the pinned commit is refused; one that records it passes', async () => {
  const source = { commit: X.commit, repository: X.folder, prebuilt: { blake3: BLAKE3 } };
  await assert.rejects(checkPinsAreTheirRepositories(rowOf(source), { ...real, programBytes: async () => Buffer.from(`release ${RUST.commit} built`) }), error =>
    error.message.includes(BLAKE3) && error.message.includes('built from another commit'));
  await checkPinsAreTheirRepositories(rowOf(source), { ...real, programBytes: async () => Buffer.from(`release ${X.commit} built`) });
});

test('a unit with no source, and a prebuilt program the store does not hold, are left to their own checks', async () => {
  await checkPinsAreTheirRepositories({ runs: { units: [{ unit: 'plain.service' }] } }, real);
  await checkPinsAreTheirRepositories(rowOf({ commit: X.commit, prebuilt: { blake3: BLAKE3 } }), real);
});

test('an apply, a plan and a dry run of such a row are all refused before anything is written', async () => {
  const stored = rowOf({ commit: X.commit, repository: RUST.folder });
  const writes = [];
  const deps = {
    ...real,
    store: { read: async () => ({ computer: structuredClone(stored), siteSetting: null }), write: async () => writes.push('write') },
    targets: { machines: { '192.0.2.7': {} } },
    isAncestor: async () => true,
    holdRow: async () => ({ release: async () => {} }),
  };
  for (const mode of [{}, { dryRun: true }, { plan: true }]) {
    await assert.rejects(applyARow({ computer: 'example-gateway', workshop_commit: 'b'.repeat(40), edits: [] }, mode, deps), /not in .*the repository its row names/);
  }
  assert.deepEqual(writes, []);
});

// The contained owner reaches no network (`may_reach` is empty in its declaration), so it cannot fetch a repository: it reads the
// copy as it stands, makes none, and never answers false from a copy it could not refresh.
test('a place that fetches nothing reads the kept copy as it stands, makes none, and never answers false', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'pins-offline-cache-'));
  const online = commitIsInRepository(cache), offline = keptCopies(cache);
  const empty = mkdtempSync(join(tmpdir(), 'pins-offline-empty-'));
  assert.equal(await keptCopies(empty)(X.folder, X.commit), null);
  assert.deepEqual(readdirSync(empty), [], 'no copy is made');
  assert.equal(await offline(X.folder, X.commit), null, 'not yet kept: cannot be read here');
  assert.equal(await online(X.folder, X.commit), true);
  assert.equal(await offline(X.folder, X.commit), true, 'kept by a place that can fetch');
  assert.equal(await offline(X.folder, RUST.commit), null, 'a commit the kept copy lacks is unknown here, not false');
  await assert.rejects(checkPinsAreTheirRepositories(rowOf({ commit: RUST.commit, repository: X.folder }), { commitIsIn: offline, programBytes: async () => null }), /could not be read/);
});

test('the contained owner shows a Workshop pin from the bundle it was given, and asks the kept copies for any other repository', async () => {
  const asked = [], renderer = 'c'.repeat(40), inHistory = 'd'.repeat(40);
  const source = { isAncestor: async (older, newer) => { asked.push([older, newer]); return older === inHistory && newer === renderer ? true : null; } };
  const copies = async (repository, commit) => (repository === X.folder && commit === X.commit ? true : null);
  const member = membershipFrom(source, renderer, copies);
  assert.equal(await member(WORKSHOP_REPOSITORY, inHistory), true);
  assert.deepEqual(asked, [[inHistory, renderer]]);
  assert.equal(await member(WORKSHOP_REPOSITORY, 'e'.repeat(40)), null, 'a Workshop commit the bundle lacks cannot be shown');
  assert.equal(await member(X.folder, X.commit), true);
  assert.equal(await member(RUST.folder, X.commit), null);
  assert.equal(asked.length, 2, 'only the Workshop repository reads the bundle');
});
