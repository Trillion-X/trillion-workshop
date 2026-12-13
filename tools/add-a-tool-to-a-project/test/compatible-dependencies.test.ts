// A new tool can use an existing dependency whose runtime files are unchanged at the newer source commit.
// It cannot use a changed dependency, another source, or an edited copy merely because the folder name matches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { add, writeImportNames } from '../do-work/add.ts';
import { fileDigest } from '../../content-identity/read-data/manifest.mjs';
import { emptyProject, makeRepo, makeRegistry, pinOf, standInTool } from './fixtures.ts';

function land(repo: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Example', '-c', 'user.email=maker@example.com', 'commit', '-qm', 'a new tool']);
  return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

for (const changed of [false, true]) test(`a newer source with ${changed ? 'changed' : 'identical'} dependency runtime files ${changed ? 'requires a sync' : 'reuses the recorded copy'}`, async () => {
  const { repo, commit } = makeRepo(standInTool('helper'));
  const project = emptyProject();
  const first = await add({ project, tool: 'helper', from: { repo, path: 'tools/helper', commit }, prepare: false });
  assert.deepEqual(first.refused, []);
  const recordFile = join(project, 'where-each-tool-comes-from.json');
  const before = readFileSync(recordFile, 'utf8');
  const helper = JSON.parse(before).tools.helper;
  const next = land(repo, { ...standInTool('greet', {}, ['helper']), ...(changed ? { 'tools/helper/do-work/x.mjs': 'export const name = "changed helper";\n' } : {}) });
  const result = await add({ project, tool: 'greet', from: { repo, path: 'tools/greet', commit: next }, prepare: false });
  if (changed) {
    assert.equal(result.refused.length, 1);
    assert.equal(result.refused[0].why, 'other-version-present');
    assert.equal(readFileSync(recordFile, 'utf8'), before);
    assert.equal(existsSync(join(project, 'greet')), false);
  } else {
    assert.deepEqual(result.refused, []);
    assert.deepEqual(result.added.map(one => one.tool), ['greet']);
    assert.deepEqual(result.already, ['helper']);
    assert.deepEqual(JSON.parse(readFileSync(recordFile, 'utf8')).tools.helper, helper, 'its own source pin and copy record stay unchanged');
    assert.ok(existsSync(join(project, 'greet', 'do-work', 'x.mjs')));
  }
});

test('an edited existing dependency refuses the new tool without changing either copy or the record', async () => {
  const { repo, commit } = makeRepo(standInTool('helper'));
  const project = emptyProject();
  await add({ project, tool: 'helper', from: { repo, path: 'tools/helper', commit }, prepare: false });
  const recordFile = join(project, 'where-each-tool-comes-from.json');
  const before = readFileSync(recordFile, 'utf8');
  const file = join(project, 'helper', 'do-work', 'x.mjs');
  const edit = 'export const name = "my independent edit";\n';
  writeFileSync(file, edit);
  const next = land(repo, standInTool('greet', {}, ['helper']));
  const result = await add({ project, tool: 'greet', from: { repo, path: 'tools/greet', commit: next }, prepare: false });
  assert.equal(result.refused[0].why, 'edited-copy');
  assert.equal(readFileSync(recordFile, 'utf8'), before);
  assert.equal(readFileSync(file, 'utf8'), edit);
  assert.equal(existsSync(join(project, 'greet')), false);
});

test('a registry pointer moved to another source path cannot reuse identical bytes under the old provenance', async () => {
  const original = standInTool('helper');
  const moved = Object.fromEntries(Object.entries(original).map(([path, bytes]) => [path.replace('tools/helper/', 'tools/moved/'), bytes]));
  const { repo, commit } = makeRepo({ ...original, ...moved, ...standInTool('greet', {}, ['moved']) });
  const project = emptyProject();
  const registry = makeRegistry(repo, commit, ['helper', 'greet']);
  const first = await add({ project, tool: 'helper', from: registry, prepare: false });
  assert.deepEqual(first.refused, []);
  const recordFile = join(project, 'where-each-tool-comes-from.json');
  const before = readFileSync(recordFile, 'utf8');
  const registryFile = join(registry, 'tools-in-this-registry.json');
  const data = JSON.parse(readFileSync(registryFile, 'utf8'));
  assert.equal(data.tools.helper.files_blake3, pinOf(repo, commit, 'tools/moved'));
  data.tools.helper.path = 'tools/moved';
  writeFileSync(registryFile, JSON.stringify(data));
  const result = await add({ project, tool: 'greet', from: registry, prepare: false });
  assert.equal(result.refused.length, 1);
  assert.equal(result.refused[0].why, 'other-version-present');
  assert.match(result.refused[0].said, /different source location/);
  assert.equal(readFileSync(recordFile, 'utf8'), before);
  assert.equal(existsSync(join(project, 'greet')), false);
});

test('an unrelated held copy keeps its recorded source location when a later add checks test-only imports', async () => {
  const original = standInTool('helper');
  const moved = Object.fromEntries(Object.entries(original).map(([path, bytes]) => [path.replace('tools/helper/', 'tools/moved/'), bytes]));
  const { repo, commit } = makeRepo({ ...original, ...moved, ...standInTool('greet'),
    'tools/greet/test/original.test.mjs': "import '../../helper/do-work/x.mjs';\n",
    'tools/greet/test/moved.test.mjs': "import '../../moved/do-work/x.mjs';\n",
  });
  const project = emptyProject();
  const registry = makeRegistry(repo, commit, ['helper', 'greet']);
  const first = await add({ project, tool: 'helper', from: registry, prepare: false });
  assert.deepEqual(first.refused, []);
  const recordFile = join(project, 'where-each-tool-comes-from.json');
  const held = JSON.parse(readFileSync(recordFile, 'utf8')).tools.helper;
  const registryFile = join(registry, 'tools-in-this-registry.json');
  const data = JSON.parse(readFileSync(registryFile, 'utf8'));
  assert.equal(data.tools.helper.files_blake3, pinOf(repo, commit, 'tools/moved'));
  data.tools.helper.path = 'tools/moved';
  writeFileSync(registryFile, JSON.stringify(data));
  const result = await add({ project, tool: 'greet', from: registry, prepare: false });
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.added.map(one => one.tool), ['greet']);
  assert.deepEqual(result.tests_left_out, [{ tool: 'greet', file: 'test/moved.test.mjs', import: '../../moved/do-work/x.mjs' }]);
  assert.ok(existsSync(join(project, 'greet/test/original.test.mjs')));
  assert.equal(existsSync(join(project, 'greet/test/moved.test.mjs')), false);
  const after = JSON.parse(readFileSync(recordFile, 'utf8'));
  assert.deepEqual(after.tools.helper, held);
});

test('identical dependency bytes with changed Git executable mode require synchronization', async () => {
  const {repo,commit}=makeRepo(standInTool('helper'));
  const project=emptyProject();
  assert.deepEqual((await add({project,tool:'helper',from:{repo,path:'tools/helper',commit},prepare:false})).refused,[]);
  const recordFile=join(project,'where-each-tool-comes-from.json');
  const before=readFileSync(recordFile,'utf8');
  land(repo,standInTool('greet',{},['helper']));
  execFileSync('git',['-C',repo,'update-index','--chmod=+x','tools/helper/do-work/x.mjs']);
  execFileSync('git',['-C',repo,'-c','user.name=Example','-c','user.email=maker@example.com','commit','-qm','change execution mode only']);
  const next=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
  assert.equal(pinOf(repo,commit,'tools/helper'),pinOf(repo,next,'tools/helper'));
  const result=await add({project,tool:'greet',from:{repo,path:'tools/greet',commit:next},prepare:false});
  assert.equal(result.refused[0]?.why,'other-version-present');
  assert.equal(readFileSync(recordFile,'utf8'),before);
  assert.equal(existsSync(join(project,'greet')),false);
});

test('a registry root with the same byte identity but a different executable bit cannot be reported as already installed', async () => {
  const {repo,commit}=makeRepo(standInTool('helper'));
  const project=emptyProject();
  const registry=makeRegistry(repo,commit,['helper']);
  const input={project,tool:'helper',from:registry,prepare:false};
  assert.deepEqual((await add(input)).refused,[]);
  assert.deepEqual((await add(input)).already,['helper']);
  const recordFile=join(project,'where-each-tool-comes-from.json');
  const before=readFileSync(recordFile,'utf8');
  execFileSync('git',['-C',repo,'update-index','--chmod=+x','tools/helper/do-work/x.mjs']);
  execFileSync('git',['-C',repo,'-c','user.name=Example','-c','user.email=maker@example.com','commit','-qm','change execution mode only']);
  const next=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const registryFile=join(registry,'tools-in-this-registry.json');
  const data=JSON.parse(readFileSync(registryFile,'utf8'));
  assert.equal(data.tools.helper.files_blake3,pinOf(repo,next,'tools/helper'));
  data.tools.helper.commit=next;
  writeFileSync(registryFile,JSON.stringify(data));
  const result=await add(input);
  assert.equal(result.refused[0]?.why,'other-version-present');
  assert.equal(readFileSync(recordFile,'utf8'),before);
});

for (const edited of [false, true]) test(`a legacy copy at its exact pinned revision ${edited ? 'refuses a local mode edit' : 'reuses unchanged modes without rewriting its record'}`, async () => {
  const {repo,commit}=makeRepo(standInTool('helper'));
  const project=emptyProject();
  const input={project,tool:'helper',from:{repo,path:'tools/helper',commit},prepare:false};
  assert.deepEqual((await add(input)).refused,[]);
  const recordFile=join(project,'where-each-tool-comes-from.json');
  const data=JSON.parse(readFileSync(recordFile,'utf8'));
  delete data.tools.helper.executable_files;
  writeFileSync(recordFile,JSON.stringify(data));
  const before=readFileSync(recordFile,'utf8');
  const file=join(project,'helper/do-work/x.mjs');
  const original=statSync(file).mode & 0o777;
  if (edited) chmodSync(file, original ^ 0o111);
  const result=await add(input);
  if (edited) {
    assert.equal(result.refused[0]?.why,'edited-copy');
    assert.match(result.refused[0].said,/execution mode/);
    assert.equal(statSync(file).mode & 0o777, original ^ 0o111);
  } else {
    assert.deepEqual(result.refused,[]);
    assert.deepEqual(result.already,['helper']);
  }
  assert.equal(readFileSync(recordFile,'utf8'),before);
});


test('import-name migration reproves source bytes against the correct repository when two repositories contain the same folder path', async () => {
  const a=makeRepo(standInTool('helper'));
  const b=makeRepo({...standInTool('helper'),...standInTool('visitor',{},['helper']),
    'tools/helper/do-work/x.mjs':'export const name = "second repository";\n'});
  const project=emptyProject();
  assert.deepEqual((await add({project,tool:'helper',from:{repo:a.repo,path:'tools/helper',commit:a.commit},prepare:false})).refused,[]);
  const registry=makeRegistry(b.repo,b.commit,['helper','visitor']);
  const registryFile=join(registry,'tools-in-this-registry.json');
  const pins=JSON.parse(readFileSync(registryFile,'utf8'));
  pins.tools['other-helper']=pins.tools.helper;
  delete pins.tools.helper;
  writeFileSync(registryFile,JSON.stringify(pins));
  const second=await add({project,tool:'visitor',from:registry,prepare:false});
  assert.deepEqual(second.refused,[]);
  const recordFile=join(project,'where-each-tool-comes-from.json');
  const record=JSON.parse(readFileSync(recordFile,'utf8'));
  assert.equal(record.tools.helper.source.path,record.tools['other-helper'].source.path);
  assert.notEqual(record.tools.helper.source.repo,record.tools['other-helper'].source.repo);
  const file=join(project,'visitor/do-work/x.mjs');
  const next=readFileSync(file,'utf8');
  assert.match(next,/import 'other-helper\/do-work\/x.mjs'/);
  // Reconstruct a previously recorded alias, with an independent customer edit.
  const before=next.replace('other-helper/do-work/x.mjs','old-other-helper/do-work/x.mjs');
  record.tools.visitor.projected_files['do-work/x.mjs']=fileDigest(Buffer.from(before));
  writeFileSync(recordFile,JSON.stringify(record));
  writeFileSync(file,before+'// customer edit\n');
  writeFileSync(join(project,'tsconfig.json'),JSON.stringify({compilerOptions:{paths:{
    'old-other-helper/*':['./other-helper/*'],
    'helper/*':['./helper/*']
  }}}));
  const result=await writeImportNames(project,'',[a.repo,b.repo]);
  assert.deepEqual(result.left,[]);
  assert.equal(readFileSync(file,'utf8'),next+'// customer edit\n');
  const after=JSON.parse(readFileSync(recordFile,'utf8'));
  assert.equal(after.tools.visitor.projected_files['do-work/x.mjs'],fileDigest(Buffer.from(next)));
  assert.deepEqual(after.tools.helper,record.tools.helper);
  assert.deepEqual(after.tools['other-helper'],record.tools['other-helper']);
  const settings=JSON.parse(readFileSync(join(project,'tsconfig.json'),'utf8'));
  assert.equal(settings.compilerOptions.paths['old-other-helper/*'],undefined);
  assert.deepEqual(settings.compilerOptions.paths['other-helper/*'],['./other-helper/*']);
});

for (const canonicalHasTarget of [false, true]) test(`selected-copy validation follows the actual canonical import destination (target present: ${canonicalHasTarget})`, async () => {
  const {repo,commit}=makeRepo({...standInTool('helper'),...standInTool('greet',{},['helper']),
    'tools/helper/do-work/other.mjs':'export const other = 1;\n'});
  const project=emptyProject();
  const source={repo,path:'tools/helper',commit};
  const narrow={...source,paths:['do-work/other.mjs']};
  assert.deepEqual((await add({project,tool:'helper',from:canonicalHasTarget?source:narrow,prepare:false})).refused,[]);
  assert.deepEqual((await add({project,tool:'helper',as:'z-helper',from:canonicalHasTarget?narrow:source,prepare:false})).refused,[]);
  const recordFile=join(project,'where-each-tool-comes-from.json');
  const before=readFileSync(recordFile,'utf8');
  assert.equal(existsSync(join(project,'helper/do-work/x.mjs')),canonicalHasTarget);
  assert.equal(existsSync(join(project,'z-helper/do-work/x.mjs')),!canonicalHasTarget);
  const result=await add({project,tool:'greet',from:{repo,path:'tools/greet',commit},prepare:false});
  if (!canonicalHasTarget) {
    assert.equal(result.refused[0]?.why,'import-target-missing');
    assert.equal(readFileSync(recordFile,'utf8'),before);
    assert.equal(existsSync(join(project,'greet')),false);
  } else {
    assert.deepEqual(result.refused,[]);
    assert.match(readFileSync(join(project,'greet/do-work/x.mjs'),'utf8'),/import 'helper\/do-work\/x\.mjs'/);
    assert.deepEqual(JSON.parse(readFileSync(recordFile,'utf8')).tools.greet.needs_tools,['helper']);
  }
});
