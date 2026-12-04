// An ordinary registry is itself a project. Its copied code must remain usable when another project copies it again.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {add} from '../do-work/add.ts';
import {projectModule} from '../read-data/project-files.ts';
import {emptyProject,makeRepo,pinOf,withOrigin} from './fixtures.ts';
import {plan,apply} from '../../offer-changes-between-a-copied-tool-and-its-source/do-work/sync.ts';
import {remoteOf,publish,refsOf} from '../../offer-changes-between-a-copied-tool-and-its-source/test/fixtures.ts';

test('an ordinary registry copy runs under the customer import root and synchronizes changes in both directions',async()=>{
  const source=makeRepo({
    'tools/greet/what-this-tool-does-and-how-to-run-it.json':'{"records":[]}\n',
    'tools/greet/do-work/run.mjs':"import {word} from '../../helper/do-work/run.mjs';\n// one\n// two\n// three\n// four\n// five\nexport const greeting='hello '+word;\n",
    'tools/helper/what-this-tool-does-and-how-to-run-it.json':'{"records":[]}\n',
    'tools/helper/do-work/run.mjs':"export const word='customer';\n",
  });
  const registry=emptyProject();
  withOrigin(registry);
  const first=await add({project:registry,tool:'greet',from:{repo:source.repo,path:'tools/greet',commit:source.commit},record_at:'copied',into:'implementations',prepare:false,clones:[source.repo]});
  assert.deepEqual(first.refused,[]);
  const git=(...args:string[])=>execFileSync('git',['-C',registry,...args],{encoding:'utf8'}).trim();
  git('branch','-M','main');
  git('add','-A');git('-c','user.name=Example','-c','user.email=maker@example.com','commit','-qm','ordinary registry copies');
  const commit=git('rev-parse','HEAD');
  const repo=pathToFileURL(registry).href;
  const pointers={tools:Object.fromEntries(['greet','helper'].map(name=>[name,{repo,path:'implementations/'+name,commit,files_blake3:pinOf(registry,commit,'implementations/'+name),what_it_does:name}]))};
  const keepPointers=()=>{writeFileSync(join(registry,'tools-in-this-registry.json'),JSON.stringify(pointers));git('add','tools-in-this-registry.json');git('-c','user.name=Example','-c','user.email=maker@example.com','commit','-qm','publish pointers');};
  keepPointers();
  const missing=structuredClone(pointers);delete missing.tools.helper;
  writeFileSync(join(registry,'tools-in-this-registry.json'),JSON.stringify(missing));
  const refusedProject=emptyProject();
  const missingCopy=await add({project:refusedProject,tool:'greet',from:registry,record_at:'customer-tools',into:'vendor',prepare:false,clones:[registry]});
  assert.equal(missingCopy.refused[0]?.why,'not-in-registry');
  assert.equal(existsSync(join(refusedProject,'vendor/greet')),false,'a missing recorded dependency writes no partial tool');
  writeFileSync(join(registry,'tools-in-this-registry.json'),JSON.stringify(pointers));
  const customer=emptyProject();
  const copied=await add({project:customer,tool:'greet',from:registry,record_at:'customer-tools',into:'vendor',prepare:false,clones:[registry]});
  assert.deepEqual(copied.refused,[]);
  assert.deepEqual(copied.added.map(x=>x.tool).sort(),['greet','helper']);
  const sourceFile=join(customer,'vendor/greet/do-work/run.mjs');
  assert.match(readFileSync(sourceFile,'utf8'),/customer-tools\/helper\/do-work\/run\.mjs/);
  const record=join(customer,'customer-tools/where-each-tool-comes-from.json');
  const hook=pathToFileURL(resolve(import.meta.dirname,'../read-data/resolve-hook.mjs')).href;
  const script=`import {register} from 'node:module';register(${JSON.stringify(hook)},{data:${JSON.stringify({record,top:customer})}});const m=await import(${JSON.stringify(pathToFileURL(sourceFile).href)});console.log(m.greeting);`;
  const run=()=>{const result=spawnSync(process.execPath,['--input-type=module','-e',script],{cwd:customer,encoding:'utf8'});assert.equal(result.status,0,result.stderr);return result.stdout.trim();};
  assert.equal(run(),'hello customer');
  const customerGit=(...args:string[])=>execFileSync('git',['-C',customer,...args],{encoding:'utf8'}).trim();
  customerGit('add','-A');customerGit('-c','user.name=Example','-c','user.email=maker@example.com','commit','-qm','customer copies');
  const at=remoteOf(customer);
  const syncInput={...at,clones:[registry,customer]};
  const changeSource=(word:string)=>{
    const file=join(registry,'implementations/greet/do-work/run.mjs');
    writeFileSync(file,readFileSync(file,'utf8').replace(/greeting='[^']*'/,`greeting='${word} '`));
    git('add',file);git('-c','user.name=Example','-c','user.email=maker@example.com','commit','-qm','registry edit');
    const next=git('rev-parse','HEAD');pointers.tools.greet.commit=next;pointers.tools.greet.files_blake3=pinOf(registry,next,'implementations/greet');keepPointers();
  };
  changeSource('howdy');
  const upstream=await plan({...syncInput,only:['greet']});assert.equal(upstream.tools.greet.state,'upstream-only');
  const applied=await apply({...syncInput,plan:upstream});assert.deepEqual(applied.refused,[]);assert.equal(applied.waiting.length,1);
  customerGit('fetch','-q','origin',applied.waiting[0].branch);customerGit('merge','--ff-only','-q','FETCH_HEAD');
  assert.equal(run(),'howdy customer');
  writeFileSync(sourceFile,readFileSync(sourceFile,'utf8').replace('howdy ','welcome '));publish(customer,'customer edit');
  const local=await plan({...syncInput,only:['greet']});assert.equal(local.tools.greet.state,'project-only');
  const offered=await apply({...syncInput,plan:local,share:[{tool:'greet',source_repo:repo,source_branch:'main',paths:['do-work/run.mjs']}]});
  assert.equal(offered.proposals?.[0].state,'proposed');
  const proposal=offered.proposals![0];assert.ok('commit' in proposal);
  const proposed=git('show',`${proposal.commit}:implementations/greet/do-work/run.mjs`);
  assert.match(proposed,/welcome /);assert.match(proposed,/copied\/helper/);assert.doesNotMatch(proposed,/customer-tools/);
  changeSource('different');
  const before=refsOf(at.repo),sourceBefore=refsOf(registry);
  const conflict=await plan({...syncInput,only:['greet']});assert.equal(conflict.tools.greet.state,'both-conflict');
  const refused=await apply({...syncInput,plan:conflict});assert.ok(refused.conflicts.length>0);assert.deepEqual(refused.waiting,[]);
  assert.deepEqual(refsOf(at.repo),before);assert.deepEqual(refsOf(registry),sourceBefore);
});

test('a copied source self-import becomes local while unrelated module names remain unchanged',()=>{
  const bytes=Buffer.from("import value from 'copied/greet/read-data/value.mjs';\nimport {readFileSync} from 'node:fs';\nimport thing from 'other-package/value';\n");
  const placed=projectModule('do-work/run.mjs',bytes,{source:'implementations/greet',at:'vendor/greet',root:'customer-tools/'},[],{'copied/greet':'implementations/greet'});
  assert.deepEqual(placed.reached,[]);assert.deepEqual(placed.unplaced,[]);
  assert.equal(placed.bytes.toString(),"import value from '../read-data/value.mjs';\nimport {readFileSync} from 'node:fs';\nimport thing from 'other-package/value';\n");
});
