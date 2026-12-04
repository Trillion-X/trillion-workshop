import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {add} from '../do-work/add.ts';
import {emptyProject,originAddress} from './fixtures.ts';
import {makeUpstream,commitUpstream,remoteOf,publish,refsOf,git} from '../../offer-changes-between-a-copied-tool-and-its-source/test/fixtures.ts';
import {plan,apply,propose,realIo} from '../../offer-changes-between-a-copied-tool-and-its-source/do-work/sync.ts';

test('a direct selected copy discovers only real selected imports and synchronizes within the same boundary',async()=>{
 const source=makeUpstream({'tools/client/read.mjs':"import {word} from '../core/value.mjs';\nexport const value=word;\n",'tools/core/value.mjs':"export const word='one';\n",'tools/client/unrelated.mjs':"import '../unrelated/run.mjs';\n",'tools/unrelated/run.mjs':'export const unrelated=true;\n'});
 const project=emptyProject(),from={repo:source.work,path:'tools/client',commit:source.commit,paths:['read.mjs']};
 const added=await add({project,tool:'client',from,record_at:'copies',into:'vendor',prepare:false});assert.deepEqual(added.refused,[]);assert.deepEqual(added.added.map(x=>x.tool).sort(),['client','core']);
 assert.equal(existsSync(join(project,'vendor/client/unrelated.mjs')),false);assert.equal(existsSync(join(project,'vendor/unrelated')),false);
 const record=()=>JSON.parse(readFileSync(join(project,'copies/where-each-tool-comes-from.json'),'utf8'));
 assert.deepEqual(record().tools.client.from.paths,['read.mjs']);
 assert.deepEqual(record().tools.client.needs_tools,['core']);
 const hook=pathToFileURL(resolve(import.meta.dirname,'../read-data/resolve-hook.mjs')).href;
 const run=()=>execFileSync(process.execPath,['--input-type=module','-e',`import {register} from 'node:module';register(${JSON.stringify(hook)},{data:${JSON.stringify({record:join(project,'copies/where-each-tool-comes-from.json'),top:project})}});const m=await import(${JSON.stringify(pathToFileURL(join(project,'vendor/client/read.mjs')).href)});console.log(m.value);`],{cwd:project,encoding:'utf8'}).trim();
 assert.equal(run(),'one');
 git(project,'add','-A');git(project,'-c','user.name=Example','-c','user.email=example@example.invalid','commit','-qm','selected copy');const at=remoteOf(project);
 const io={...realIo([source.work]),remoteHead:(repo:string)=>{assert.equal(repo,originAddress(source.work));return source.commit;}};
 commitUpstream(source,{'tools/client/read.mjs':"import {word} from '../core/value.mjs';\nexport const value=word.toUpperCase();\n",'tools/client/unrelated.mjs':"import '../unrelated/run.mjs';\n// unrelated edit\n"});
 const before=refsOf(at.repo);const p=await plan({...at,only:['client']},io);assert.deepEqual(refsOf(at.repo),before);assert.equal(p.tools.client.state,'upstream-only');assert.deepEqual(Object.keys(p.tools.client.files),['read.mjs']);
 const a=await apply({...at,plan:p},io);assert.deepEqual(a.refused,[]);assert.deepEqual(a.conflicts,[]);assert.equal(a.waiting.length,1);git(project,'fetch','-q','origin',a.waiting[0].branch);git(project,'merge','--ff-only','-q','FETCH_HEAD');publish(project);
 assert.equal(run(),'ONE');assert.equal(existsSync(join(project,'vendor/client/unrelated.mjs')),false);assert.deepEqual(record().tools.client.from.paths,['read.mjs']);
 writeFileSync(join(project,'vendor/client/unrelated.mjs'),'must stay local\n');publish(project);
 const refused=await propose({...at,tool:'client',project_commit:git(project,'rev-parse','HEAD'),source_repo:originAddress(source.work),source_branch:'main',paths:['unrelated.mjs']},io);
 assert.deepEqual(refused,{state:'refused',said:'Every proposed path must belong to the current source selection.'});
});

test('invalid direct selections refuse before writing any copy',async()=>{
 const source=makeUpstream({'tools/client/read.mjs':'export default 1;\n'});
 for(const paths of [[],['../outside'],['/absolute'],['read.mjs','read.mjs'],['read.mjs\0']]){
  const project=emptyProject();const r=await add({project,tool:'client',from:{repo:source.work,path:'tools/client',commit:source.commit,paths},into:'vendor',prepare:false});assert.equal(r.refused[0]?.why,'bad-from');assert.equal(existsSync(join(project,'vendor/client')),false);
 }
});

test('a selected file missing from the source is refused without a partial copy',async()=>{
 const source=makeUpstream({'tools/client/read.mjs':'export default 1;\n'}),project=emptyProject();
 const r=await add({project,tool:'client',from:{repo:source.work,path:'tools/client',commit:source.commit,paths:['missing.mjs']},into:'vendor',prepare:false});assert.ok(r.refused.length);assert.equal(existsSync(join(project,'vendor/client')),false);
});
