import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { manifestIdentity } from '../../content-identity/read-data/manifest.mjs';
import { tarGz } from '../../keep-and-wake-ai-sessions-on-this-computer/src/tar-gz.mjs';
import { exportSavedTool, exportSavedToolSnapshot } from '../do-work/export-saved-tool.mjs';
import { MAX_SAVED_BYTES, saveTool } from '../do-work/save-tool.mjs';
import { savedAndListedDatabase } from './saved-and-listed-database.mjs';

const descriptor = {
  kind: 'ai-tool-descriptor',
  id: 'tool:echo-saved',
  job: 'Print the example result',
  input_schema: { type: 'object' },
  invoke: { kind: 'container', run: ['sh', 'main.sh'], workdir: '/work', stdout: 'json', may_reach: [] },
};
const cardName = 'what-this-tool-does-and-how-to-run-it.json';
const projectPackages = 'project-tools';
const main = '#!/bin/sh\ncat lib/result.json\n';
const output = '{"echo":"from the saved tool"}\n';

async function saved(files, card = descriptor) {
  const db = savedAndListedDatabase();
  const row = await saveTool({ descriptor: card, files }, db.client);
  const project = tempFolder(join(tmpdir(), 'export-saved-tool-'));
  const toolsFolder = join(project, projectPackages);
  mkdirSync(toolsFolder);
  return { db, row, project, toolsFolder, input: { tool_id: card.id, fingerprint: row.fingerprint, tools_folder: toolsFolder } };
}

test('one saved row exports a tool card and exactly the files its existing container runs', async () => {
  const { db, row, project, toolsFolder, input } = await saved({ 'main.sh': main, 'lib/result.json': output });
  const exported = await exportSavedTool(input, db.client);
  assert.equal(exported.folder, join(toolsFolder, 'echo-saved'));
  assert.equal(exported.fingerprint, row.fingerprint);
  const files = [cardName, 'main.sh', 'lib/result.json'];
  assert.equal(exported.files_blake3, manifestIdentity(files.map(name => [name, readFileSync(join(exported.folder, name))])));
  const card = JSON.parse(readFileSync(join(exported.folder, cardName), 'utf8')).records[0].payload;
  assert.deepEqual(card, { ...descriptor, invoke: { ...descriptor.invoke, files: {
    package_files: [{ package: 'echo-saved', paths: ['lib/result.json', 'main.sh'], at: '/work' }],
  } } });
  const mount = card.invoke.files.package_files[0];
  assert.equal(readFileSync(join(project, projectPackages, mount.package, mount.paths[0]), 'utf8'), output);
  assert.equal(readFileSync(join(exported.folder, 'main.sh'), 'utf8'), main);
  assert.equal(statSync(join(exported.folder, 'main.sh')).mode & 0o100, 0o100);
  assert.deepEqual(JSON.parse(execFileSync(card.invoke.run[0], card.invoke.run.slice(1), { cwd: exported.folder })), { echo: 'from the saved tool' });
  assert.equal(db.saved.length, 1);
});

test('the export leaves a changed pin, deleted row, or existing destination untouched', async () => {
  const { db, row, toolsFolder, input } = await saved({ 'main.sh': main });
  await assert.rejects(exportSavedTool({ ...input, fingerprint: '1f:' + '0'.repeat(64) }, db.client), /exact fingerprint/);
  db.saved[0].status = 'deleted';
  await assert.rejects(exportSavedTool(input, db.client), /exact fingerprint/);
  assert.deepEqual(readdirSync(toolsFolder), []);
  db.saved[0].status = null;
  db.saved[0].files = Buffer.from('changed bytes');
  await assert.rejects(exportSavedTool(input, db.client), /exact fingerprint/);
  assert.deepEqual(readdirSync(toolsFolder), []);
  const old = await saveTool({ descriptor, files: { 'main.sh': main } }, db.client);
  assert.equal(old.fingerprint, row.fingerprint);
  mkdirSync(join(toolsFolder, 'echo-saved'));
  await assert.rejects(exportSavedTool(input, db.client), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(join(toolsFolder, 'echo-saved')), []);
});

test('a duplicate, reserved-card name, or outside path is refused before a folder is placed', async () => {
  const db = savedAndListedDatabase();
  const toolsFolder = tempFolder(join(tmpdir(), 'export-saved-invalid-'));
  for (const names of [['work/main.sh', 'work/main.sh'], ['work/' + cardName.toUpperCase()], ['work/lib/../../unowned']]) {
    const bytes = tarGz(names.map(name => ({ name, bytes: Buffer.from(main) })));
    const row = await saveTool({ descriptor, bytes_base64: Buffer.from(bytes).toString('base64') }, db.client);
    await assert.rejects(exportSavedTool({ tool_id: descriptor.id, fingerprint: row.fingerprint, tools_folder: toolsFolder }, db.client),
      /named twice|outside its working folder/);
    assert.deepEqual(readdirSync(toolsFolder), []);
  }
});

test('archive links are refused and a failed file write drops the unfinished folder', async () => {
  const db = savedAndListedDatabase();
  const archiveFolder = tempFolder(join(tmpdir(), 'export-saved-link-'));
  const toolsFolder = tempFolder(join(tmpdir(), 'export-saved-collision-'));
  mkdirSync(join(archiveFolder, 'work'));
  symlinkSync('missing', join(archiveFolder, 'work/link'));
  const linked = execFileSync('tar', ['-czf', '-', '-C', archiveFolder, 'work/link']);
  const link = await saveTool({ descriptor, bytes_base64: linked.toString('base64') }, db.client);
  await assert.rejects(exportSavedTool({ tool_id: descriptor.id, fingerprint: link.fingerprint, tools_folder: toolsFolder }, db.client),
    /neither a regular file nor a directory/);
  assert.deepEqual(readdirSync(toolsFolder), []);
  const collision = await saveTool({ descriptor, files: { lib: main, 'lib/result.json': output } }, db.client);
  await assert.rejects(exportSavedTool({ tool_id: descriptor.id, fingerprint: collision.fingerprint, tools_folder: toolsFolder }, db.client),
    { code: 'EEXIST' });
  assert.deepEqual(readdirSync(toolsFolder), []);
});

test('corrupt archives and excessive expanded archives leave the project unchanged', async () => {
  const db = savedAndListedDatabase();
  const toolsFolder = tempFolder(join(tmpdir(), 'export-saved-bounds-'));
  const broken = await saveTool({ descriptor, bytes_base64: Buffer.from('not an archive').toString('base64') }, db.client);
  await assert.rejects(exportSavedTool({ tool_id: descriptor.id, fingerprint: broken.fingerprint, tools_folder: toolsFolder }, db.client));
  const expanded = await saveTool({ descriptor, files: { 'main.sh': ' '.repeat(MAX_SAVED_BYTES) } }, db.client);
  assert.ok(expanded.bytes < MAX_SAVED_BYTES);
  await assert.rejects(exportSavedTool({ tool_id: descriptor.id, fingerprint: expanded.fingerprint, tools_folder: toolsFolder }, db.client),
    { code: 'ERR_BUFFER_TOO_LARGE' });
  assert.deepEqual(readdirSync(toolsFolder), []);
});

test('variant file declarations retain other folders and inherit the base package where applicable', async () => {
  const existing = { package: 'shared', paths: ['lib'], at: '/shared' };
  const invoke = {
    ...descriptor.invoke, files: { package_files: existing },
    by_input: { input: 'mode', variants: {
      more: { files: { package_files: [{ package: 'other', paths: ['src'], at: '/more' }] } },
      inherited: { files: { extra: { input: true } } },
      disabled: { files: null },
    } },
  };
  const { db, input } = await saved({ 'main.sh': main }, { ...descriptor, invoke });
  const { folder } = await exportSavedTool(input, db.client);
  const card = JSON.parse(readFileSync(join(folder, cardName), 'utf8')).records[0].payload;
  const own = { package: 'echo-saved', paths: ['main.sh'], at: '/work' };
  assert.deepEqual(card.invoke.files.package_files, [existing, own]);
  assert.deepEqual(card.invoke.by_input.variants.more.files.package_files, [invoke.by_input.variants.more.files.package_files[0], own]);
  assert.deepEqual(card.invoke.by_input.variants.inherited, invoke.by_input.variants.inherited);
  assert.equal(card.invoke.by_input.variants.disabled.files, null);
});

test('a supplied saved-row snapshot uses the same verified folder exporter without a database credential', async () => {
  const { db, row, toolsFolder } = await saved({ 'main.sh': main, 'lib/result.json': output });
  const original = db.saved[0];
  const snapshot = { tool_id: row.id, fingerprint: row.fingerprint, descriptor: original.descriptor,
    bytes_base64: Buffer.from(original.files).toString('base64'), status: null };
  assert.throws(() => exportSavedToolSnapshot({ ...snapshot, fingerprint: '1f:' + '0'.repeat(64) }, toolsFolder), /exact fingerprint/);
  assert.throws(() => exportSavedToolSnapshot({ ...snapshot, status: 'deleted' }, toolsFolder), /non-deleted/);
  assert.throws(() => exportSavedToolSnapshot({ ...snapshot, bytes_base64: snapshot.bytes_base64 + '!' }, toolsFolder), /base64 archive/);
  assert.throws(() => exportSavedToolSnapshot({ ...snapshot, descriptor: { ...snapshot.descriptor, id: 'tool:another' } }, toolsFolder), /valid card/);
  assert.deepEqual(readdirSync(toolsFolder), []);
  const result = exportSavedToolSnapshot(snapshot, toolsFolder);
  assert.equal(result.fingerprint, row.fingerprint);
  assert.equal(result.files_blake3, manifestIdentity([cardName, 'main.sh', 'lib/result.json'].map(name => [name, readFileSync(join(result.folder, name))])));
  assert.deepEqual(JSON.parse(execFileSync('sh', ['main.sh'], { cwd: result.folder })), { echo: 'from the saved tool' });
  assert.throws(() => exportSavedToolSnapshot(snapshot, toolsFolder), { code: 'EEXIST' });
  assert.equal(readFileSync(join(result.folder, 'main.sh'), 'utf8'), main);
});

test('export-saved-tool.mjs reaches no database driver: only export-saved-tool-from-database.mjs calls the code that loads pg', () => {
  const importsOf = name => [...readFileSync(new URL(`../do-work/${name}`, import.meta.url), 'utf8').matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)].map(match => match[1]);
  assert.ok(!importsOf('export-saved-tool.mjs').some(spec => spec === 'pg' || spec.includes('publish-tool-in-database')));
  assert.ok(importsOf('export-saved-tool-from-database.mjs').includes('./publish-tool-in-database.mjs'));
});
