// Import-name migration must preserve a customer's edits and its recorded baseline, and a refused migration must
// leave the old resolver usable. These are real Git repositories and real file writes, including two native callers.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileDigest } from '../../content-identity/read-data/manifest.mjs';
import { add, writeImportNames } from '../do-work/add.ts';
import { RECORD_FILE, RecordChanged, type RecordFile } from '../read-data/record.ts';
import { renameRequests } from '../read-data/project-files.ts';
import { emptyProject, makeRegistry, makeRepo, standInTool } from './fixtures.ts';

const OLD = 'previous/tools/';
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const page = 'kept/booking/do-work/x.mjs';
const second = 'kept/second/do-work/x.mjs';

async function oldProject() {
  const { repo, commit } = makeRepo({ ...standInTool('ui'), ...standInTool('booking', {}, ['ui']), ...standInTool('second', {}, ['ui']) });
  const project = emptyProject();
  const registry = makeRegistry(repo, commit, ['ui', 'booking', 'second']);
  for (const tool of ['booking', 'second']) assert.deepEqual((await add({ project, tool, from: registry, record_at: 'kept', prepare: false })).refused, []);
  const recordFile = join(project, 'kept', RECORD_FILE);
  const record: RecordFile = JSON.parse(readFileSync(recordFile, 'utf8'));
  for (const line of Object.values(record.tools)) {
    for (const path of Object.keys(line.projected_files ?? {})) {
      const file = join(project, line.at, path);
      const old = renameRequests(path, readFileSync(file), [['kept', OLD.slice(0, -1)]]);
      writeFileSync(file, old);
      line.projected_files![path] = fileDigest(old);
    }
  }
  writeFileSync(recordFile, json(record));
  writeFileSync(join(project, 'tsconfig.json'), json({ compilerOptions: { paths: Object.fromEntries(Object.entries(record.tools).flatMap(([name, line]) => [
    [`${OLD}${name}`, [`./${line.at}`]], [`${OLD}${name}/*`, [`./${line.at}/*`]],
  ])) } }));
  writeFileSync(join(project, 'app.mjs'), `import '${OLD}booking/do-work/x.mjs';\n`);
  execFileSync('git', ['-C', project, 'add', '-A']);
  return { project, repo, registry, record, recordFile };
}

function snapshot(project: string) {
  const files = execFileSync('git', ['-C', project, 'ls-files', '-z', '-c', '-o', '--exclude-standard']).toString().split('\0').filter(Boolean);
  return Object.fromEntries([...new Set(files)].filter(path => !path.split('/').some(part => part.startsWith('.naming-'))).sort().map(path => [path, { bytes: readFileSync(join(project, path)).toString('base64'), mode: lstatSync(join(project, path)).mode & 0o777 }]));
}

test('a later failed source fetch leaves all earlier copies, their record, and the old resolver untouched', async () => {
  const f = await oldProject();
  f.record.tools.second.source!.repo = f.repo;
  f.record.tools.second.copied_at_commit = 'f'.repeat(40);
  writeFileSync(f.recordFile, json(f.record));
  const before = snapshot(f.project);
  await assert.rejects(writeImportNames(f.project, 'kept', [f.repo]));
  assert.deepEqual(snapshot(f.project), before);
});

test('authorized customer edits and added imports are renamed without becoming the source baseline', async () => {
  const f = await oldProject();
  const original = readFileSync(join(f.project, page), 'utf8');
  const edited = `${original}export const customer = 'Ethos keeps this';\nimport '${OLD}second/do-work/x.mjs';\n`;
  writeFileSync(join(f.project, page), edited);
  chmodSync(join(f.project, page), 0o755);
  const out = await writeImportNames(f.project, 'kept', [f.repo]);
  assert.deepEqual(out.left, []);
  assert.equal(readFileSync(join(f.project, page), 'utf8'), edited.replaceAll(OLD, 'kept/'));
  assert.equal(lstatSync(join(f.project, page)).mode & 0o777, 0o755);
  const record: RecordFile = JSON.parse(readFileSync(f.recordFile, 'utf8'));
  assert.equal(record.tools.booking.projected_files!['do-work/x.mjs'], fileDigest(Buffer.from(original.replaceAll(OLD, 'kept/'))));
  assert.notEqual(record.tools.booking.projected_files!['do-work/x.mjs'], fileDigest(readFileSync(join(f.project, page))));
  const again = await add({ project: f.project, tool: 'booking', from: f.registry, prepare: false });
  assert.equal(again.refused.some(one => one.why === 'edited-copy'), true);
  assert.deepEqual(await writeImportNames(f.project, 'kept', [f.repo]), { settings: 'tsconfig.json', renamed: [], left: [] });
});

test('a customer adds an old-name request to an originally unprojected file without losing that edit', async () => {
  const f = await oldProject();
  const file = join(f.project, 'kept/ui/do-work/x.mjs');
  const edited = `${readFileSync(file, 'utf8')}import '${OLD}booking/do-work/x.mjs';\n`;
  writeFileSync(file, edited);
  await writeImportNames(f.project, 'kept', [f.repo]);
  assert.equal(readFileSync(file, 'utf8'), edited.replaceAll(OLD, 'kept/'));
  const record: RecordFile = JSON.parse(readFileSync(f.recordFile, 'utf8'));
  assert.equal(record.tools.ui.projected_files?.['do-work/x.mjs'] ?? record.tools.ui.files!['do-work/x.mjs'], f.record.tools.ui.files!['do-work/x.mjs']);
});

test('a wrong source digest refuses the whole migration before deleting the old aliases', async () => {
  const f = await oldProject();
  f.record.tools.second.files!['do-work/x.mjs'] = '0'.repeat(64);
  writeFileSync(f.recordFile, json(f.record));
  const before = snapshot(f.project);
  await assert.rejects(writeImportNames(f.project, 'kept', [f.repo]));
  assert.deepEqual(snapshot(f.project), before);
});

test('overlapping aliases use the longest matching name in customer-owned imports', async () => {
  const source = makeRepo({ ...standInTool('a'), ...standInTool('b') });
  const registry = makeRegistry(source.repo, source.commit, ['a', 'b']);
  const project = emptyProject();
  for (const tool of ['a', 'b']) assert.deepEqual((await add({ project, tool, from: registry, record_at: 'kept', prepare: false })).refused, []);
  writeFileSync(join(project, 'tsconfig.json'), json({ compilerOptions: { paths: { 'old/*': ['./kept/a/*'], 'old/sub/*': ['./kept/b/*'] } } }));
  writeFileSync(join(project, 'app.mjs'), "import 'old/sub/do-work/x.mjs';\nimport 'old/do-work/x.mjs';\n");
  await writeImportNames(project, 'kept', [source.repo]);
  assert.equal(readFileSync(join(project, 'app.mjs'), 'utf8'), "import 'kept/b/do-work/x.mjs';\nimport 'kept/a/do-work/x.mjs';\n");
});

test('an ambiguous inverse alias cannot manufacture an edited copy baseline', async () => {
  const f = await oldProject();
  writeFileSync(join(f.project, page), `${readFileSync(join(f.project, page), 'utf8')}export const local = 1;\n`);
  const settings = JSON.parse(readFileSync(join(f.project, 'tsconfig.json'), 'utf8'));
  settings.compilerOptions.paths['another-ui/*'] = ['./kept/ui/*'];
  writeFileSync(join(f.project, 'tsconfig.json'), json(settings));
  const before = snapshot(f.project);
  await assert.rejects(writeImportNames(f.project, 'kept', [f.repo]), /ambiguous|baseline/i);
  assert.deepEqual(snapshot(f.project), before);
});

test('an existing live copy-operation lock refuses names without modifying any file', async () => {
  const f = await oldProject();
  writeFileSync(join(f.project, 'kept/.where-each-tool-comes-from.lock'), json({ pid: process.pid }));
  const before = snapshot(f.project);
  await assert.rejects(writeImportNames(f.project, 'kept', [f.repo]), RecordChanged);
  assert.deepEqual(snapshot(f.project), before);
});

test('a concurrent editor discovered at commit keeps their bytes and every untouched old name', async () => {
  const f = await oldProject();
  const before = snapshot(f.project);
  const open = fs.openSync;
  const editor = `${readFileSync(join(f.project, second), 'utf8')}export const laterEdit = true;\n`;
  const replacement = mock.method(fs, 'openSync', ((path: unknown, ...args: unknown[]) => {
    if (String(path).endsWith('.where-each-tool-comes-from.lock')) writeFileSync(join(f.project, second), editor);
    return (open as Function)(path, ...args);
  }) as typeof fs.openSync);
  syncBuiltinESMExports();
  try { await assert.rejects(writeImportNames(f.project, 'kept', [f.repo]), /changed/i); }
  finally { replacement.mock.restore(); syncBuiltinESMExports(); }
  before[second].bytes = Buffer.from(editor).toString('base64');
  assert.deepEqual(snapshot(f.project), before);
});

test('a record edit made during placement is preserved and the migration files are rolled back', async () => {
  const f = await oldProject();
  const before = snapshot(f.project);
  const rename = fs.renameSync;
  const editedRecord = json({ ...f.record, customer_note: 'A later owner changed this record.' });
  let changed = false;
  const replacement = mock.method(fs, 'renameSync', ((from: unknown, into: unknown) => {
    const result = (rename as Function)(from, into);
    if (!changed && String(into) === join(f.project, page)) { changed = true; writeFileSync(f.recordFile, editedRecord); }
    return result;
  }) as typeof fs.renameSync);
  syncBuiltinESMExports();
  try { await assert.rejects(writeImportNames(f.project, 'kept', [f.repo]), /changed/i); }
  finally { replacement.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(changed, true);
  before[`kept/${RECORD_FILE}`].bytes = Buffer.from(editedRecord).toString('base64');
  assert.deepEqual(snapshot(f.project), before);
});

for (const where of ['second file', 'record']) test(`a failed ${where} rename restores this operation's earlier bytes and modes`, async () => {
  const f = await oldProject();
  const before = snapshot(f.project);
  const rename = fs.renameSync;
  let refused = false;
  const target = where === 'record' ? f.recordFile : join(f.project, second);
  const replacement = mock.method(fs, 'renameSync', ((from: unknown, into: unknown) => {
    if (!refused && String(into) === target) { refused = true; throw Object.assign(new Error('measured rename refusal'), { code: 'EACCES' }); }
    return (rename as Function)(from, into);
  }) as typeof fs.renameSync);
  syncBuiltinESMExports();
  try { await assert.rejects(writeImportNames(f.project, 'kept', [f.repo]), /rename refusal/); }
  finally { replacement.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(refused, true);
  assert.deepEqual(snapshot(f.project), before);
});

test('rollback never overwrites an editor who changed an already replaced file', async () => {
  const f = await oldProject();
  const before = snapshot(f.project);
  const rename = fs.renameSync;
  const editor = "export const laterEditorOwnsThis = true;\n";
  let refused = false;
  const replacement = mock.method(fs, 'renameSync', ((from: unknown, into: unknown) => {
    if (!refused && String(into) === join(f.project, second)) {
      refused = true;
      writeFileSync(join(f.project, page), editor);
      throw new Error('measured rename refusal after a later edit');
    }
    return (rename as Function)(from, into);
  }) as typeof fs.renameSync);
  syncBuiltinESMExports();
  try { await assert.rejects(writeImportNames(f.project, 'kept', [f.repo]), /changed|rollback|later edit/i); }
  finally { replacement.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(refused, true);
  before[page].bytes = Buffer.from(editor).toString('base64');
  assert.deepEqual(snapshot(f.project), before);
  const recovery = readdirSync(join(f.project, 'kept')).filter(name => name.startsWith('.naming-'));
  assert.equal(recovery.length, 1);
  const originals = readdirSync(join(f.project, 'kept', recovery[0])).filter(name => name.startsWith('before-'));
  assert.equal(originals.some(name => readFileSync(join(f.project, 'kept', recovery[0], name)).equals(Buffer.from(before[page].bytes, 'base64'))), false);
  assert.equal(originals.some(name => readFileSync(join(f.project, 'kept', recovery[0], name)).toString().includes(OLD)), true);
});

test('two real names callers converge or explicitly refuse a changed record without partial copies', async () => {
  const f = await oldProject();
  const cli = fileURLToPath(new URL('../do-work/add.ts', import.meta.url));
  const call = () => new Promise<{ code: number | null; err: string; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'names', tmpdir()], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    let out = '';
    child.stdout.on('data', bytes => { out += bytes; });
    child.stderr.on('data', bytes => { err += bytes; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, err, out }));
    child.stdin.end(json({ project: f.project, clones: [f.repo] }));
  });
  const results = await Promise.all([call(), call()]);
  assert.equal(results.some(result => result.code === 0), true, JSON.stringify(results));
  for (const result of results) if (result.code !== 0) assert.match(result.err + result.out, /RecordChanged|changed|holds/);
  for (const path of [page, second, 'app.mjs']) assert.equal(readFileSync(join(f.project, path), 'utf8').includes(OLD), false);
  const record: RecordFile = JSON.parse(readFileSync(f.recordFile, 'utf8'));
  for (const line of Object.values(record.tools)) for (const [path, digest] of Object.entries(line.projected_files ?? {})) assert.equal(fileDigest(readFileSync(join(f.project, line.at, path))), digest);
  assert.equal(existsSync(join(f.project, 'kept/.where-each-tool-comes-from.lock')), false);
});
