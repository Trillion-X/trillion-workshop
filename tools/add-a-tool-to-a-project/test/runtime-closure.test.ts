// The closure of a copy follows runtime imports only. A test file is copied when everything it imports, code or data, is already
// in the closure, and is left out (and named in tests_left_out, with that import) when it is not. A loose file of the tools folder
// that runtime code imports is a need like a folder.
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { add } from '../do-work/add.ts';
import { FetchedCommit } from '../read-data/fetch-folder.ts';
import { foldersReached, projectCopy, testReach } from '../read-data/project-files.ts';
import { identityOfDigests } from '../../content-identity/read-data/manifest.mjs';
import { emptyProject, makeRepo, makeRegistry, pinOf, rootAt, scratch, standInTool } from './fixtures.ts';

/** A relative request as a file's text spells it: built here, so no relative request is spelled out beside from, import() or require() in this test. */
const q = (specifier: string): string => `'${specifier}'`;
const card = (name: string): Record<string, string> => standInTool(name);
const direct = (repo: string, commit: string, tool: string) => ({ repo, path: `tools/${tool}`, commit });

/** greet: runtime code that imports the loose file tools/helper.mjs; a sibling tool `other` no runtime file of greet imports. */
const world = (extra: Record<string, string> = {}): Record<string, string> => ({
  ...card('greet'),
  ...card('other'),
  'tools/greet/do-work/x.mjs': `import { helped } from ${q('../../helper.mjs')};\nexport const name = 'greet';\nexport const used = helped;\n`,
  'tools/helper.mjs': 'export const helped = 1;\n',
  'tools/other/data.json': '{"a":1}\n',
  ...extra,
});

test('a loose file of the tools folder that runtime code imports is copied as a folder holding it, and the import is written by name', async () => {
  const { repo, commit } = makeRepo(world());
  const project = emptyProject();
  const output = await add({ project, tool: 'greet', from: direct(repo, commit, 'greet'), prepare: false });
  assert.deepEqual(output.refused, []);
  assert.deepEqual(output.added.map(one => one.tool).sort(), ['greet', 'helper']);
  assert.equal(readFileSync(join(project, 'helper', 'helper.mjs'), 'utf8'), 'export const helped = 1;\n');
  assert.match(readFileSync(join(project, 'greet', 'do-work', 'x.mjs'), 'utf8'), new RegExp(`from '${rootAt('')}helper/helper\\.mjs'`, 'u'));
  const record = JSON.parse(readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8'));
  assert.deepEqual(record.tools.greet.needs_tools, ['helper']);
  assert.equal(record.tools.helper.source.path, 'tools/helper.mjs');
  assert.deepEqual(Object.keys(record.tools.helper.files), ['helper.mjs']);
  assert.deepEqual(output.import_map![`${rootAt('')}helper/*`], ['./helper/*']);
});

test('adding again finds a loose file\'s copy where the record says it is, and writes nothing', async () => {
  const { repo, commit } = makeRepo(world());
  const project = emptyProject();
  await add({ project, tool: 'greet', from: direct(repo, commit, 'greet'), prepare: false });
  const again = await add({ project, tool: 'greet', from: direct(repo, commit, 'greet'), prepare: false });
  assert.deepEqual(again.refused, []);
  assert.deepEqual(again.added, []);
  assert.deepEqual([...again.already].sort(), ['greet', 'helper']);
});

test('a test whose imports are all in the closure is copied; one that reaches a tool outside it, or outside the tools folder, is left out and named', async () => {
  const { repo, commit } = makeRepo(world({
    'tools/greet/test/inside.test.mjs': `import { name } from ${q('../do-work/x.mjs')};\nimport { helped } from ${q('../../helper.mjs')};\nexport const both = [name, helped];\n`,
    'tools/greet/test/outside-tool.test.mjs': `import { name } from ${q('../../other/do-work/x.mjs')};\nexport const seen = name;\n`,
    'tools/greet/test/outside-tools.test.mjs': `import { tempFolder } from ${q('../../../test-helpers/temp-folder.mjs')};\nexport const made = tempFolder;\n`,
  }));
  const project = emptyProject();
  const output = await add({ project, tool: 'greet', from: direct(repo, commit, 'greet'), prepare: false });
  assert.deepEqual(output.refused, []);
  assert.ok(existsSync(join(project, 'greet', 'test', 'inside.test.mjs')), 'the test that imports only closure files is copied');
  assert.ok(!existsSync(join(project, 'greet', 'test', 'outside-tool.test.mjs')));
  assert.ok(!existsSync(join(project, 'greet', 'test', 'outside-tools.test.mjs')));
  assert.deepEqual(output.tests_left_out, [
    { tool: 'greet', file: 'test/outside-tool.test.mjs', import: '../../other/do-work/x.mjs' },
    { tool: 'greet', file: 'test/outside-tools.test.mjs', import: '../../../test-helpers/temp-folder.mjs' },
  ]);
  assert.deepEqual(output.added.map(one => one.tool).sort(), ['greet', 'helper'], 'a tool only a test imports is not copied');
});

test('a tool only a test imports is no need: the record names only what runtime files import', async () => {
  const { repo, commit } = makeRepo(world({ 'tools/greet/test/reach.test.mjs': `import ${q('../../other/do-work/x.mjs')};\n` }));
  const project = emptyProject();
  const output = await add({ project, tool: 'greet', from: direct(repo, commit, 'greet'), prepare: false });
  assert.deepEqual(output.refused, []);
  const record = JSON.parse(readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8'));
  assert.deepEqual(record.tools.greet.needs_tools, ['helper']);
  assert.equal(record.tools.other, undefined);
  assert.deepEqual(Object.keys(record.tools.greet.files).filter(path => path.startsWith('test/')), []);
});

test('leaving out an unreachable test keeps a trustworthy copy manifest and an independently verifiable source pin', async () => {
  const { repo, commit } = makeRepo({
    ...standInTool('greet', {}, ['helper']),
    ...standInTool('helper'),
    'tools/greet/test/outside.test.mjs': `import ${q('../../../test-helpers/not-part-of-the-tool.mjs')};\n`,
    'tools/helper/test/outside.test.mjs': `import ${q('../../../test-helpers/not-part-of-the-tool.mjs')};\n`,
  });
  const registry = makeRegistry(repo, commit, ['greet', 'helper']);
  const project = emptyProject();
  const output = await add({ project, tool: 'greet', from: registry, prepare: false });
  assert.deepEqual(output.refused, []);
  assert.equal(output.tests_left_out.length, 2);
  const file = join(project, 'where-each-tool-comes-from.json');
  const before = readFileSync(file, 'utf8');
  const record = JSON.parse(before);
  for (const name of ['greet', 'helper']) {
    const line = record.tools[name];
    assert.equal(line.copied_at_files_blake3, identityOfDigests(line.files), `${name}: sync can trust the baseline it was given`);
    assert.equal(line.source_files_blake3, pinOf(repo, commit, `tools/${name}`), `${name}: the fetched source still matches its registry pin`);
    assert.equal(output.added.find(one => one.tool === name)!.files_blake3, line.copied_at_files_blake3);
  }
  assert.equal(record.tools.greet.closure_blake3, identityOfDigests(['greet', 'helper'].map(name => [name, record.tools[name].copied_at_files_blake3])));
  const again = await add({ project, tool: 'greet', from: registry, prepare: false });
  assert.deepEqual(again.refused, []);
  assert.deepEqual(again.added, []);
  assert.deepEqual(again.already.sort(), ['greet', 'helper']);
  assert.equal(readFileSync(file, 'utf8'), before, 'a repeated add does not rewrite the source identity into the copy identity');
});

test('a test that imports a test left out is left out too, and a test that reads another tool\'s data is left out naming it', async () => {
  const { repo, commit } = makeRepo(world({
    'tools/greet/test/fixture.mjs': `import ${q('../../other/do-work/x.mjs')};\nexport const fixture = 1;\n`,
    'tools/greet/test/chained.test.mjs': `import { fixture } from ${q('./fixture.mjs')};\nexport const x = fixture;\n`,
    'tools/greet/test/data.test.mjs': `export const data = new URL(${q('../../other/data.json')}, import.meta.url);\n`,
  }));
  const project = emptyProject();
  const output = await add({ project, tool: 'greet', from: direct(repo, commit, 'greet'), prepare: false });
  assert.deepEqual(output.refused, []);
  assert.deepEqual(output.tests_left_out.map(one => [one.file, one.import]), [
    ['test/chained.test.mjs', './fixture.mjs'],
    ['test/data.test.mjs', '../../other/data.json'],
    ['test/fixture.mjs', '../../other/do-work/x.mjs'],
  ]);
  assert.ok(!existsSync(join(project, 'greet', 'test')), 'no test file came in');
});

test('a test that imports a loose file or data of a tool already in the closure is copied, its request written by name', async () => {
  const { repo, commit } = makeRepo(world({
    'tools/greet/test/loose.test.mjs': `import { helped } from ${q('../../helper.mjs')};\nexport const h = helped;\n`,
    'tools/greet/do-work/uses-data.mjs': `export const data = new URL(${q('../../other/data.json')}, import.meta.url);\n`,
    'tools/greet/test/data.test.mjs': `export const data = new URL(${q('../../other/data.json')}, import.meta.url);\n`,
  }));
  const project = emptyProject();
  const output = await add({ project, tool: 'greet', from: direct(repo, commit, 'greet'), prepare: false });
  assert.deepEqual(output.refused, []);
  assert.deepEqual(output.tests_left_out, []);
  assert.deepEqual(output.added.map(one => one.tool).sort(), ['greet', 'helper', 'other']);
  assert.match(readFileSync(join(project, 'greet', 'test', 'loose.test.mjs'), 'utf8'), new RegExp(`from '${rootAt('')}helper/helper\\.mjs'`, 'u'));
});

test('a repository root keeps its directory layout and relative imports inside the app', () => {
  const appCode = `import value from ${q('./hooks.js')};\nexport const data = new URL(${q('../data/config.json')}, import.meta.url);\nexport default value;\n`;
  const files = {
    'web/app.tsx': appCode,
    'web/hooks.ts': 'export default 1;\n',
    'data/config.json': '{"kind":"app"}\n',
    'server/config.json': '{"kind":"server"}\n',
  };
  const { repo, commit } = makeRepo(files);
  const at = new FetchedCommit(scratch('root-source'), repo, commit, 0, [repo]);
  const fetched = at.folder('.');
  assert.deepEqual(Object.fromEntries(fetched.files.map(([file, bytes]) => [file, bytes.toString()])), files);
  assert.deepEqual(at.folder('.', ['data/config.json']).files.map(([file]) => file), ['data/config.json']);

  assert.deepEqual(foldersReached(fetched.files, '.'), []);
  const projected = projectCopy(fetched, { source: '.', at: 'copies/app', root: rootAt('copies') }, []);
  assert.deepEqual(projected, { files: fetched.files, projected: {}, unplaced: [], reached: [] });
  const original = new Set(Object.keys(files));
  const kept = new Set(['web/app.tsx', 'web/hooks.ts']);
  const appBytes = Buffer.from(appCode);
  const noCopies = () => null;
  assert.equal(testReach('web/app.tsx', appBytes, '.', original, original, noCopies), null);
  assert.equal(testReach('web/app.tsx', appBytes, '.', kept, original, noCopies), '../data/config.json');

  const outside = Buffer.from(`import ${q('../outside.mjs')};\n`);
  assert.equal(testReach('check.mjs', outside, '.', original, original, noCopies), '../outside.mjs');
  assert.deepEqual(foldersReached([['check.mjs', outside, false]], '.'), []);
});


test('a selected pointer cannot omit its own pinned static module target or silently substitute another file', async () => {
  const { repo, commit } = makeRepo({
    ...standInTool('root'),
    'tools/root/do-work/x.mjs': `import { answer } from ${q('./helper.js')};\nexport { answer };\n`,
    'tools/root/do-work/helper.js': 'export const answer = 42;\n',
    'tools/root/do-work/helper.ts': 'export const answer = 7;\n',
  });
  const paths = ['what-this-tool-does-and-how-to-run-it.json','do-work/x.mjs','do-work/helper.ts'];
  const rejected = emptyProject();
  const result = await add({project: rejected, tool:'root', from:{repo,path:'tools/root',commit,paths},prepare:false});
  assert.deepEqual(result.added, []);
  assert.ok(result.refused.some(one => one.why === 'import-target-missing' && one.missing_files?.includes('tools/root/do-work/helper.js')));
  assert.equal(existsSync(join(rejected,'where-each-tool-comes-from.json')),false);
  assert.equal(existsSync(join(rejected,'root')),false);
  const accepted = emptyProject();
  const good = await add({project: accepted, tool:'root', from:{repo,path:'tools/root',commit,paths:[...paths,'do-work/helper.js']},prepare:false});
  assert.deepEqual(good.refused,[]);
  assert.equal(readFileSync(join(accepted,'root','do-work','helper.js'),'utf8'),'export const answer = 42;\n');
});

test('a fresh selected dependency cannot replace its pinned static module with a similarly named source', async () => {
  const { repo, commit } = makeRepo({
    ...standInTool('root'),
    ...standInTool('helper'),
    'tools/root/do-work/x.mjs': `import { answer } from ${q('../../helper/do-work/answer.js')};\nexport { answer };\n`,
    'tools/helper/do-work/answer.js': 'export const answer = 42;\n',
    'tools/helper/do-work/answer.ts': 'export const answer = 7;\n',
  });
  const registry = makeRegistry(repo, commit, ['root', 'helper']);
  const registryPath = join(registry, 'tools-in-this-registry.json');
  const data = JSON.parse(readFileSync(registryPath, 'utf8'));
  const at = new FetchedCommit(scratch('selected-dependency-source'), repo, commit, 0, [repo]);
  const paths = ['what-this-tool-does-and-how-to-run-it.json', 'do-work/x.mjs', 'do-work/answer.ts'];
  const select = (selected: string[]) => {
    data.tools.helper.paths = selected;
    data.tools.helper.files_blake3 = at.folder('tools/helper', selected).files_blake3;
    writeFileSync(registryPath, JSON.stringify(data) + '\n');
  };
  select(paths);
  const rejected = emptyProject();
  const bad = await add({project: rejected, tool: 'root', from: registry, prepare: false});
  assert.deepEqual(bad.added, []);
  assert.ok(bad.refused.some(one => one.why === 'import-target-missing' && one.missing_files?.includes('tools/helper/do-work/answer.js')), JSON.stringify(bad.refused));
  assert.equal(existsSync(join(rejected, 'where-each-tool-comes-from.json')), false);
  const held = emptyProject();
  const first = await add({project: held, tool: 'helper', from: registry, prepare: false});
  assert.deepEqual(first.refused, []);
  const heldRecord = join(held, 'where-each-tool-comes-from.json');
  const heldBefore = readFileSync(heldRecord, 'utf8');
  const heldBad = await add({project: held, tool: 'root', from: registry, prepare: false});
  assert.deepEqual(heldBad.added, []);
  assert.ok(heldBad.refused.some(one => one.why === 'import-target-missing' && one.missing_files?.includes('tools/helper/do-work/answer.js')), JSON.stringify(heldBad.refused));
  assert.equal(readFileSync(heldRecord, 'utf8'), heldBefore);
  assert.equal(existsSync(join(held, 'root')), false);
  select([...paths, 'do-work/answer.js']);
  const accepted = emptyProject();
  const input = {project: accepted, tool: 'root', from: registry, prepare: false};
  const good = await add(input);
  assert.deepEqual(good.refused, []);
  assert.equal(readFileSync(join(accepted, 'helper', 'do-work', 'answer.js'), 'utf8'), 'export const answer = 42;\n');
  const record = join(accepted, 'where-each-tool-comes-from.json');
  const before = readFileSync(record, 'utf8');
  const again = await add(input);
  assert.deepEqual(again.refused, []);
  assert.deepEqual(again.added, []);
  assert.equal(readFileSync(record, 'utf8'), before);
});

test('selected source retains known literal late imports and exact data-file URLs, but does not guess generated files', async () => {
  const { repo, commit } = makeRepo({
    ...standInTool('root'),
    'tools/root/do-work/x.mjs': `export const later = () => import(${q('./helper.js')});\nexport const data = new URL(${q('./data.json')}, import.meta.url);\nexport const generated = new URL(${q('./generated.json')}, import.meta.url);\n`,
    'tools/root/do-work/helper.js': 'export const answer = 42;\n',
    'tools/root/do-work/helper.ts': 'export const answer = 7;\n',
    'tools/root/do-work/data.json': '{"answer":42}\n',
  });
  const paths = ['what-this-tool-does-and-how-to-run-it.json','do-work/x.mjs','do-work/helper.ts'];
  const rejected = emptyProject();
  const bad = await add({project: rejected, tool:'root', from:{repo,path:'tools/root',commit,paths},prepare:false});
  assert.deepEqual(bad.added, []);
  const missing = bad.refused.flatMap(one => one.missing_files ?? []);
  assert.ok(missing.includes('tools/root/do-work/helper.js'), JSON.stringify(bad.refused));
  assert.ok(missing.includes('tools/root/do-work/data.json'), JSON.stringify(bad.refused));
  assert.ok(!missing.includes('tools/root/do-work/generated.json'));
  assert.equal(existsSync(join(rejected,'where-each-tool-comes-from.json')),false);
  const accepted = emptyProject();
  const good = await add({project: accepted, tool:'root', from:{repo,path:'tools/root',commit,paths:[...paths,'do-work/helper.js','do-work/data.json']},prepare:false});
  assert.deepEqual(good.refused,[]);
  assert.equal(readFileSync(join(accepted,'root','do-work','data.json'),'utf8'),'{"answer":42}\n');
});

test('selected source preserves known literal directory addresses without widening the file selection', async () => {
  const { repo, commit } = makeRepo({
    ...standInTool('root'),
    'tools/root/do-work/x.mjs': `import { readdirSync } from 'node:fs';\nexport const entries = () => [readdirSync(new URL(${q('./assets/')}, import.meta.url)), readdirSync(new URL(${q('./assets')}, import.meta.url))];\nexport const generated = new URL(${q('./generated/')}, import.meta.url);\n`,
    'tools/root/do-work/assets/one.txt': 'one\n',
    'tools/root/do-work/assets/two.txt': 'two\n',
    'tools/root/do-work/assets-other/one.txt': 'not the referenced directory\n',
  });
  const paths = ['what-this-tool-does-and-how-to-run-it.json','do-work/x.mjs','do-work/assets-other/one.txt'];
  const rejected = emptyProject();
  const bad = await add({project:rejected,tool:'root',from:{repo,path:'tools/root',commit,paths},prepare:false});
  assert.deepEqual(bad.added,[]);
  const missing = bad.refused.flatMap(one => one.missing_files ?? []);
  assert.ok(missing.some(name => name.replace(/\/$/u,'') === 'tools/root/do-work/assets'),JSON.stringify(bad.refused));
  assert.ok(!missing.some(name => name.includes('generated')));
  assert.equal(existsSync(join(rejected,'where-each-tool-comes-from.json')),false);
  assert.equal(existsSync(join(rejected,'root')),false);
  const accepted = emptyProject();
  const input = {project:accepted,tool:'root',from:{repo,path:'tools/root',commit,paths:[...paths,'do-work/assets/one.txt']},prepare:false};
  const good = await add(input);
  assert.deepEqual(good.refused,[]);
  const output = execFileSync(process.execPath,['--input-type=module','-e',
    'import { pathToFileURL } from "node:url"; const m = await import(pathToFileURL(process.argv[1]).href); console.log(JSON.stringify(m.entries()));',
    join(accepted,'root','do-work','x.mjs')],{encoding:'utf8'});
  assert.deepEqual(JSON.parse(output),[['one.txt'],['one.txt']]);
  assert.equal(existsSync(join(accepted,'root','do-work','assets','two.txt')),false);
  const record = join(accepted,'where-each-tool-comes-from.json');
  const before = readFileSync(record,'utf8');
  const again = await add(input);
  assert.deepEqual(again.refused,[]);
  assert.deepEqual(again.added,[]);
  assert.equal(readFileSync(record,'utf8'),before);
});
