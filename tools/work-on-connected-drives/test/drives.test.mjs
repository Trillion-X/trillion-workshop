// The drive work tools over pretend drives in a temporary folder: what Finder hides is never a drive, every row names a
// function run-a-function can call with the capabilities the engine's sandbox gives it, and a copy is checked and named.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// drives.mjs keeps a run's transfers under the run's home folder from the moment it loads, so the home is a temporary one first.
const home = tempFolder(path.join(os.tmpdir(), 'work-on-drives-home-'));
process.env.HOME = home;
const drives = await import('../read-data/drives.mjs');
const { hiddenIn } = await import('../../connected-drives/read-data/drives.mjs');
const { runTransfer, identifyAFileOnACard, removeAFileFilesHolds } = await import('../read-data/file-transfer.mjs');
const rows = JSON.parse(await readFile(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records.map(record => record.payload);
test.after(() => rm(home, { recursive: true, force: true }));

test('a volume Finder hides (mounted nobrowse, like a simulator runtime) is never a drive', () => {
  const hidden = hiddenIn([
    '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
    '/dev/disk7s1 on /Volumes/iOS 26.5 Simulator (apfs, sealed, local, nodev, nosuid, read-only, journaled, noatime, nobrowse)',
    '/dev/disk9s1 on /Volumes/Proof Backup (apfs, local, nodev, nosuid, journaled, noowners, mounted by someone)',
  ].join('\n'));
  assert.deepEqual([...hidden], ['/Volumes/iOS 26.5 Simulator']);
});

test('every tool the rows name is a function run-a-function can call', async () => {
  const places = await import('../read-data/file-places.mjs');
  for (const name of ['listDriveWork', 'controlDriveWork', 'copyOrMoveBetweenDrives', 'ejectADrive']) assert.equal(typeof drives[name], 'function', name);
  assert.equal(typeof places.findEveryPlaceAFileIs, 'function');
  for (const row of rows) {
    const [, , file, name] = row.invoke.run;
    const module = await import(path.join(import.meta.dirname, '..', 'read-data', path.basename(file)));
    assert.equal(typeof module[name], 'function', `${row.id} ${name}`);
  }
});

test('every row is a computer row seeing connected drives, and only transfer and the removal of a held file may change a folder', () => {
  assert.deepEqual(rows.map(row => row.id).sort(), ['tool:identify-a-file-on-a-card', 'tool:media-eject', 'tool:media-file-places', 'tool:media-transfer', 'tool:media-work', 'tool:media-work-control', 'tool:remove-a-file-files-holds-from-a-card']);
  const held = { 'tool:media-transfer': ['see-connected-drives', 'change-a-folder'], 'tool:remove-a-file-files-holds-from-a-card': ['change-a-folder'] };
  for (const row of rows) {
    assert.equal(row.invoke.kind, 'computer', row.id);
    assert.equal(row.invoke.workdir, '/opt/work-on-connected-drives');
    assert.deepEqual(row.invoke.capabilities, held[row.id] ?? ['see-connected-drives'], row.id);
    assert.ok(row.invoke.files.package_files.some(item => item.package === 'connected-drives'), row.id);
    assert.equal(row.invoke.run[1], '/opt/workflows/do-work/run-a-function.mjs', row.id);
    assert.ok(row.invoke.files.package_files.some(item => item.package === 'workflows' && item.at === '/opt/workflows'), row.id);
    assert.ok(!row.invoke.files.package_files.some(item => item.package === 'records-door'), row.id);
  }
});

test('no row asks a records door for anything: only the file-places row reads the person\'s files, handed in', () => {
  // `uses_tools` is the catalogue of every Workshop package (records-door among them), not what a row calls.
  assert.doesNotMatch(JSON.stringify(rows.map(({ uses_tools, ...row }) => row)), /records?:(read|write|list|search)|records-door|run-an-export/);
  assert.deepEqual(rows.filter(row => row.stored).map(row => [row.id, row.stored]), [['tool:media-file-places', [{ files: '/' }]]]);
});

test('a copy is checked and named, and a second copy to the same folder gets the next free name', async t => {
  const root = tempFolder(path.join(os.tmpdir(), 'work-on-drives-copy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const from = path.join(root, 'Card'), to = path.join(root, 'Backup');
  await mkdir(from); await mkdir(to);
  await writeFile(path.join(from, 'clip.mov'), 'synthetic bytes');
  const noted = [];
  for (const name of ['first', 'second']) {
    const stateDir = path.join(root, name);
    await mkdir(stateDir);
    await writeFile(path.join(stateDir, 'job.json'), JSON.stringify({ id: name, sources: [path.join(from, 'clip.mov')], destinations: [to], mode: 'copy', created_at: new Date().toISOString() }));
    const progress = await runTransfer({ stateDir, pollMs: 5, noteWritten: file => noted.push(file) });
    assert.equal(progress.state, 'finished');
  }
  assert.equal(await readFile(path.join(to, 'clip.mov'), 'utf8'), 'synthetic bytes');
  assert.equal(await readFile(path.join(to, 'clip 2.mov'), 'utf8'), 'synthetic bytes');
  assert.deepEqual(noted.sort(), [path.join(to, 'clip 2.mov'), path.join(to, 'clip.mov')].sort(), 'the callback sees each verified file only after its final name is in place');
});

test('a same-drive move notes the final path after its rename', async t => {
  const root = tempFolder(path.join(os.tmpdir(), 'work-on-drives-rename-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const from = path.join(root, 'Card'), to = path.join(root, 'Backup'), source = path.join(from, 'clip.mov');
  await mkdir(from); await mkdir(to);
  await writeFile(source, 'synthetic bytes');
  const stateDir = path.join(root, 'move');
  await mkdir(stateDir);
  await writeFile(path.join(stateDir, 'job.json'), JSON.stringify({ id: 'move', sources: [source], destinations: [to], mode: 'move', created_at: new Date().toISOString() }));
  const noted = [];
  const progress = await runTransfer({ stateDir, pollMs: 5, noteWritten: file => noted.push(file) });
  assert.equal(progress.state, 'finished');
  assert.equal(await readFile(path.join(to, 'clip.mov'), 'utf8'), 'synthetic bytes');
  assert.deepEqual(noted, [path.join(to, 'clip.mov')]);
});

// A pretend card: a folder with the identity file macOS keeps in a volume, and one clip. `held` is what Files answers for the
// clip's identity; `grant` is the engine's change-a-folder grant over the card's mount, as the run's input names it.
const CARD = '0A1B2C3D-0000-4000-8000-00000000CAFE';
async function pretendCard(t, { identity = CARD } = {}) {
  const root = tempFolder(path.join(os.tmpdir(), 'work-on-drives-card-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const card = await realpath(root);
  await mkdir(path.join(card, '.fseventsd'));
  if (identity) await writeFile(path.join(card, '.fseventsd', 'fseventsd-uuid'), identity);
  await mkdir(path.join(card, 'M4ROOT', 'CLIP'), { recursive: true });
  const clip = path.join(card, 'M4ROOT', 'CLIP', 'C0001.MP4');
  await writeFile(clip, 'synthetic clip bytes');
  return { card, clip };
}
const grantOf = (uuid = CARD) => [{ volume_identity: uuid.toLowerCase(), granted_by: 'a person', reason: 'their own card', granted_at: '2026-12-08T21:00:00Z' }];
const removal = async ({ card, clip }, changes = {}) => {
  const seen = await identifyAFileOnACard({ card, path: clip });
  return { card, path: clip, ...seen, held: { identity: seen.identity, byte_length: seen.size }, granted_cards: grantOf(), computer: { 'change-a-folder': { folder: card } }, ...changes };
};

test('a file Files holds is removed from a card the person granted, and the answer says whose grant and which bytes', async t => {
  const here = await pretendCard(t);
  const seen = await identifyAFileOnACard({ card: here.card, path: here.clip });
  assert.match(seen.identity, /^1f:[0-9a-f]{64}$/);
  assert.equal(seen.size, 'synthetic clip bytes'.length);
  const answer = await removeAFileFilesHolds(await removal(here));
  assert.deepEqual(answer, { removed: true, path: here.clip, identity: seen.identity, size: seen.size, volume_identity: CARD, granted_by: 'a person', reason: 'their own card' });
  await assert.rejects(stat(here.clip), { code: 'ENOENT' });
});

test('the grant is kept once and reused: the same card is granted again on every later attach, by its identity, whatever its name', async t => {
  const grants = grantOf();
  for (const attach of ['first', 'second']) {
    const here = await pretendCard(t);   // each attach is a new mount path of the same volume
    const answer = await removeAFileFilesHolds(await removal(here, { granted_cards: grants }));
    assert.equal(answer.removed, true, attach);
    assert.equal(answer.volume_identity, CARD, attach);
  }
});

test('a different card gets no grant, and a card with no identity file gets none either', async t => {
  const other = await pretendCard(t, { identity: '11111111-2222-3333-4444-555555555555' });
  await assert.rejects(removeAFileFilesHolds(await removal(other, { granted_cards: grantOf(CARD) })), { status: 403, message: /No grant names this card/ });
  assert.equal(await readFile(other.clip, 'utf8'), 'synthetic clip bytes');
  const nameless = await pretendCard(t, { identity: null });
  await assert.rejects(removeAFileFilesHolds(await removal(nameless)), { status: 403, message: /carries no identity/ });
  assert.equal(await readFile(nameless.clip, 'utf8'), 'synthetic clip bytes');
});

test('a run the engine did not give this card as its folder removes nothing', async t => {
  const here = await pretendCard(t), elsewhere = await pretendCard(t);
  for (const computer of [{}, { 'change-a-folder': { folder: elsewhere.card } }, { 'change-a-folder': {} }]) {
    await assert.rejects(removeAFileFilesHolds(await removal(here, { computer })), { status: 403 });
  }
  assert.equal(await readFile(here.clip, 'utf8'), 'synthetic clip bytes');
});

test('a file Files does not hold is never removed: another identity, another size, or no answer from Files', async t => {
  const here = await pretendCard(t);
  const seen = await removal(here);
  for (const held of [{ identity: `1f:${'0'.repeat(64)}`, byte_length: seen.size }, { identity: seen.identity, byte_length: seen.size + 1 }, {}, null]) {
    await assert.rejects(removeAFileFilesHolds({ ...seen, held }), { status: 409, message: /Files does not hold/ });
  }
  assert.equal(await readFile(here.clip, 'utf8'), 'synthetic clip bytes');
});

test('a file that changed after it was identified is not removed, and nothing outside the card or but one regular file is', async t => {
  const here = await pretendCard(t);
  const seen = await removal(here);
  await writeFile(here.clip, 'synthetic clip bytes, changed');
  await assert.rejects(removeAFileFilesHolds(seen), { status: 409, message: /not the file that was identified/ });
  const outside = path.join(home, 'outside.mp4');
  await writeFile(outside, 'x');
  await assert.rejects(removeAFileFilesHolds({ ...seen, path: outside }), { status: 403, message: /not on the card/ });
  await assert.rejects(removeAFileFilesHolds({ ...seen, path: path.dirname(here.clip) }), { status: 409, message: /one regular file/ });
  assert.equal(await readFile(outside, 'utf8'), 'x');
  assert.equal(await readFile(here.clip, 'utf8'), 'synthetic clip bytes, changed');
});
