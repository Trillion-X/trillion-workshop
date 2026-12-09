// tools/start-a-computer/test/pins-are-their-repositories.test.mjs
//
// A row's unit pins a commit and names the repository it comes from. Every apply, dry run and plan refuses, in words and before
// anything is written, a pin that is not in the repository the row names, and a prebuilt program built from another commit
// (Dec 8 2026: the gateway row named trillion-rust while pinning a trillion-x commit).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyARow, checkPinsAreTheirRepositories, commitIsInRepository } from '../do-work/apply-a-computer-row.mjs';
import { keptArchives, membershipFrom } from '../do-work/contained-row-owner.mjs';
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

// The contained owner reaches no network (`may_reach` is empty in its declaration), so it fetches no history. A Workshop pin is shown
// from the source bundle it was given; any other repository's pin by the engine archive kept for it (engine_archives: repository,
// commit, binary_blake3, built only from that repository's main), matched to the row's pinned BLAKE3.
const ENGINE_X = 'https://git.example.test/engine-x.git', ENGINE_RUST = 'https://git.example.test/engine-rust.git';
const KEPT = 'f'.repeat(64), OTHER = 'e'.repeat(64), BUILT = '1'.repeat(40), UNBUILT = '2'.repeat(40);
const archiveRows = [{ repository: ENGINE_X, commit: BUILT, status: 'kept', binary_blake3: KEPT }, { repository: ENGINE_X, commit: UNBUILT, status: 'failed', binary_blake3: null }];
// The same select keptArchives sends, answered from rows as the pg client answers it.
const sql = async (statement, [repository, commit]) => {
  assert.match(statement, /from engine_archives where repository = \$1 and commit = \$2 and status = 'kept'/);
  return { rows: archiveRows.filter(row => row.repository === repository && row.commit === commit && row.status === 'kept').map(({ binary_blake3 }) => ({ binary_blake3 })) };
};
const archived = source => {
  const row = rowOf(source), noBundle = { isAncestor: async () => { throw new Error('only a Workshop pin reads the bundle'); } };
  return checkPinsAreTheirRepositories(row, { commitIsIn: membershipFrom(noBundle, 'c'.repeat(40), keptArchives(sql), () => row), programBytes: async () => null });
};

test('a non-Workshop pin whose kept archive row matches its repository, commit and BLAKE3 passes', async () => {
  await archived({ commit: BUILT, repository: ENGINE_X, prebuilt: { blake3: KEPT } });
});

test('a non-Workshop commit with no kept archive row is refused in plain words, a failed build counting as none', async () => {
  for (const source of [{ commit: UNBUILT, repository: ENGINE_X, prebuilt: { blake3: KEPT } }, { commit: BUILT, repository: ENGINE_RUST, prebuilt: { blake3: KEPT } }]) {
    await assert.rejects(archived(source), error => error.safeMessage === error.message && error.message.includes(source.commit) && error.message.includes(source.repository)
      && /has no kept engine archive/.test(error.message) && /Nothing was written/.test(error.message));
  }
});

test('a matching commit pinned with another BLAKE3, or with no prebuilt program, is refused in plain words', async () => {
  await assert.rejects(archived({ commit: BUILT, repository: ENGINE_X, prebuilt: { blake3: OTHER } }), error =>
    error.message.includes(OTHER) && error.message.includes(KEPT) && /other bytes than the ones built from that commit/.test(error.message) && /Nothing was written/.test(error.message));
  await assert.rejects(archived({ commit: BUILT, repository: ENGINE_X }), /pinned with program BLAKE3 none \(no prebuilt program\)/);
});

test('the contained owner shows a Workshop pin from the bundle it was given and reads no archive for it', async () => {
  const asked = [], renderer = 'c'.repeat(40), inHistory = 'd'.repeat(40);
  const source = { isAncestor: async (older, newer) => { asked.push([older, newer]); return older === inHistory && newer === renderer ? true : null; } };
  const member = membershipFrom(source, renderer, async () => { throw new Error('a Workshop pin reads no archive'); }, () => rowOf({}));
  assert.equal(await member(WORKSHOP_REPOSITORY, inHistory), true);
  assert.deepEqual(asked, [[inHistory, renderer]]);
  assert.equal(await member(WORKSHOP_REPOSITORY, 'e'.repeat(40)), null, 'a Workshop commit the bundle lacks cannot be shown');
});
