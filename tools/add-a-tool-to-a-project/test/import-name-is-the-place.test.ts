// A copy is imported by where it sits in the project, never by where it came from (read-data/import-names.mjs): the folder
// the record is in + its record line. The add writes that name in the copies, the import map into the project's
// tsconfig.json, and, once, every request of a copy under another name in the project's own code (writeImportNames), with
// no old name kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileDigest } from '../../content-identity/read-data/manifest.mjs';
import { add, writeImportNames } from '../do-work/add.ts';
import { RECORD_FILE, importMapOf, importRootOf, renamesOf, settingsWithImportMap, type RecordFile } from '../read-data/record.ts';
import { emptyProject, makeRegistry, makeRepo, standInTool } from './fixtures.ts';

/** A relative request as a file's text spells it, built so this test holds no relative request beside from. */
const q = (specifier: string): string => `'${specifier}'`;

const booking = (name: string): Record<string, string> => ({
  ...standInTool(name),
  [`tools/${name}/show/page.ts`]: `import { all } from ${q('../../ui/show/all.ts')};\nexport const page = all;\n`,
});

// The names a project held before: any other name that reaches the same copies.
const OLD = 'old-source/tools/';

const settings = (paths: Record<string, string[]>) => `${JSON.stringify({ compilerOptions: { strict: true, paths } }, null, 2)}\n`;

test('copies are imported by the record folder and their line, in the files, the import map and tsconfig.json', async () => {
  const { repo, commit } = makeRepo({ ...standInTool('ui'), ...booking('booking'), 'tools/ui/show/all.ts': 'export const all = 1;\n' }, 'tool-source');
  const project = emptyProject();
  writeFileSync(join(project, 'tsconfig.json'), settings({ '@/app/*': ['./app/*'] }));
  const added = await add({ project, tool: 'booking', from: makeRegistry(repo, commit, ['ui', 'booking']), record_at: 'kept', prepare: false });
  assert.deepEqual(added.refused, []);
  assert.equal(readFileSync(join(project, 'kept', 'booking', 'show', 'page.ts'), 'utf8'),
    "import { all } from 'kept/ui/show/all.ts';\nexport const page = all;\n");
  const map = { 'kept/booking': ['./kept/booking'], 'kept/booking/*': ['./kept/booking/*'],
    'kept/ui': ['./kept/ui'], 'kept/ui/*': ['./kept/ui/*'] };
  assert.deepEqual(added.import_map, map);
  assert.deepEqual(added.import_names, { settings: 'tsconfig.json', renamed: [], left: [] });
  assert.equal(readFileSync(join(project, 'tsconfig.json'), 'utf8'), settings({ '@/app/*': ['./app/*'], ...map }));
});

test('copies of two sources in one project share the one root', async () => {
  const workshop = makeRepo(standInTool('ui'), 'tool-source');
  const engine = makeRepo(standInTool('formula-engine'), 'engine-source');
  const project = emptyProject();
  await add({ project, tool: 'ui', from: makeRegistry(workshop.repo, workshop.commit, ['ui']), record_at: 'kept', prepare: false });
  const second = await add({ project, tool: 'formula-engine', from: makeRegistry(engine.repo, engine.commit, ['formula-engine']), prepare: false });
  assert.deepEqual(second.refused, []);
  assert.deepEqual(Object.keys(second.import_map!).sort(), ['kept/formula-engine', 'kept/formula-engine/*', 'kept/ui', 'kept/ui/*']);
});

test('the names step writes a project still on old names once: its own code, its copies and their lines, its settings', async () => {
  const { repo, commit } = makeRepo({ ...standInTool('ui'), ...booking('booking'), 'tools/ui/show/all.ts': 'export const all = 1;\n' }, 'tool-source');
  const project = emptyProject();
  const registry = makeRegistry(repo, commit, ['ui', 'booking']);
  const added = await add({ project, tool: 'booking', from: registry, record_at: 'kept', prepare: false });
  assert.deepEqual(added.refused, []);
  // The project as an older add left it: its copies, its own code and its settings name the copies by their source.
  const page = join(project, 'kept', 'booking', 'show', 'page.ts');
  const old = `import { all } from '${OLD}ui/show/all.ts';\nexport const page = all;\n`;
  writeFileSync(page, old);
  const recordFile = join(project, 'kept', RECORD_FILE);
  const record = JSON.parse(readFileSync(recordFile, 'utf8')) as RecordFile;
  record.tools.booking.projected_files = { 'show/page.ts': fileDigest(Buffer.from(old)) };
  writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
  mkdirSync(join(project, 'src'));
  writeFileSync(join(project, 'src', 'app.tsx'), `import { all } from '${OLD}ui/show/all.ts';\nimport { x } from '${OLD.slice(0, -7)}-extra/y';\nexport default all + x;\n`);
  writeFileSync(join(project, 'tsconfig.json'), settings({ '@/kept/*': ['./kept/*'],
    [`${OLD}ui`]: ['./kept/ui'], [`${OLD}ui/*`]: ['./kept/ui/*'],
    [`${OLD}booking`]: ['./kept/booking'], [`${OLD}booking/*`]: ['./kept/booking/*'] }));
  execFileSync('git', ['-C', project, 'add', '-A']);

  const written = await writeImportNames(project, 'kept', [repo]);
  assert.deepEqual(written, { settings: 'tsconfig.json', renamed: ['kept/booking/show/page.ts', 'src/app.tsx'], left: [] });
  assert.equal(readFileSync(join(project, 'src', 'app.tsx'), 'utf8'),
    `import { all } from 'kept/ui/show/all.ts';\nimport { x } from '${OLD.slice(0, -7)}-extra/y';\nexport default all + x;\n`);
  const now = "import { all } from 'kept/ui/show/all.ts';\nexport const page = all;\n";
  assert.equal(readFileSync(page, 'utf8'), now);
  const line = (JSON.parse(readFileSync(recordFile, 'utf8')) as RecordFile).tools.booking;
  assert.equal(line.projected_files!['show/page.ts'], fileDigest(Buffer.from(now)));
  assert.equal(readFileSync(join(project, 'tsconfig.json'), 'utf8'), settings({ '@/kept/*': ['./kept/*'],
    'kept/booking': ['./kept/booking'], 'kept/booking/*': ['./kept/booking/*'], 'kept/ui': ['./kept/ui'], 'kept/ui/*': ['./kept/ui/*'] }));
  // The copy is the one a fresh add writes, so adding again is already; a second names step renames nothing.
  const again = await add({ project, tool: 'booking', from: registry, prepare: false });
  assert.deepEqual([again.refused, again.already.sort()], [[], ['booking', 'ui']]);
  assert.deepEqual(await writeImportNames(project, 'kept', [repo]), { settings: 'tsconfig.json', renamed: [], left: [] });
});

test('the rule: a root is the record folder, every line with an at is named, and settings that are not JSON are left alone', () => {
  assert.equal(importRootOf('kept'), 'kept/');
  assert.equal(importRootOf(''), '');
  const record: RecordFile = { _what: 'a record', tools: {
    ui: { at: 'src/components/ui', from: { registry: 'https://example.invalid/r.git', tool: 'ui' }, synced: true },
    mine: { at: 'kept/mine', from: 'made-here', synced: false },
  } };
  assert.deepEqual(importMapOf(record, 'kept'), { 'kept/mine': ['./kept/mine'], 'kept/mine/*': ['./kept/mine/*'],
    'kept/ui': ['./src/components/ui'], 'kept/ui/*': ['./src/components/ui/*'] });
  assert.deepEqual(renamesOf(settings({ 'old/ui': ['./src/components/ui'], 'old/ui/*': ['./src/components/ui/*'], 'other/*': ['./x/*'] }), record, 'kept'),
    [['old/ui', 'kept/ui'], ['old/ui/*', 'kept/ui/*']]);
  assert.equal(settingsWithImportMap('{ // a comment\n}', record, 'kept'), null);
});
