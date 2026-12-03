// The media listing of one drive: settled media by name, size and time; a file still being written, hidden and
// non-media files left out; a changed file is a new key; a link is never followed. Made-up drives.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listMediaFiles, listMediaFilesOnADriveTool } from '../read-data/media-file-list.mjs';

const made = [];
function pretendCard() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'media-list-')));
  made.push(root);
  mkdirSync(join(root, 'PRIVATE', 'CLIP'), { recursive: true });
  mkdirSync(join(root, '.Spotlight-V100'));
  const put = (name, bytes, age) => { writeFileSync(join(root, name), Buffer.alloc(bytes)); const at = new Date(Date.now() - age * 1000); utimesSync(join(root, name), at, at); };
  put('PRIVATE/CLIP/C0001.MP4', 100, 3600);
  put('PRIVATE/CLIP/C0002.MP4', 50, 1);
  put('PRIVATE/CLIP/._C0001.MP4', 10, 3600);
  put('PRIVATE/CLIP/C0001M01.XML', 10, 3600);
  put('.Spotlight-V100/index.mov', 10, 3600);
  put('IMG_0001.JPG', 7, 3600);
  return root;
}
test.after(() => { for (const root of made) rmSync(root, { recursive: true, force: true }); });

test('lists settled media; a file still being written, hidden, AppleDouble and non-media files are left out', () => {
  const answer = listMediaFiles(pretendCard());
  assert.deepEqual(answer.files.map(f => [f.path, f.bytes, f.kind]), [['IMG_0001.JPG', 7, 'pictures'], ['PRIVATE/CLIP/C0001.MP4', 100, 'video']]);
  assert.equal(answer.settling, 1);
  assert.equal(answer.truncated, false);
});

test('read again with nothing new: the same keys; a grown file is a new key; a file that settles appears', () => {
  const root = pretendCard();
  const first = listMediaFiles(root);
  assert.deepEqual(listMediaFiles(root).files.map(f => f.key), first.files.map(f => f.key));
  const later = Date.now() + 60_000;
  assert.equal(listMediaFiles(root, {}, { now: later }).files.length, 3);
  writeFileSync(join(root, 'IMG_0001.JPG'), Buffer.alloc(9));
  const grown = listMediaFiles(root, {}, { now: later });
  assert.notEqual(grown.files.find(f => f.name === 'IMG_0001.JPG').key, first.files.find(f => f.name === 'IMG_0001.JPG').key);
});

test('kinds narrow it, the limit truncates, a bad kind and a missing folder are said in words, a link is not followed', () => {
  const root = pretendCard();
  const later = { now: Date.now() + 60_000 };
  assert.deepEqual(listMediaFiles(root, { kinds: ['video'] }, later).files.map(f => f.name), ['C0001.MP4', 'C0002.MP4']);
  const cut = listMediaFiles(root, { limit: 1 }, later);
  assert.equal(cut.files.length, 1);
  assert.equal(cut.truncated, true);
  assert.throws(() => listMediaFiles(root, { kinds: ['documents'] }), /kinds may be/);
  assert.throws(() => listMediaFiles(join(root, 'missing')), /Cannot list/);
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'media-list-other-')));
  made.push(other);
  writeFileSync(join(other, 'a.mp4'), 'x');
  symlinkSync(other, join(root, 'loop'));
  assert.equal(listMediaFiles(root, { kinds: ['video'] }, later).files.some(f => f.path.startsWith('loop')), false);
});

test('the tool reads only a drive the drives reader lists as connected, and names none when none is said', async () => {
  await assert.rejects(listMediaFilesOnADriveTool({}, null, {}), /Say which drive/);
});
