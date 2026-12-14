// Uses the actual existing correction reader and original anonymized prior-cut fixture.
// No database, production content, network, media render or live workflow write.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {changeAtPath,correction} from '../do-work/correct-checks-read-bindings.mjs';
const first=correction('edit-builds-fresh-when-the-head-predates-the-script');
const second=correction('edit-builds-fresh-reads-its-run-folder');
const fix=correction('edit-continues-the-existing-head-regardless-of-script-age');
const original=JSON.parse(readFileSync(new URL('./fixtures/edit-prior-cut-program-2026-12-13.json',import.meta.url),'utf8')).program;
const prior={id:'edit#prior-cut',config:{input:{argv:['-I','-c',original],do:first.steps[0].changes.at(-1).text_before}}};
for(const c of [...first.steps[0].changes,...second.steps[0].changes])changeAtPath(prior,c);
const before=prior.config.input.argv[2];
for(const c of fix.steps[0].changes)changeAtPath(prior,c);
const after=prior.config.input.argv[2];
const HEAD='1f:'+'a'.repeat(64), EDL='1f:'+'b'.repeat(64), TIMELINE='project_folder:example';
const PIECE='thing:owner:piece:example';
function run(program,{head=HEAD,edl=EDL,timeline=TIMELINE,scriptAt='2026-12-13T10:26:15Z',headAt='2026-12-11T22:37:05+00:00',beats=true,oldCut=false,known=true,priorCut=null}={}) {
  const root=mkdtempSync(join(tmpdir(),'continue-head-'));
  try {
    const dir=join(root,'tools/run-sql-in-my-database/do-work');
    mkdirSync(dir,{recursive:true});
    const facts={timeline,picture_format:'9x16',format_reference:'format:short',script_beats:[{id:'b1'}],filmed_points:[{id:'p1'}]};
    const held={facts,timeline,head,edl,headAt,oldCut,known};
    const module=[
      'import json',
      'from datetime import datetime',
      'f=json.loads('+JSON.stringify(JSON.stringify(held))+')',
      'class Cur:',
      '    def execute(self,sql,params): self.sql=sql',
      '    def fetchone(self):',
      "        if 'select p.facts' in self.sql:",
      "            if not f['known']: return None",
      "            row=(f['facts'],f['timeline'],f['head'],f['edl'])",
      "            return row+(datetime.fromisoformat(f['headAt']),) if 'v.made_at' in self.sql else row",
      "        if f['oldCut']: return ('thing:owner:cut:old','1f:old')",
      '        return None',
      'class Conn:',
      '    def cursor(self): return Cur()',
      '    def close(self): pass',
      'def connect(name): return Conn()',''
    ].join('\n');
    writeFileSync(join(dir,'sql_here.py'),module);
    const folder=join(root,'runs','1797000000-1-workflow_a-content-run');
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,'workshop_tree.json'),JSON.stringify({path:root}));
    if(scriptAt!==null)writeFileSync(join(folder,'answered_at.json'),JSON.stringify({script:scriptAt}));
    const input={database:'owner_for_who_runs_it',piece_id:PIECE,...(beats?{embedded:{beats:[{id:'new-hook',words:'A new hook.'}]}}:{}),...(priorCut?{prior_cut:priorCut}:{})};
    const r=spawnSync('python3',['-I','-c',program],{input:JSON.stringify(input),encoding:'utf8',env:{...process.env,WF_HOME:root,WF_RUN:'1797000000-1',WF_WORKSHOP_PLACE:''}});
    return {status:r.status,stderr:r.stderr,answer:r.status===0?JSON.parse(r.stdout.trim().split('\n').pop()):null};
  } finally {rmSync(root,{recursive:true,force:true});}
}
test('reproduces the original newer-script replacement before the correction',()=>{
  const r=run(before);assert.equal(r.status,0,r.stderr);assert.equal(r.answer.prior,null);assert.equal(r.answer.fresh_over.head,HEAD);
});
test('newer script continues exact head and EDL without fresh_over, keeps new beats for explicit operations',()=>{
  const r=run(after);assert.equal(r.status,0,r.stderr);assert.equal(r.answer.prior.head,HEAD);assert.equal(r.answer.prior.edl_identity,EDL);assert.equal(r.answer.prior.timeline,TIMELINE);assert.equal(r.answer.fresh_over,undefined);assert.equal(r.answer.piece.beats[0].id,'new-hook');
});
test('older script and no wrapping beats retain the same head',()=>{
  for(const args of [{scriptAt:'2026-12-10T12:00:00Z'},{beats:false},{scriptAt:null}]){
    const r=run(after,args);assert.equal(r.status,0,r.stderr);assert.equal(r.answer.prior.head,HEAD);assert.equal(r.answer.fresh_over,undefined);
  }
});
test('missing EDL on an existing head refuses instead of fresh or older fallback',()=>{
  for(const args of [{edl:null},{edl:null,priorCut:{head:'older',edl_identity:'older'}}]){
    const r=run(after,args);assert.notEqual(r.status,0);assert.match(r.stderr,/no saved edit identity/);
  }
});
test('a true first cut may build fresh, but an old unlinked cut still refuses',()=>{
  const initial=run(after,{timeline:null,head:null,edl:null});assert.equal(initial.status,0,initial.stderr);assert.equal(initial.answer.prior,null);assert.equal(initial.answer.fresh_over,undefined);
  const old=run(after,{timeline:null,head:null,edl:null,oldCut:true});assert.notEqual(old.status,0);assert.match(old.stderr,/already has the cut/);
});
test('unknown piece remains refused',()=>{const r=run(after,{known:false});assert.notEqual(r.status,0);assert.match(r.stderr,/no row of public.things/);});
test('keep drops only automatic replacement binding',()=>{
  const c=fix.steps[1].changes[0];
  const kept={config:{input:{stdin:{transform:[{args:{values:[{fresh_over:structuredClone(c.value_before),other:'unchanged'}]}}]}}}};
  changeAtPath(kept,c);
  assert.deepEqual(kept.config.input.stdin.transform[0].args.values[0],{other:'unchanged'});
});
