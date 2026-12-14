import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { add } from '../do-work/add.ts';
import { manifestRequestsIn, omittedInheritedWorkspace, omittedWorkspaceManifest } from '../../move-code-between-trees/read-data/manifest-requests.mjs';
import { FetchedCommit } from '../read-data/fetch-folder.ts';
import { emptyProject, makeRepo, makeRegistry, pinOf, scratch, standInTool } from './fixtures.ts';

const crate=(name,body='')=>`[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n${body}\n`;
const world = () => ({
  ...standInTool('root'),
  'tools/root/Cargo.toml': crate('outer-tool', '[dependencies]\nhelper={package="shared-helper",path="../shared/crates/helper"}\n[package.metadata]\npath="../not-a-dependency"'),
  'tools/root/src/lib.rs': 'pub fn value()->u32 { helper::value() }\n',
  'tools/shared/Cargo.toml': '[workspace]\nresolver="2"\nmembers=["crates/helper"]\n',
  'tools/shared/crates/helper/Cargo.toml':crate('shared-helper','[dependencies]\nleaf={package="leaf-dep",path="../../../../crates/leaf"}'),
  'tools/shared/crates/helper/src/lib.rs':'pub fn value()->u32 { leaf::value() }\n',
  'crates/leaf/Cargo.toml':crate('leaf-dep'),
  'crates/leaf/src/lib.rs':'pub fn value()->u32 { 42 }\n',
});
test('the grammar adapter reads actual Cargo dependency fields and exact token spans', () => {
  const text = '[dependencies]\na={path="../a",version="1"}\n[build-dependencies.b]\npath="../b"\n[target.\'cfg(unix)\'.dependencies]\nc.path="../c"\n[workspace.dependencies]\nd={path="../d"}\n[package.metadata]\npath="../not-a-dependency"\n# e={path="../comment"}';
  const requests=manifestRequestsIn('Cargo.toml',text);
  assert.deepEqual(requests.map(r=>r.specifier),['../a','../b','../c','../d']);
  for(const r of requests) assert.equal(JSON.parse(text.slice(r.start,r.end)),r.specifier);
});
for (const registry of [false,true]) test(`pinned ${registry?'registry':'direct'} source copies the transitive Cargo path closure with no extra dependency pointers`, async () => {
  const {repo,commit}=makeRepo(world());
  const project=emptyProject();
  const from=registry?makeRegistry(repo,commit,['root']):{repo,path:'tools/root',commit};
  const input={project,tool:'root',from,prepare:false};
  const result=await add(input);
  assert.deepEqual(result.refused,[]);
  assert.deepEqual(result.added.map(x=>x.tool).sort(),['leaf','root','shared']);
  const file=join(project,'shared','crates','helper','Cargo.toml');
  assert.match(readFileSync(file,'utf8'),/path="\.\.\/\.\.\/\.\.\/leaf"/);
  const recordFile=join(project,'where-each-tool-comes-from.json');
  const record=JSON.parse(readFileSync(recordFile,'utf8'));
  assert.deepEqual(record.tools.root.needs_tools,['shared']);
  assert.deepEqual(record.tools.shared.needs_tools,['leaf']);
  assert.equal(record.tools.leaf.source.path,'crates/leaf');
  assert.equal(record.tools.leaf.copied_at_commit,commit);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  assert.deepEqual(metadata.packages.map(p=>p.name).sort(),['leaf-dep','outer-tool','shared-helper']);
  const again=await add(input);
  assert.deepEqual(again.refused,[]);
  assert.deepEqual(again.added,[]);
  assert.deepEqual(again.already.sort(),['leaf','root','shared']);
});
test('a selected source cannot silently omit its own required local crate', async ()=>{
  const files={...standInTool('root'),'tools/root/Cargo.toml':crate('outer-tool','[dependencies]\nhelper={path="local"}'),'tools/root/src/lib.rs':'pub fn value() {}','tools/root/local/Cargo.toml':crate('helper'),'tools/root/local/src/lib.rs':'pub fn value() {}'};
  const {repo,commit}=makeRepo(files);
  const project=emptyProject();
  const result=await add({project,tool:'root',from:{repo,path:'tools/root',commit,paths:['Cargo.toml','src/lib.rs']},prepare:false});
  assert.ok(result.refused.some(x=>x.why==='import-target-missing'));
  assert.equal(existsSync(join(project,'root')),false);
});
test('absolute and repository-escaping manifest paths are refused before destination writes', async ()=>{
  for(const path of ['/etc','../../../outside']) {
    const {repo,commit}=makeRepo({...standInTool('root'),'tools/root/Cargo.toml':crate('outer-tool',`[dependencies]\nhelper={path="${path}"}`),'tools/root/src/lib.rs':'pub fn value() {}'});
    const project=emptyProject();
    await assert.rejects(add({project,tool:'root',from:{repo,path:'tools/root',commit},prepare:false}),/dependency path/);
    assert.equal(existsSync(join(project,'root')),false);
  }
});

test('a copied workspace preserves inherited dependencies and glob membership through cross-root relocation', async () => {
  const files = world();
  files['tools/shared/Cargo.toml'] = '[workspace]\nresolver="2"\nmembers=["crates/*"]\n[workspace.package]\nversion="0.1.0"\nedition="2021"\n[workspace.dependencies]\nleaf={package="leaf-dep",path="../../crates/leaf"}\n';
  files['tools/shared/crates/helper/Cargo.toml'] = '[package]\nname="shared-helper"\nversion.workspace=true\nedition.workspace=true\n[dependencies]\nleaf.workspace=true\n';
  const {repo,commit}=makeRepo(files);
  const project=emptyProject();
  const result=await add({project,tool:'root',from:makeRegistry(repo,commit,['root']),prepare:false});
  assert.deepEqual(result.refused,[]);
  assert.deepEqual(result.added.map(x=>x.tool).sort(),['leaf','root','shared']);
  const workspace=join(project,'shared','Cargo.toml');
  assert.match(readFileSync(workspace,'utf8'),/path="\.\.\/leaf"/);
  assert.match(readFileSync(workspace,'utf8'),/members=\["crates\/\*"\]/);
  assert.match(readFileSync(join(project,'shared','crates','helper','Cargo.toml'),'utf8'),/leaf\.workspace=true/);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  assert.deepEqual(metadata.packages.map(p=>p.name).sort(),['leaf-dep','outer-tool','shared-helper']);
  const member=metadata.packages.find(p=>p.name==='shared-helper');
  assert.equal(member.version,'0.1.0');
  assert.equal(member.edition,'2021');
});

test('a manifest follows the pinned source project record to the exact nested copy, not its containing directory', async () => {
  const root = Object.fromEntries(Object.entries(standInTool('root')).map(([path, body]) => [path.replace('tools/root/', 'parts/root/'), body]));
  const {repo,commit} = makeRepo({
    ...root,
    'where-each-tool-comes-from.json': JSON.stringify({tools:{
      root:{at:'parts/root'}, helper:{at:'parts/vendor/helper'}
    }}),
    'parts/root/Cargo.toml': crate('outer-tool','[dependencies]\nhelper={path="../vendor/helper"}'),
    'parts/root/src/lib.rs':'pub fn value()->u32 { helper::value() }\n',
    'parts/vendor/helper/Cargo.toml':crate('helper'),
    'parts/vendor/helper/src/lib.rs':'pub fn value()->u32 { 42 }\n',
    'parts/vendor/unrelated/secret-placeholder.txt':'not part of the recorded dependency',
  });
  const project = emptyProject();
  const input = {project,tool:'root',from:{repo,path:'parts/root',commit},prepare:false};
  const result = await add(input);
  assert.deepEqual(result.refused,[]);
  assert.deepEqual(result.added.map(x=>x.tool).sort(),['helper','root']);
  assert.equal(existsSync(join(project,'vendor')),false);
  const recordFile=join(project,'where-each-tool-comes-from.json');
  const before=readFileSync(recordFile,'utf8');
  const record=JSON.parse(before);
  assert.equal(record.tools.helper.source.path,'parts/vendor/helper');
  assert.equal(record.tools.helper.copied_at_commit,commit);
  assert.deepEqual(record.tools.root.needs_tools,['helper']);
  assert.match(readFileSync(join(project,'root','Cargo.toml'),'utf8'),/path="\.\.\/helper"/);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  assert.deepEqual(metadata.packages.map(p=>p.name).sort(),['helper','outer-tool']);
  const again=await add(input);
  assert.deepEqual(again.refused,[]);
  assert.deepEqual(again.added,[]);
  assert.equal(readFileSync(recordFile,'utf8'),before);
});

test('selected workspace cannot silently omit its explicitly named member manifest', async () => {
  const {repo,commit}=makeRepo({
    ...standInTool('root'),
    'tools/root/Cargo.toml':'[workspace]\nresolver="2"\nmembers=["crates/helper"]\ndefault-members=["crates/helper"]\n',
    'tools/root/crates/helper/Cargo.toml':crate('helper'),
    'tools/root/crates/helper/src/lib.rs':'pub fn value()->u32 { 42 }\n',
  });
  const project=emptyProject();
  const refused=await add({project,tool:'root',from:{repo,path:'tools/root',commit,paths:['Cargo.toml']},prepare:false});
  assert.ok(refused.refused.some(x=>x.why==='import-target-missing'));
  assert.equal(existsSync(join(project,'root')),false);
  const result=await add({project,tool:'root',from:{repo,path:'tools/root',commit},prepare:false});
  assert.deepEqual(result.refused,[]);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  assert.deepEqual(metadata.packages.map(p=>p.name),['helper']);
  const again=await add({project,tool:'root',from:{repo,path:'tools/root',commit},prepare:false});
  assert.deepEqual(again.refused,[]);
  assert.deepEqual(again.added,[]);
});

test('workspace member tokens preserve exact spans and do not infer wildcard or exclude source edges', () => {
  const src='[workspace]\nmembers=["crates/helper", "other/*"]\ndefault-members=["crates/helper"]\nexclude=["unrelated"]\n';
  const refs=manifestRequestsIn('Cargo.toml',src);
  assert.deepEqual(refs.map(r=>r.specifier),['crates/helper','crates/helper']);
  for(const r of refs) assert.equal(JSON.parse(src.slice(r.start,r.end)),r.specifier);
});

test('a selected workspace cannot silently shrink a pinned glob membership', async () => {
  const {repo,commit}=makeRepo({
    ...standInTool('root'),
    'tools/root/Cargo.toml':'[workspace]\nresolver="2"\nmembers=["crates/*"]\n',
    'tools/root/crates/a/Cargo.toml':crate('a'),
    'tools/root/crates/a/src/lib.rs':'pub fn value()->u32 { 1 }\n',
    'tools/root/crates/b/Cargo.toml':crate('b'),
    'tools/root/crates/b/src/lib.rs':'pub fn value()->u32 { 2 }\n',
    'tools/root/unrelated.txt':'not a workspace member',
  });
  const project=emptyProject();
  const selected=['Cargo.toml','crates/a/Cargo.toml','crates/a/src/lib.rs'];
  const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths:selected},prepare:false};
  const refused=await add(input);
  assert.ok(refused.refused.some(x=>x.why==='import-target-missing' && x.missing_files?.includes('tools/root/crates/b/Cargo.toml')));
  assert.equal(existsSync(join(project,'root')),false);
  const complete={...input,from:{...input.from,paths:[...selected,'crates/b/Cargo.toml','crates/b/src/lib.rs']}};
  const result=await add(complete);
  assert.deepEqual(result.refused,[]);
  assert.equal(existsSync(join(project,'root','unrelated.txt')),false);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  assert.deepEqual(metadata.packages.map(p=>p.name).sort(),['a','b']);
  const again=await add(complete);
  assert.deepEqual(again.refused,[]);
  assert.deepEqual(again.added,[]);
});

test('exact workspace exclusions do not force acquisition of excluded crates or remove real dependency edges', async () => {
  const files={
    ...standInTool('root'),
    'tools/root/Cargo.toml':'[workspace]\nresolver="2"\nmembers=["crates/*"]\nexclude=["crates/b"]\n',
    'tools/root/crates/a/Cargo.toml':crate('a'),
    'tools/root/crates/a/src/lib.rs':'pub fn value()->u32 { 1 }\n',
    'tools/root/crates/b/Cargo.toml':crate('b'),
    'tools/root/crates/b/src/lib.rs':'pub fn value()->u32 { 2 }\n',
  };
  const selected=['Cargo.toml','crates/a/Cargo.toml','crates/a/src/lib.rs'];
  const refs=manifestRequestsIn('Cargo.toml',files['tools/root/Cargo.toml'],{workspacePatterns:true});
  assert.deepEqual(refs.map(r=>[r.how,r.specifier]),[
    ['manifest-member-pattern','crates/*'],['manifest-member-exclude','crates/b'],
  ]);
  const {repo,commit}=makeRepo(files);
  const project=emptyProject();
  const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths:selected},prepare:false};
  const result=await add(input);
  assert.deepEqual(result.refused,[]);
  assert.equal(existsSync(join(project,'root','crates','b')),false);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  assert.deepEqual(metadata.packages.map(p=>p.name),['a']);
  assert.deepEqual((await add(input)).added,[]);
  const required=makeRepo({...files,'tools/root/crates/a/Cargo.toml':crate('a','[dependencies]\nb={path="../b"}')});
  const other=emptyProject();
  const refused=await add({project:other,tool:'root',from:{repo:required.repo,path:'tools/root',commit:required.commit,paths:selected},prepare:false});
  assert.ok(refused.refused.some(x=>x.why==='import-target-missing'));
  assert.equal(existsSync(join(other,'root')),false);
});

test('workspace membership across separate wildcard directory levels preserves required crates only', async () => {
  const files={
    ...standInTool('root'),
    'tools/root/Cargo.toml':'[workspace]\nresolver="2"\nmembers=["groups/*/crates/*"]\nexclude=["groups/one/crates/b"]\n',
    'tools/root/groups/one/crates/a/Cargo.toml':crate('a'),
    'tools/root/groups/one/crates/a/src/lib.rs':'pub fn value()->u32 { 1 }\n',
    'tools/root/groups/one/crates/b/Cargo.toml':crate('b'),
    'tools/root/groups/one/crates/b/src/lib.rs':'pub fn value()->u32 { 2 }\n',
    'tools/root/groups/two/crates/c/Cargo.toml':crate('c'),
    'tools/root/groups/two/crates/c/src/lib.rs':'pub fn value()->u32 { 3 }\n',
    'tools/root/unrelated/d/Cargo.toml':crate('d'),
    'tools/root/unrelated/d/src/lib.rs':'pub fn value()->u32 { 4 }\n',
  };
  const {repo,commit}=makeRepo(files);
  const selected=['Cargo.toml','groups/one/crates/a/Cargo.toml','groups/one/crates/a/src/lib.rs'];
  const missing=emptyProject();
  const refused=await add({project:missing,tool:'root',from:{repo,path:'tools/root',commit,paths:selected},prepare:false});
  assert.ok(refused.refused.some(x=>x.why==='import-target-missing'));
  assert.equal(existsSync(join(missing,'root')),false);
  const project=emptyProject();
  const paths=[...selected,'groups/two/crates/c/Cargo.toml','groups/two/crates/c/src/lib.rs'];
  const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths},prepare:false};
  const result=await add(input);
  assert.deepEqual(result.refused,[]);
  assert.equal(existsSync(join(project,'root','groups','one','crates','b')),false);
  assert.equal(existsSync(join(project,'root','unrelated')),false);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  assert.deepEqual(metadata.packages.map(p=>p.name).sort(),['a','c']);
  assert.deepEqual((await add(input)).added,[]);
});

test('ordinary Cargo filename globs keep the exact required members without pulling unrelated directories', async () => {
  const files={
    ...standInTool('root'),
    'tools/root/Cargo.toml':'[workspace]\nresolver="2"\nmembers=["groups/g?/crates/lib.v*"]\n',
    'tools/root/groups/g1/crates/lib.va/Cargo.toml':crate('a'),
    'tools/root/groups/g1/crates/lib.va/src/lib.rs':'pub fn value()->u32 { 1 }\n',
    'tools/root/groups/g2/crates/lib.vb/Cargo.toml':crate('b'),
    'tools/root/groups/g2/crates/lib.vb/src/lib.rs':'pub fn value()->u32 { 2 }\n',
    'tools/root/groups/g22/crates/lib.vc/Cargo.toml':crate('c'),
    'tools/root/groups/g22/crates/lib.vc/src/lib.rs':'pub fn value()->u32 { 3 }\n',
    'tools/root/groups/g1/crates/libXvd/Cargo.toml':crate('d'),
    'tools/root/groups/g1/crates/libXvd/src/lib.rs':'pub fn value()->u32 { 4 }\n',
  };
  const {repo,commit}=makeRepo(files);
  const selected=['Cargo.toml','groups/g1/crates/lib.va/Cargo.toml','groups/g1/crates/lib.va/src/lib.rs'];
  const missing=emptyProject();
  const refused=await add({project:missing,tool:'root',from:{repo,path:'tools/root',commit,paths:selected},prepare:false});
  assert.ok(refused.refused.some(x=>x.why==='import-target-missing' && x.missing_files?.includes('tools/root/groups/g2/crates/lib.vb/Cargo.toml')));
  assert.equal(existsSync(join(missing,'root')),false);
  const project=emptyProject();
  const paths=[...selected,'groups/g2/crates/lib.vb/Cargo.toml','groups/g2/crates/lib.vb/src/lib.rs'];
  const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths},prepare:false};
  const result=await add(input);
  assert.deepEqual(result.refused,[]);
  assert.equal(existsSync(join(project,'root','groups','g22')),false);
  assert.equal(existsSync(join(project,'root','groups','g1','crates','libXvd')),false);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  assert.deepEqual(metadata.packages.map(p=>p.name).sort(),['a','b']);
  assert.deepEqual((await add(input)).added,[]);
});

test('Cargo directory glob with trailing slash cannot silently drop a workspace member', async () => {
  const files={
    ...standInTool('root'),
    'tools/root/Cargo.toml':'[workspace]\nresolver="2"\nmembers=["groups/g?/crates/lib.v*/"]\n',
    'tools/root/groups/g1/crates/lib.va/Cargo.toml':crate('a'),
    'tools/root/groups/g1/crates/lib.va/src/lib.rs':'pub fn value()->u32 { 1 }\n',
    'tools/root/groups/g2/crates/lib.vb/Cargo.toml':crate('b'),
    'tools/root/groups/g2/crates/lib.vb/src/lib.rs':'pub fn value()->u32 { 2 }\n',
    'tools/root/groups/g22/crates/lib.vc/Cargo.toml':crate('c'),
    'tools/root/groups/g22/crates/lib.vc/src/lib.rs':'pub fn value()->u32 { 3 }\n',
    'tools/root/groups/g1/crates/libXvd/Cargo.toml':crate('d'),
    'tools/root/groups/g1/crates/libXvd/src/lib.rs':'pub fn value()->u32 { 4 }\n',
  };
  const {repo,commit}=makeRepo(files);
  const selected=['Cargo.toml','groups/g1/crates/lib.va/Cargo.toml','groups/g1/crates/lib.va/src/lib.rs'];
  const missing=emptyProject();
  const refused=await add({project:missing,tool:'root',from:{repo,path:'tools/root',commit,paths:selected},prepare:false});
  assert.ok(refused.refused.some(x=>x.why==='import-target-missing' && x.missing_files?.includes('tools/root/groups/g2/crates/lib.vb/Cargo.toml')));
  assert.equal(existsSync(join(missing,'root')),false);
  const project=emptyProject();
  const paths=[...selected,'groups/g2/crates/lib.vb/Cargo.toml','groups/g2/crates/lib.vb/src/lib.rs'];
  const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths},prepare:false};
  const result=await add(input);
  assert.deepEqual(result.refused,[]);
  assert.equal(existsSync(join(project,'root','groups','g22')),false);
  assert.equal(existsSync(join(project,'root','groups','g1','crates','libXvd')),false);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  assert.deepEqual(metadata.packages.map(p=>p.name).sort(),['a','b']);
  assert.deepEqual((await add(input)).added,[]);
});

test('explicit Cargo build targets are source-file requirements, not crate directories or metadata', async () => {
  const manifest=crate('outer-tool','build="build/custom.rs"\n[lib]\npath="custom/library.rs"\n[[bin]]\nname="cli"\npath="custom/main.rs"\n[package.metadata]\npath="not-required.rs"');
  const refs=manifestRequestsIn('Cargo.toml',manifest,{buildTargets:true});
  assert.deepEqual(refs.map(r=>[r.how,r.specifier]),[
    ['manifest-file','build/custom.rs'],['manifest-file','custom/library.rs'],['manifest-file','custom/main.rs'],
  ]);
  for(const r of refs) assert.equal(JSON.parse(manifest.slice(r.start,r.end)),r.specifier);
  assert.deepEqual(manifestRequestsIn('Cargo.toml','[package]\nbuild=false\n',{buildTargets:true}),[]);
  const {repo,commit}=makeRepo({
    ...standInTool('root'),
    'tools/root/Cargo.toml':manifest,
    'tools/root/build/custom.rs':'fn main() {}',
    'tools/root/custom/library.rs':'pub fn value()->u32 { 42 }',
    'tools/root/custom/main.rs':'fn main() {}',
    'tools/root/unrelated.rs':'not a target',
  });
  const selected=['Cargo.toml','custom/library.rs','custom/main.rs','build/custom.rs'];
  for(const omitted of selected.slice(1)){
    const project=emptyProject();
    const result=await add({project,tool:'root',from:{repo,path:'tools/root',commit,paths:selected.filter(p=>p!==omitted)},prepare:false});
    assert.ok(result.refused.some(x=>x.why==='import-target-missing'&&x.missing_files?.includes('tools/root/'+omitted)));
    assert.equal(existsSync(join(project,'root')),false);
  }
  const project=emptyProject();
  const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths:selected},prepare:false};
  const result=await add(input);
  assert.deepEqual(result.refused,[]);
  assert.equal(existsSync(join(project,'root','unrelated.rs')),false);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  for(const target of metadata.packages[0].targets) assert.equal(existsSync(target.src_path),true);
  assert.deepEqual(metadata.packages[0].targets.map(t=>t.kind[0]).sort(),['bin','custom-build','lib']);
  assert.deepEqual((await add(input)).added,[]);
});


test('selected modern Cargo packages preserve conventional build inputs while respecting opt-outs', async () => {
  const source = {
    ...standInTool('root'),
    'tools/root/Cargo.toml':'[package]\nname="outer-tool"\nversion="0.1.0"\nedition="2021"\n',
    'tools/root/build.rs':'fn main() {}',
    'tools/root/src/lib.rs':'pub fn value()->u32 { 42 }',
    'tools/root/src/main.rs':'fn main() {}',
    'tools/root/src/bin/cli.rs':'fn main() {}',
    'tools/root/src/bin/nested/main.rs':'fn main() {}',
    'tools/root/unrelated.txt':'not a target',
  };
  const {repo,commit}=makeRepo(source);
  const paths=['Cargo.toml','build.rs','src/lib.rs','src/main.rs','src/bin/cli.rs','src/bin/nested/main.rs'];
  for (const omitted of paths.slice(1)) {
    const project=emptyProject();
    const result=await add({project,tool:'root',from:{repo,path:'tools/root',commit,paths:paths.filter(p=>p!==omitted)},prepare:false});
    assert.ok(result.refused.some(x=>x.why==='import-target-missing'&&x.missing_files?.includes('tools/root/'+omitted)), omitted);
    assert.equal(existsSync(join(project,'root')),false);
  }
  const project=emptyProject();
  const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths},prepare:false};
  assert.deepEqual((await add(input)).refused,[]);
  const targets=(manifest:string)=>JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',manifest],{encoding:'utf8'})).packages[0].targets;
  const actual=targets(join(project,'root','Cargo.toml'));
  assert.deepEqual(actual.map(t=>t.kind[0]).sort(),['bin','bin','bin','custom-build','lib']);
  for (const target of actual) assert.equal(existsSync(target.src_path),true);
  assert.equal(existsSync(join(project,'root','unrelated.txt')),false);
  assert.deepEqual((await add(input)).added,[]);
  const disabled=makeRepo({...source,'tools/root/Cargo.toml':source['tools/root/Cargo.toml']+'build=false\nautobins=false\n'});
  const other=emptyProject();
  const result=await add({project:other,tool:'root',from:{repo:disabled.repo,path:'tools/root',commit:disabled.commit,paths:['Cargo.toml','src/lib.rs']},prepare:false});
  assert.deepEqual(result.refused,[]);
  assert.deepEqual(targets(join(other,'root','Cargo.toml')).map(t=>t.kind[0]),['lib']);
});

test('legacy Cargo packages without explicit binary targets retain conventional binaries', async () => {
  const manifest='[package]\nname="outer-tool"\nversion="0.1.0"\n';
  const source={
    ...standInTool('root'),
    'tools/root/Cargo.toml':manifest,
    'tools/root/src/lib.rs':'pub fn value()->u32 { 42 }',
    'tools/root/src/main.rs':'fn main() {}',
    'tools/root/src/bin/cli.rs':'fn main() {}',
    'tools/root/unrelated.txt':'not a target',
  };
  const selected=['Cargo.toml','src/lib.rs','src/main.rs','src/bin/cli.rs'];
  const targets=(project:string)=>JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'})).packages[0].targets;
  const {repo,commit}=makeRepo(source);
  const project=emptyProject();
  const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths:selected},prepare:false};
  const missing=await add({...input,from:{...input.from,paths:selected.filter(p=>p!=='src/bin/cli.rs')}});
  assert.ok(missing.refused.some(x=>x.why==='import-target-missing'&&x.missing_files?.includes('tools/root/src/bin/cli.rs')));
  assert.equal(existsSync(join(project,'root')),false);
  assert.deepEqual((await add(input)).refused,[]);
  assert.deepEqual(targets(project).map(t=>t.kind[0]).sort(),['bin','bin','lib']);
  assert.deepEqual((await add(input)).added,[]);
  const explicit=makeRepo({...source,'tools/root/Cargo.toml':manifest+'[[bin]]\nname="cli"\npath="src/bin/cli.rs"\n'});
  const other=emptyProject();
  const result=await add({project:other,tool:'root',from:{repo:explicit.repo,path:'tools/root',commit:explicit.commit,paths:['Cargo.toml','src/lib.rs','src/bin/cli.rs']},prepare:false});
  assert.deepEqual(result.refused,[]);
  assert.equal(existsSync(join(other,'root','src/main.rs')),false);
  assert.deepEqual(targets(other).map(t=>t.kind[0]).sort(),['bin','lib']);
});

test('selected Cargo workspace edition controls conventional binary discovery beside explicit targets', async () => {
  for (const edition of ['2015','2021']) for (const explicitWorkspace of [false,true]) {
    const root='[workspace]\nresolver="2"\nmembers=["member"]\n[workspace.package]\nedition="'+edition+'"\n';
    const member='[package]\nname="member"\nversion="0.1.0"\nedition.workspace=true\n'+(explicitWorkspace?'workspace=".."\n':'')+'[[bin]]\nname="cli"\npath="src/bin/cli.rs"\n';
    const {repo,commit}=makeRepo({
      ...standInTool('root'),
      'tools/root/Cargo.toml':root,
      'tools/root/member/Cargo.toml':member,
      'tools/root/member/src/lib.rs':'pub fn value() {}',
      'tools/root/member/src/main.rs':'fn main() {}',
      'tools/root/member/src/bin/cli.rs':'fn main() {}',
      'tools/root/member/unrelated.txt':'not a target',
    });
    const project=emptyProject();
    const paths=['Cargo.toml','member/Cargo.toml','member/src/lib.rs','member/src/bin/cli.rs'];
    const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths},prepare:false};
    const first=await add(input);
    if(edition==='2021') {
      assert.ok(first.refused.some(x=>x.why==='import-target-missing'&&x.missing_files?.includes('tools/root/member/src/main.rs')));
      assert.equal(existsSync(join(project,'root')),false);
      paths.push('member/src/main.rs');
      assert.deepEqual((await add(input)).refused,[]);
    } else assert.deepEqual(first.refused,[]);
    const manifest=join(project,'root','member','Cargo.toml');
    const actual=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',manifest],{encoding:'utf8'})).packages[0];
    assert.equal(actual.edition,edition);
    assert.deepEqual(actual.targets.map(t=>t.name).sort(),edition==='2021'?['cli','member','member']:['cli','member']);
    assert.equal(existsSync(join(project,'root','member','src/main.rs')),edition==='2021');
    assert.equal(existsSync(join(project,'root','member','unrelated.txt')),false);
    assert.deepEqual((await add(input)).added,[]);
  }
});

test('a selected Cargo member cannot discard the enclosing manifest it inherits from', async () => {
  const member='[package]\nname="member"\nversion.workspace=true\nedition="2021"\n';
  const root='[workspace]\nresolver="2"\nmembers=["member"]\n[workspace.package]\nversion="0.1.0"\n';
  const {repo,commit}=makeRepo({
    ...standInTool('root'),
    'tools/root/Cargo.toml':root,
    'tools/root/member/Cargo.toml':member,
    'tools/root/member/src/lib.rs':'pub fn value() {}',
    'tools/root/unrelated.txt':'not a target',
  });
  const project=emptyProject();
  const paths=['member/Cargo.toml','member/src/lib.rs'];
  const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths},prepare:false};
  const first=await add(input);
  assert.ok(first.refused.some(x=>x.why==='import-target-missing'&&x.missing_files?.includes('tools/root/Cargo.toml')));
  assert.equal(existsSync(join(project,'root')),false);
  paths.push('Cargo.toml');
  assert.deepEqual((await add(input)).refused,[]);
  const actual=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','member','Cargo.toml')],{encoding:'utf8'})).packages[0];
  assert.equal(actual.version,'0.1.0');
  assert.equal(existsSync(join(project,'root','unrelated.txt')),false);
  assert.deepEqual((await add(input)).added,[]);
});

test('a selected Cargo package keeps workspace semantics even with no inherited package fields', async () => {
  const member=crate('member');
  const root='[workspace]\nresolver="2"\nmembers=["member"]\n[profile.release]\nopt-level=1\n';
  const source={
    ...standInTool('root'),
    'tools/root/Cargo.toml':root,
    'tools/root/member/Cargo.toml':member,
    'tools/root/member/src/lib.rs':'pub fn value() {}',
    'tools/root/unrelated.txt':'not a target',
  };
  const {repo,commit}=makeRepo(source);
  const project=emptyProject();
  const paths=['member/Cargo.toml','member/src/lib.rs'];
  const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths},prepare:false};
  const first=await add(input);
  assert.ok(first.refused.some(x=>x.why==='import-target-missing'&&x.missing_files?.includes('tools/root/Cargo.toml')));
  assert.equal(existsSync(join(project,'root')),false);
  const complete={...input,from:{...input.from,paths:[...paths,'Cargo.toml']}};
  assert.deepEqual((await add(complete)).refused,[]);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','member','Cargo.toml')],{encoding:'utf8'}));
  assert.equal(metadata.workspace_root,join(project,'root'));
  assert.equal(existsSync(join(project,'root','unrelated.txt')),false);
  assert.deepEqual((await add(complete)).added,[]);
  // A non-workspace ancestor is not a reason to expand the selected copy.
  for (const manifest of [crate('unrelated'),root.replace('members=["member"]','members=[]\nexclude=["member"]')]) {
    const standalone=makeRepo({...source,'tools/root/Cargo.toml':manifest,'tools/root/src/lib.rs':'pub fn unrelated() {}'});
    const other=emptyProject();
    const result=await add({...input,project:other,from:{...input.from,repo:standalone.repo,commit:standalone.commit}});
    assert.deepEqual(result.refused,[]);
    assert.equal(existsSync(join(other,'root','Cargo.toml')),false);
  }
});

test('selected Cargo build roots retain their exact pinned lock without requiring unused member locks', async () => {
  for (const workspace of [false,true]) {
    const member = workspace ? 'member/' : '';
    const root = workspace ? '[workspace]\nresolver="2"\nmembers=["member"]\n' : crate('root');
    const source = {
      ...standInTool('root'),
      'tools/root/Cargo.toml': root,
      ...(workspace ? {
        'tools/root/member/Cargo.toml': crate('member'),
        'tools/root/member/Cargo.lock': 'not the workspace lock',
      } : {}),
      [`tools/root/${member}src/lib.rs`]: 'pub fn value() {}',
      'tools/root/unrelated.txt': 'not a build input',
    };
    const {repo}=makeRepo(source);
    const manifest=join(repo,'tools/root/Cargo.toml');
    execFileSync('cargo',['generate-lockfile','--offline','--manifest-path',manifest]);
    const lock=readFileSync(join(repo,'tools/root/Cargo.lock'),'utf8');
    const git=(...args:string[])=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
    git('add','tools/root/Cargo.lock');
    git('-c','user.name=Example','-c','user.email=maker@example.com','commit','-qm','pin actual Cargo lock');
    const commit=git('rev-parse','HEAD');
    const project=emptyProject();
    const paths=['Cargo.toml',...(workspace?['member/Cargo.toml']:[]),member+'src/lib.rs'];
    const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths},prepare:false};
    const first=await add(input);
    assert.ok(first.refused.some(x=>x.why==='import-target-missing'&&x.missing_files?.includes('tools/root/Cargo.lock')));
    assert.equal(existsSync(join(project,'root')),false);
    const complete={...input,from:{...input.from,paths:[...paths,'Cargo.lock']}};
    assert.deepEqual((await add(complete)).refused,[]);
    const copied=join(project,'root','Cargo.lock');
    assert.equal(readFileSync(copied,'utf8'),lock);
    execFileSync('cargo',['metadata','--locked','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')]);
    assert.equal(readFileSync(copied,'utf8'),lock);
    assert.equal(existsSync(join(project,'root','member','Cargo.lock')),false);
    assert.equal(existsSync(join(project,'root','unrelated.txt')),false);
    assert.deepEqual((await add(complete)).added,[]);
  }
});

test('the existing workspace reader remains loadable and preserves its scope during the pinned-reader transition', () => {
  const file='member/Cargo.toml';
  const member=crate('member');
  const inherited='[package]\nname="member"\nversion.workspace=true\n';
  const workspace='[workspace]\nmembers=["member"]\n[workspace.package]\nversion="0.1.0"\n';
  const paths=new Set(['Cargo.toml',file]);
  const omitted=()=>undefined;
  assert.equal(omittedInheritedWorkspace(file,member,paths,omitted),undefined);
  assert.equal(omittedInheritedWorkspace(file,inherited,paths,omitted),'Cargo.toml');
  assert.equal(omittedInheritedWorkspace(file,inherited,paths,p=>p==='Cargo.toml'?workspace:undefined),undefined);
  assert.equal(omittedWorkspaceManifest(file,member,paths,omitted,p=>p==='Cargo.toml'?workspace:undefined),'Cargo.toml');
  assert.equal(omittedWorkspaceManifest(file,member,paths,omitted,p=>p==='Cargo.toml'?crate('unrelated'):undefined),undefined);
});

test('nested standalone Cargo build roots preserve their pinned lock without copying an unrelated ancestor', async () => {
  for (const enclosing of ['none','package','excluded','excluded-trailing-slash','excluded-dot-slash']) {
    const source: Record<string,string> = {
      ...standInTool('root'),
      'tools/root/nested/Cargo.toml': crate('nested'),
      'tools/root/nested/src/lib.rs': 'pub fn value()->u32 { 42 }',
      'tools/root/unrelated.txt': 'not a build input',
    };
    if(enclosing==='package') {
      source['tools/root/Cargo.toml']=crate('unrelated');
      source['tools/root/src/lib.rs']='pub fn unrelated() {}';
    }
    if(enclosing.startsWith('excluded')) {
      const excludedPath=enclosing==='excluded-trailing-slash'?'nested/':enclosing==='excluded-dot-slash'?'./nested/':'nested';
      source['tools/root/Cargo.toml']='[workspace]\nresolver="2"\nmembers=[]\nexclude=['+JSON.stringify(excludedPath)+']\n';
    }
    const {repo}=makeRepo(source);
    const manifest=join(repo,'tools/root/nested/Cargo.toml');
    execFileSync('cargo',['generate-lockfile','--offline','--manifest-path',manifest]);
    const lock=readFileSync(join(repo,'tools/root/nested/Cargo.lock'),'utf8');
    const git=(...args:string[])=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
    git('add','tools/root/nested/Cargo.lock');
    git('-c','user.name=Example','-c','user.email=maker@example.com','commit','-qm','pin standalone nested Cargo lock');
    const commit=git('rev-parse','HEAD');
    const project=emptyProject();
    const paths=['nested/Cargo.toml','nested/src/lib.rs'];
    const input={project,tool:'root',from:{repo,path:'tools/root',commit,paths},prepare:false};
    const missing=await add(input);
    assert.ok(missing.refused.some(x=>x.why==='import-target-missing'&&x.missing_files?.includes('tools/root/nested/Cargo.lock')),enclosing);
    assert.equal(existsSync(join(project,'root')),false);
    const complete={...input,from:{...input.from,paths:[...paths,'nested/Cargo.lock']}};
    assert.deepEqual((await add(complete)).refused,[],enclosing);
    const copied=join(project,'root','nested','Cargo.lock');
    assert.equal(readFileSync(copied,'utf8'),lock);
    const metadata=JSON.parse(execFileSync('cargo',['metadata','--locked','--offline','--format-version','1','--manifest-path',join(project,'root','nested','Cargo.toml')],{encoding:'utf8'}));
    assert.equal(metadata.workspace_root,join(project,'root','nested'));
    assert.equal(readFileSync(copied,'utf8'),lock);
    assert.equal(existsSync(join(project,'root','Cargo.toml')),false);
    assert.equal(existsSync(join(project,'root','unrelated.txt')),false);
    assert.deepEqual((await add(complete)).added,[]);
  }
});


test('equivalent Cargo directory spellings acquire one pinned source and compile an executable through its transitive closure', async () => {
  const files=world();
  files['tools/root/Cargo.toml']=crate('outer-tool','[dependencies]\nhelper={package="shared-helper",path="../shared/crates/helper"}\nleaf={package="leaf-dep",path="../../crates/leaf/"}\n[build-dependencies]\nleaf={package="leaf-dep",path="../../crates/leaf"}');
  files['tools/root/src/main.rs']='fn main() { println!("{}", helper::value() + leaf::value()); }\n';
  const {repo,commit}=makeRepo(files);
  const project=emptyProject();
  const input={project,tool:'root',from:makeRegistry(repo,commit,['root']),prepare:false};
  const result=await add(input);
  assert.deepEqual(result.refused,[]);
  assert.deepEqual(result.added.map(x=>x.tool).sort(),['leaf','root','shared']);
  const recordFile=join(project,'where-each-tool-comes-from.json');
  const recordBytes=readFileSync(recordFile,'utf8');
  const record=JSON.parse(recordBytes);
  assert.equal(record.tools.leaf.source.path,'crates/leaf');
  assert.equal(record.tools.leaf.copied_at_commit,commit);
  assert.deepEqual(record.tools.root.needs_tools,['leaf','shared']);
  assert.deepEqual(record.tools.shared.needs_tools,['leaf']);
  const placed=readFileSync(join(project,'root','Cargo.toml'),'utf8');
  assert.deepEqual(manifestRequestsIn('Cargo.toml',placed).map(r=>r.specifier),['../shared/crates/helper','../leaf','../leaf']);
  const again=await add(input);
  assert.deepEqual(again.refused,[]);
  assert.deepEqual(again.added,[]);
  assert.equal(readFileSync(recordFile,'utf8'),recordBytes);
  const actual=execFileSync('cargo',['run','--offline','--quiet','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8',env:{...process.env,CARGO_TARGET_DIR:join(project,'.target')}});
  assert.equal(actual.trim(),'84');
});

test('an advertised source-local Cargo dependency remains pinned when its registry pointer advances independently', async () => {
  const files=world();
  const {repo,commit}=makeRepo(files);
  const project=emptyProject();
  const registry=makeRegistry(repo,commit,['root','shared']);
  const registryFile=join(registry,'tools-in-this-registry.json');
  const input={project,tool:'root',from:registry,prepare:false};
  const first=await add(input);
  assert.deepEqual(first.refused,[]);
  const recordFile=join(project,'where-each-tool-comes-from.json');
  const before=readFileSync(recordFile,'utf8');
  const record=JSON.parse(before);
  assert.equal(record.tools.shared.from.commit,commit);
  assert.equal(record.tools.shared.from.path,'tools/shared');
  const helper=join(repo,'tools/shared/crates/helper/src/lib.rs');
  writeFileSync(helper,'pub fn value()->u32 { 99 }');
  execFileSync('git',['-C',repo,'add','tools/shared/crates/helper/src/lib.rs']);
  execFileSync('git',['-C',repo,'-c','user.name=Example','-c','user.email=maker@example.com','commit','-qm','advance independent shared pointer']);
  const newer=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const pointers=JSON.parse(readFileSync(registryFile,'utf8'));
  pointers.tools.shared.commit=newer;
  pointers.tools.shared.files_blake3=pinOf(repo,newer,'tools/shared');
  writeFileSync(registryFile,JSON.stringify(pointers));
  const repeat=await add(input);
  assert.deepEqual(repeat.refused,[]);
  assert.deepEqual(repeat.added,[]);
  assert.deepEqual(repeat.already.sort(),['leaf','root','shared']);
  assert.equal(readFileSync(recordFile,'utf8'),before);
  assert.equal(readFileSync(join(project,'shared/crates/helper/src/lib.rs'),'utf8'),files['tools/shared/crates/helper/src/lib.rs']);
  const metadata=JSON.parse(execFileSync('cargo',['metadata','--offline','--format-version','1','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8'}));
  assert.deepEqual(metadata.packages.map(p=>p.name).sort(),['leaf-dep','outer-tool','shared-helper']);
});


test('source-local Cargo acquisition preserves exact registry selections and verifies their digest', async () => {
  const files={
    ...standInTool('root'),...standInTool('helper'),
    'tools/root/Cargo.toml':crate('root','[dependencies]\nhelper={path="../helper"}'),
    'tools/root/src/main.rs':'fn main() { println!("{}", helper::value()); }\n',
    'tools/helper/Cargo.toml':crate('helper'),
    'tools/helper/src/lib.rs':'pub fn value()->u32 { 42 }\n',
    'tools/helper/extra.txt':'not selected\n',
  };
  const {repo,commit}=makeRepo(files);
  const registry=makeRegistry(repo,commit,['root','helper']);
  const registryFile=join(registry,'tools-in-this-registry.json');
  const pointers=JSON.parse(readFileSync(registryFile,'utf8'));
  const at=new FetchedCommit(scratch('selected-cargo-source'),repo,commit,0,[repo]);
  const select=(paths:string[],wrong=false)=>{
    pointers.tools.helper.paths=paths;
    pointers.tools.helper.files_blake3=wrong?'0'.repeat(64):at.folder('tools/helper',paths).files_blake3;
    writeFileSync(registryFile,JSON.stringify(pointers));
  };
  const basePaths=['what-this-tool-does-and-how-to-run-it.json','Cargo.toml'];
  const paths=[...basePaths,'src/lib.rs'];
  for(const [selection,wrong,why] of [[basePaths,false,'import-target-missing'],[paths,true,'identity-mismatch']] as const) {
    select([...selection],wrong);
    const project=emptyProject();
    const result=await add({project,tool:'root',from:registry,prepare:false});
    assert.ok(result.refused.some(x=>x.why===why),JSON.stringify(result));
    assert.equal(existsSync(join(project,'root')),false);
    assert.equal(existsSync(join(project,'helper')),false);
    assert.equal(existsSync(join(project,'where-each-tool-comes-from.json')),false);
  }
  select(paths);
  const project=emptyProject();
  const input={project,tool:'root',from:registry,prepare:false};
  const result=await add(input);
  assert.deepEqual(result.refused,[]);
  const recordFile=join(project,'where-each-tool-comes-from.json');
  const before=readFileSync(recordFile,'utf8');
  const record=JSON.parse(before);
  assert.equal(record.tools.helper.from.commit,commit);
  assert.deepEqual([...record.tools.helper.from.paths].sort(),[...paths].sort());
  assert.equal(existsSync(join(project,'helper','extra.txt')),false);
  assert.equal(existsSync(join(project,'helper','do-work','x.mjs')),false);
  const actual=execFileSync('cargo',['run','--offline','--quiet','--manifest-path',join(project,'root','Cargo.toml')],{encoding:'utf8',env:{...process.env,CARGO_TARGET_DIR:join(project,'.target')}});
  assert.equal(actual.trim(),'42');
  const repeat=await add(input);
  assert.deepEqual(repeat.refused,[]);
  assert.deepEqual(repeat.added,[]);
  assert.deepEqual(repeat.already.sort(),['helper','root']);
  assert.equal(readFileSync(recordFile,'utf8'),before);
});
