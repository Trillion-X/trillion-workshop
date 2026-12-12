// Runs the exact prior-reader program and its actual SQL over the merge owner's database fixture.
// Only the Python reader import is redirected: its answers are rows obtained from the source SQL,
// not a duplicate implementation of timeline choice. Fixture history is never a production approval.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, before, after } from 'node:test';
import { startThrowaway } from '../../merge-changes-from-branches/test/database.ts';
import { runOp } from '../../merge-changes-from-branches/do-work/merge.ts';
import { correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';

const OWNER = 'prior_cut_for_who_runs_it';
const ACTOR = 'actor:prior-cut-local-regression';
const EDIT = '1f:' + 'a'.repeat(64);
const EDIT2 = '1f:' + 'b'.repeat(64);
const fixtureRecord = JSON.parse(fs.readFileSync(new URL('./fixtures/edit-prior-cut-recorded-head.json', import.meta.url),'utf8'));
const rule = JSON.parse(fs.readFileSync(new URL('../corrections/edit-prior-cut-uses-the-recorded-head-and-refuses-broken-history.json', import.meta.url),'utf8'));
const corrected = correctedDefinition(fixtureRecord.definition,rule);
const beforeProgram = fixtureRecord.definition.steps[0].config.input.argv[2];
const candidateProgram = corrected.definition.steps[0].config.input.argv[2];
const programs = { before:beforeProgram, candidate:candidateProgram };
let db;
before(async()=>{db=await startThrowaway([OWNER]);});
after(async()=>{await db?.stop();});
const plain = (sql,params=[]) => db.plain(OWNER,sql,params);
const op = ask => runOp({ database: OWNER, by: ACTOR, ...ask }, db.io);

test('the guarded prior-reader correction matches the observed step and applies exactly once',()=>{
 assert.equal(fixtureRecord.recipe,rule.recipe);
 assert.equal(hash(fixtureRecord.definition.steps[0]),rule.steps[0].original_step_sha256);
 assert.equal(hash(corrected.definition.steps[0]),rule.steps[0].corrected_step_sha256);
 assert.equal(corrected.changed,true);
 const replay=correctedDefinition(corrected.definition,rule);
 assert.equal(replay.changed,false);
 assert.deepEqual(replay.definition,corrected.definition);
});
test('a changed prior-reader step is refused instead of overwritten',()=>{
 const altered=structuredClone(fixtureRecord.definition);
 altered.steps[0].config.input.argv[2]+='\n# other worker';
 assert.throws(()=>correctedDefinition(altered,rule),/step_changed/);
});

const sourceSql = program => {
  const extract = spawnSync('python3', ['-c', 'import ast,json,sys\ntree=ast.parse(sys.stdin.read())\nprint(json.dumps([ast.literal_eval(n.args[0]) for n in ast.walk(tree) if isinstance(n,ast.Call) and isinstance(n.func,ast.Attribute) and n.func.attr=="execute"]))'], { input: program, encoding: 'utf8' });
  assert.equal(extract.status,0,extract.stderr);
  return JSON.parse(extract.stdout);
};
async function runProgram(program, input) {
  const replies = {};
  for (const sql of sourceSql(program)) {
    const first = sql.startsWith('select p.facts,');
    const columns = first ? ['facts','timeline','head','edit', ...(sql.includes('as has_history') ? ['has_history'] : [])]
      : sql.startsWith('select id, coalesce') ? ['id','file_name'] : ['id','identity','render_edit','file_name'];
    let at=0;
    const bound = sql.replaceAll('%s',()=>`$${++at}`);
    const rows = await plain(`with q(${columns.join(',')}) as (${bound}) select jsonb_build_array(${columns.join(',')}) as tuple from q`, [first || columns.length===2 ? input.piece_id ?? '' : input.predecessor_run ?? '']);
    replies[sql] = rows.map(r=>r.tuple);
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'ws9-prior-reader-'));
  const calls = path.join(temp,'calls.jsonl');
  fs.writeFileSync(path.join(temp,'replies.json'),JSON.stringify(replies));
  const reader = `import json\nreplies=json.load(open(${JSON.stringify(path.join(temp,'replies.json'))}))\nclass Cursor:\n def execute(self,sql,params):\n  assert sql in replies, 'unprepared source SQL'\n  self.rows=replies[sql]\n  open(${JSON.stringify(calls)},'a').write(json.dumps([sql,params])+'\\n')\n def fetchone(self): return tuple(self.rows[0]) if self.rows else None\nclass Conn:\n def cursor(self): return Cursor()\n def close(self): pass\ndef connect(name): return Conn()\n`;
  fs.writeFileSync(path.join(temp,'sql_here.py'),reader);
  const changed = program.replace('sys.path.insert(0, "/Users/brianakhtar/dev/trillion-workshop/tools/run-sql-in-my-database/do-work")',`sys.path.insert(0, ${JSON.stringify(temp)})`);
  assert.notEqual(changed,program,'replace only the environment reader path');
  const result = spawnSync('python3',['-I','-c',changed],{input:JSON.stringify(input),encoding:'utf8',timeout:10000});
  const output = {status:result.status,stdout:result.stdout.trim(),stderr:result.stderr.trim(),queries:fs.existsSync(calls)?fs.readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse):[]};
  if(result.status===0)output.answer=JSON.parse(result.stdout);
  fs.rmSync(temp,{recursive:true,force:true});
  return output;
}
async function fixture(name,{files={'src/rebuild/timeline/edit.json':EDIT},ref='main',head=true,timeline=true}={}) {
  const piece=`thing:fixture:piece:${name}`;
  const thing=`project_folder:fixture-${name}`;
  const facts={picture_format:'16:9',format_reference:{id:'fixture-format'},script_beats:[{words:'fixture'}],filmed_points:[{point:'fixture'}],...(timeline?{timeline:thing}:{})};
  await plain('insert into things (id,kind,title,facts,made_by) values ($1,\'piece\',$2,$3::jsonb,$4)',[piece,name,JSON.stringify(facts),ACTOR]);
  const first=head?await op({op:'record',thing,kind:'project_folder',ref,parent:null,content:{files}}):null;
  if(first)assert.equal(first.status,'done');
  return {piece,thing,first,input:{database:OWNER,piece_id:piece}};
}
function probe(name,setup,expect) {
 test(name,async()=>{
  const f=await setup();
  const runs={};
  for(const [label,program]of Object.entries(programs))runs[label]=await runProgram(program,f.input);
  expect(runs,f);
 });
}
probe('a missing projection head cannot hide the recorded main head',async()=>{
    const f=await fixture('missing-projection');await plain('update things set head=null where id=$1',[f.thing]);return f;
  },(r,f)=>{
    assert.equal(r.before.answer.prior,null,'baseline routes a recorded piece toward fresh build');
    if(r.candidate)assert.equal(r.candidate.answer.prior.head,f.first.version);
  });
probe('a stale projection does not choose an older edit',async()=>{
    const f=await fixture('stale-projection');f.second=await op({op:'record',thing:f.thing,set:{'files["src/rebuild/timeline/edit.json"]':EDIT2}});assert.equal(f.second.status,'done');await plain('update things set head=$2 where id=$1',[f.thing,f.first.version]);return f;
  },(r,f)=>{
    assert.equal(r.before.answer.prior.head,f.first.version);
    if(r.candidate)assert.equal(r.candidate.answer.prior.head,f.second.version);
  });
probe('an existing head without a readable edit never becomes a fresh build',()=>fixture('head-no-edit',{files:{'plan.json':'fixture-plan'}}),(r)=>{
    assert.equal(r.before.answer.prior,null);
    if(r.candidate){assert.notEqual(r.candidate.status,0);assert.match(r.candidate.stderr,/recorded head.*saved edit/);}
  });
probe('history on a different ref does not silently start a new main root',()=>fixture('no-main',{ref:'try/draft'}),(r)=>{
    assert.equal(r.before.answer.prior,null);
    if(r.candidate){assert.notEqual(r.candidate.status,0);assert.match(r.candidate.stderr,/recorded history.*no main head/);}
  });
probe('a recorded head wins over supplied older prior input',async()=>{
    const f=await fixture('input-prior');f.input.prior_cut={head:'older-given',edl_identity:'older-edit'};return f;
  },(r,f)=>{for(const x of Object.values(r))assert.equal(x.answer.prior.head,f.first.version);});
probe('a planned timeline with no recorded history remains a fresh build',()=>fixture('first',{head:false}),(r)=>{for(const x of Object.values(r)){assert.equal(x.status,0);assert.equal(x.answer.prior,null);}});
probe('a prior input is retained for a piece with no recorded timeline',async()=>{
    const f=await fixture('legacy-prior',{head:false,timeline:false});f.input.prior_cut={edl_identity:EDIT,head:'legacy'};return f;
  },(r,f)=>{for(const x of Object.values(r))assert.deepEqual(x.answer.prior,f.input.prior_cut);});
