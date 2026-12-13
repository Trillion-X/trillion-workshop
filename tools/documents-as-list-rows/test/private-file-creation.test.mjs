import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { changeDocumentRows } from '../read-data/rows.mjs';
import { folderFiles } from '../read-data/folder-files.mjs';
import { documentRowSources } from '../read-data/document-properties.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

const scratch = () => tempFolder(join(tmpdir(), 'private-document-creation-'));
const selected = (root, path = '/new.json') => ({ root, paths: [path], text_extensions: ['json'] });
const creation = (id = '/new.json') => ({ id, text: '{"kept":"exact café 🙂 bytes"}\n', if_identity: null, private_file: true });
const absent = path => assert.rejects(lstat(path), error => error.code === 'ENOENT');

test('the original document owner creates complete selected private bytes with mode 0600 and exact identity', async () => {
  const root = scratch();
  const oldMask = process.umask(0o022);
  try {
    const row = creation();
    const result = await changeDocumentRows({ ...selected(root), rows: [row] });
    const bytes = await readFile(join(root, 'new.json'));
    const facts = await lstat(join(root, 'new.json'));
    assert.equal(bytes.toString('utf8'), row.text);
    assert.equal(result.kept[0].identity, makeHashCodeHexFromBytes(bytes));
    assert.equal(facts.mode & 0o777, 0o600);
    assert.equal(facts.uid, process.getuid());
    assert.ok(facts.isFile() && !facts.isSymbolicLink());
    assert.deepEqual(await readdir(root), ['new.json']);
  } finally { process.umask(oldMask); }
});

test('omitted or false private_file preserves the ordinary creation mode', async () => {
  const root = scratch();
  const oldMask = process.umask(0o022);
  try {
    for (const [id, flag] of [['/ordinary.json', undefined], ['/explicit-false.json', false]]) {
      const row = { ...creation(id), private_file: flag };
      await changeDocumentRows({ ...selected(root, id), rows: [row] });
      assert.equal((await lstat(join(root, id.slice(1)))).mode & 0o777, 0o644);
    }
  } finally { process.umask(oldMask); }
});

test('private creation refuses an existing document and does not change bytes, identity, inode or permissions', async () => {
  const root = scratch();
  const path = join(root, 'new.json');
  await writeFile(path, '{"original":true}\n', { mode: 0o644 });
  const before = { bytes: await readFile(path), stat: await lstat(path) };
  await assert.rejects(changeDocumentRows({ ...selected(root), rows: [creation()] }), error => error.code === 'document_changed');
  await assert.rejects(changeDocumentRows({ ...selected(root), rows: [{ ...creation(), if_identity: makeHashCodeHexFromBytes(before.bytes) }] }), error => error.code === 'bad_input');
  assert.deepEqual(await readFile(path), before.bytes);
  const after = await lstat(path);
  assert.equal(after.mode, before.stat.mode);
  assert.equal(after.ino, before.stat.ino);
  assert.deepEqual(await readdir(root), ['new.json']);
});

test('private creation refuses incomplete, property, non-UTF-8, NUL or nonboolean requests before writing', async () => {
  const root = scratch();
  const missingIdentity = creation(); delete missingIdentity.if_identity;
  const missingText = creation(); delete missingText.text;
  for (const row of [missingIdentity, missingText, { ...creation(), if_identity: '1f:old' },
    { ...creation(), values: { 'note.status': 'changed' } }, { ...creation(), text: '\u0000' },
    { ...creation(), text: '\ud800' }, { ...creation(), private_file: 'true' }]) {
    await assert.rejects(changeDocumentRows({ ...selected(root), rows: [row] }), error => error.code === 'bad_input');
    await absent(join(root, 'new.json'));
  }
  assert.deepEqual(await readdir(root), []);
});

test('private creation requires positive path selection even for ordinary markdown', async () => {
  const root = scratch();
  await assert.rejects(changeDocumentRows({ root, rows: [creation('/new.md')] }), error => error.code === 'bad_input');
  await absent(join(root, 'new.md'));
});

test('a backend without private-file capability refuses before reading or writing anything', async () => {
  let touches = 0;
  const touch = () => { touches += 1; throw new Error('must not touch files'); };
  const read = documentRowSources({ files: { capabilities: {}, entry: touch, list: touch, read: touch, writeIfUnchanged: touch } }).sources.documents;
  await assert.rejects(read.write({ source: { of: '/', paths: ['/new.json'], text_extensions: ['json'] }, rows: [creation()] }), error => error.code === 'not_written');
  assert.equal(touches, 0);
});

test('private creation does not downgrade require_atomic or create directories after its refusal', async () => {
  const root = scratch();
  await assert.rejects(changeDocumentRows({ ...selected(root, '/missing/new.json'), require_atomic: true,
    rows: [creation('/missing/new.json')] }), error => error.code === 'not_written');
  await absent(join(root, 'missing'));
  assert.deepEqual(await readdir(root), []);
});

test('the low-level existing folder owner independently rejects a permission rewrite and malformed private option', async () => {
  const root = scratch();
  const files = await folderFiles(root);
  assert.equal(files.capabilities.private_file_creation, true);
  for (const [expected, private_file] of [['1f:existing', true], [null, 'true']]) {
    await assert.rejects(files.writeIfUnchanged('/new.json', '{}', expected, 'text/plain', { private_file }), error => error.code === 'bad_input');
  }
  await absent(join(root, 'new.json'));
});

test('the original declared CLI passes the explicit private option to the same owner', async () => {
  const root = scratch();
  const command = fileURLToPath(new URL('../do-work/documents.mjs', import.meta.url));
  const request = { ...selected(root), rows: [creation()] }; delete request.root;
  const run = spawnSync(process.execPath, [command, 'set', '--root', root, '--stdin'], {
    encoding: 'utf8', input: JSON.stringify(request), timeout: 30000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.signal, null);
  assert.equal(JSON.parse(run.stdout).kept.length, 1);
  assert.equal((await lstat(join(root, 'new.json'))).mode & 0o777, 0o600);
});

test('the registered writer card declares the private creation option and its precise limitations', async () => {
  const card = JSON.parse(await readFile(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
  const row = card.records.find(row => row.payload.id === 'tool:change-a-document-row').payload;
  assert.equal(row.input_schema.properties.rows.items.properties.private_file.type, 'boolean');
  assert.match(row.description, /inherited ACLs/);
  assert.match(row.description, /ordinary folder concurrency contract/);
});
