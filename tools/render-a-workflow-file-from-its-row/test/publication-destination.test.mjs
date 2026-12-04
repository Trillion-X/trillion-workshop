import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fileFromRow} from '../read-data/render.mjs';
const script=fileURLToPath(new URL('../read-data/run.mjs',import.meta.url));
const stub=JSON.parse(readFileSync(new URL('./fixtures/stub-row.json',import.meta.url),'utf8'));
stub.wakes=[];
stub.definition.steps[0].config.input.database='example-owner';
const publication={recipes:'the-publisher/recipes',kits:'the-publisher/kits'};
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'workflow-publication-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
  git('init','-q');mkdirSync(join(root,publication.recipes),{recursive:true});mkdirSync(join(root,publication.kits),{recursive:true});
  writeFileSync(join(root,'README'),'publisher');git('add','.');git('-c','user.name=Example','-c','user.email=example@example.invalid','commit','-qm','publisher');git('update-ref','refs/remotes/origin/main','HEAD');
  const run=input=>spawnSync(process.execPath,[script],{input:JSON.stringify({root,publication,rows:[stub],mode:'write',...input}),encoding:'utf8'});
  return {root,git,run};
}
test('the real writer uses the chosen publication folders and never recreates an engine catalog',t=>{
  const {root,run}=fixture(t);const r=run({});assert.equal(r.status,0,r.stderr);const answer=JSON.parse(r.stdout);
  assert.deepEqual(answer.problems,[]);assert.deepEqual(answer.written,{recipe:true,kit:true});
  assert.ok(existsSync(join(root,publication.recipes,answer.slug+'.json')));assert.ok(existsSync(join(root,publication.kits,answer.slug+'.json')));
  assert.equal(existsSync(join(root,'tools/workflows')),false);
});
test('publication destinations are required and cannot escape the chosen checkout',t=>{
  const {run}=fixture(t);
  for(const destination of [undefined,{recipes:'../elsewhere',kits:'kits'},{recipes:'/elsewhere',kits:'kits'}]) {
    const r=run({publication:destination});assert.notEqual(r.status,0);assert.match(r.stderr,/publication.recipes must name an explicit relative folder/);
  }
});
test('the chosen publication baseline still refuses to erase an original step',t=>{
  const {root,git,run}=fixture(t);const original=fileFromRow(stub);original.records[0].payload.definition.steps.push({id:'kept-before',kind:'return',config:{value:true}});
  const name=stub.recipe.slice('workflow:'.length).replace(/:/g,'_')+'.json';const file=join(root,publication.recipes,name);
  writeFileSync(file,JSON.stringify(original));git('add','.');git('-c','user.name=Example','-c','user.email=example@example.invalid','commit','-qm','preserved baseline');git('update-ref','refs/remotes/origin/main','HEAD');
  const before=readFileSync(file,'utf8');const r=run({});assert.equal(r.status,0,r.stderr);const answer=JSON.parse(r.stdout);
  assert.ok(answer.problems.some(x=>x.includes('lost against origin file: step kept-before')));assert.deepEqual(answer.written,{recipe:false,kit:false});assert.equal(readFileSync(file,'utf8'),before);
});
test('an unreadable baseline is an error rather than permission to overwrite without loss checks',t=>{
  const {run}=fixture(t);const r=run({origin_ref:'a-ref-that-does-not-exist'});assert.notEqual(r.status,0);assert.equal(r.stdout,'');
});
test('dry planning writes no publication files',t=>{
  const {root,run}=fixture(t);const r=run({mode:'dry'});assert.equal(r.status,0,r.stderr);const answer=JSON.parse(r.stdout);assert.deepEqual(answer.written,{recipe:false,kit:false});assert.equal(existsSync(join(root,publication.recipes,answer.slug+'.json')),false);
});
