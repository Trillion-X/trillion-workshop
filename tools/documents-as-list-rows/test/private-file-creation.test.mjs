import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { changeDocumentRows } from '../read-data/rows.mjs';
import { folderFiles } from '../read-data/folder-files.mjs';
import { documentRowSources } from '../read-data/document-properties.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { createPrivateEvidence, readPrivateQualification, reconcileAttempt, stageReviewedInputs, SOURCE_FILES, verifyNativeSource } from './private-file-staging.native.mjs';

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

test('private catalogue creation returns its exact identity after publication without conflicting selection fields', async () => {
  const root = scratch();
  const row = creation();
  await writeFile(join(root, 'selection.json'), JSON.stringify([row.id]));
  const result = await changeDocumentRows({ root, paths_file: '/selection.json', text_extensions: ['json'], rows: [row] });
  const bytes = await readFile(join(root, 'new.json'));
  assert.equal(result.kept[0].identity, makeHashCodeHexFromBytes(bytes));
  assert.equal(bytes.toString('utf8'), row.text);
  assert.equal((await lstat(join(root, 'new.json'))).mode & 0o777, 0o600);
});

test('native source qualification refuses changed runtime data and fixture helper bytes from a real committed fixture', async () => {
  const root = scratch();
  for (const path of SOURCE_FILES) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), 'fixture\n'); }
  const git = args => execFileSync('git', ['--no-replace-objects', '-C', root, ...args], { encoding: 'utf8' }).trim();
  git(['init', '--quiet']); git(['add', '.']);
  git(['-c', 'user.name=Document fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Isolated source-guard fixture']);
  const commit = git(['rev-parse', 'HEAD']);
  assert.equal(verifyNativeSource(root, commit).length, SOURCE_FILES.length);
  for (const path of ['tools/documents-as-list-rows/read-data/document-properties.json', 'test-helpers/temp-folder.mjs']) {
    await writeFile(join(root, path), 'changed fixture\n');
    assert.throws(() => verifyNativeSource(root, commit));
    await writeFile(join(root, path), 'fixture\n');
  }
});

test('native evidence is fresh and descriptor-bound; existing directories, report symlinks and broad-mode qualification are refused', async () => {
  const root = scratch();
  const evidence = createPrivateEvidence(root, 'qualify');
  evidence.save({ state: 'started' }); evidence.save({ state: 'qualified' });
  assert.equal((await lstat(evidence.folder)).mode & 0o777, 0o700);
  assert.equal((await lstat(evidence.path)).mode & 0o777, 0o600);
  assert.equal(readPrivateQualification(evidence.folder).state, 'qualified');
  assert.throws(() => createPrivateEvidence(root, 'qualify'), error => error.code === 'EEXIST');
  const victim = join(root, 'untouched.json'); await writeFile(victim, 'original');
  await symlink(victim, join(evidence.folder, 'private-document-staging.json'));
  assert.throws(() => createPrivateEvidence(root, 'stage-reviewed-inputs'), error => error.code === 'EEXIST');
  assert.equal(await readFile(victim, 'utf8'), 'original');
  const other = scratch(); const folder = join(other, 'private-document-evidence'); await mkdir(folder, { mode: 0o700 });
  await writeFile(join(folder, 'private-document-owner-qualification.json'), '{}', { mode: 0o644 });
  assert.throws(() => readPrivateQualification(folder));
});

test('a real publish-then-formula-readback failure is reported as published but unverified, distinct from absent or different bytes', async () => {
  const root = scratch(); const row = creation();
  await writeFile(join(root, 'property-types.json'), JSON.stringify({ formulas: { sample: { kind: 'text', binding: {} } } }));
  const attempt = { destination: join(root, 'new.json'), identity: makeHashCodeHexFromBytes(Buffer.from(row.text)), bytes: Buffer.byteLength(row.text) };
  assert.equal(reconcileAttempt(attempt, makeHashCodeHexFromBytes).state, 'absent');
  await assert.rejects(changeDocumentRows({ ...selected(root), rows: [row] }), error => error.code === 'bad_document_types');
  const result = reconcileAttempt(attempt, makeHashCodeHexFromBytes);
  assert.equal(result.state, 'published_not_verified'); assert.equal(result.exact_requested_bytes, true);
  assert.equal(reconcileAttempt({ ...attempt, identity: '1f:wrong' }, makeHashCodeHexFromBytes).state, 'destination_differs');
});

test('a dangling second destination is refused before either private publication', async () => {
  const root = scratch();
  const first = join(root, 'first.json'), second = join(root, 'second.json');
  await symlink(join(root, 'missing-target.json'), second);
  const bytes = Buffer.from('{"fixture":true}\n');
  const inputs = [];
  for (const [index, to] of [first, second].entries()) {
    const from = join(root, `source-${index}.json`); await writeFile(from, bytes);
    inputs.push({ from, to, bytes: bytes.length, identity: makeHashCodeHexFromBytes(bytes) });
  }
  let writerCalls = 0;
  await assert.rejects(stageReviewedInputs(inputs, {}, () => {}, makeHashCodeHexFromBytes, (...args) => {
    writerCalls += 1; return changeDocumentRows(...args);
  }));
  assert.equal(writerCalls, 0); await absent(first);
  assert.ok((await lstat(second)).isSymbolicLink());
});

test('the same native staging flow publishes two exact private fixtures and preserves both original files', async () => {
  const root = scratch(); const inputs = [];
  for (let index = 0; index < 2; index += 1) {
    const bytes = Buffer.from(JSON.stringify({ fixture: index }) + '\n');
    const from = join(root, `source-${index}.json`), to = join(root, `private-${index}.json`);
    await writeFile(from, bytes, { mode: 0o644 });
    inputs.push({ from, to, bytes: bytes.length, identity: makeHashCodeHexFromBytes(bytes) });
  }
  const report = {}, snapshots = [];
  let writerCalls = 0;
  await stageReviewedInputs(inputs, report, () => snapshots.push(JSON.parse(JSON.stringify(report))), makeHashCodeHexFromBytes, (...args) => {
    writerCalls += 1; return changeDocumentRows(...args);
  });
  assert.equal(writerCalls, 2); assert.equal(report.state, 'staged');
  assert.ok(report.attempts.every(row => row.state === 'verified' && row.owner_returned && row.original_unchanged));
  assert.equal(snapshots.filter(row => row.attempts.some(one => one.state === 'publish_attempted')).length, 2);
  for (const input of inputs) {
    assert.equal(makeHashCodeHexFromBytes(await readFile(input.to)), input.identity);
    assert.equal(makeHashCodeHexFromBytes(await readFile(input.from)), input.identity);
    assert.equal((await lstat(input.to)).mode & 0o777, 0o600);
    assert.equal((await lstat(input.from)).mode & 0o777, 0o644);
  }
});

test('termination of an owned disposable child during a report update retains the complete synced publish-attempt snapshot', async () => {
  const root = scratch();
  const module = new URL('./private-file-staging.native.mjs', import.meta.url).href;
  const program = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    import { createPrivateEvidence } from ${JSON.stringify(module)};
    const evidence = createPrivateEvidence(${JSON.stringify(root)}, 'qualify');
    evidence.save({ state: 'publish_attempted', attempted: 1 });
    fs.writeSync = () => { process.kill(process.pid, 'SIGKILL'); };
    syncBuiltinESMExports();
    evidence.save({ state: 'verified', attempted: 1 });`;
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', program], { encoding: 'utf8', timeout: 30000 });
  assert.equal(run.signal, 'SIGKILL'); assert.equal(run.status, null);
  const kept = JSON.parse(await readFile(join(root, 'private-document-evidence/private-document-owner-qualification.json'), 'utf8'));
  assert.deepEqual(kept, { state: 'publish_attempted', attempted: 1 });
});
