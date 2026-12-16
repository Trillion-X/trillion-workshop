import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {correctedDefinition,hash} from '../do-work/correct-checks-read-bindings.mjs';
import {runWorkflow} from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';

const read=p=>JSON.parse(fs.readFileSync(new URL(p,import.meta.url),'utf8'));
const variants=['make-one-piece-checks','make-one-piece-checks-fix-once'].map(name=>{
  const fixture=read(`./fixtures/${name}-observed-20261216.json`),rule=read(`../corrections/${name}-preserves-measured-evidence-spans.json`);
  const fix=name.endsWith('-fix-once'),before=fixture.definition,after=correctedDefinition(before,rule).definition;
  const writer=fix?'checks#reverdicts':'checks#verdicts',measure=fix?'checks#remeasure':'checks#measure',gather=fix?'checks#regather':'checks#gather',answer=fix?'checks#recheck':'checks#answer';
  return {name,fix,fixture,rule,before,after,writer,measure,gather,answer,original:before.steps.find(s=>s.id===writer),corrected:after.steps.find(s=>s.id===writer)};
});
const cut='1f:'+'a'.repeat(64),version='1f:'+'b'.repeat(64),other='1f:'+'c'.repeat(64),check='fixture-measured-check',tool='tool:measure-a-cut-against-its-limits';
const clone=x=>structuredClone(x);
function inputs(){return {
  result:{cut,check,status:'failed',by:tool,evidence:'The actual fixture measurement found the stated failure. Prose at 900 to 999 seconds is not a source interval.'},
  measured:{cut,passed:false,checks:[{id:check,measure:'span_picture',value:1,relation:'at_most',limit:0,passed:false,where:[{what:'A measured fixture interval',start_s:0,end_s:21.4}],detail:{spans:[{start_s:0,end_s:21.4,outside:['fixture limit']}]}}]},
  gathered:{cut,measure:true,made_by_this_run:true,request:{cut}},
  target:cut,required:check,
};}
function preview(input=inputs()){
  const path='/fixture/kept-version-preview.mp4';input.measured.cut=path;input.gathered.request.cut=path;
  input.gathered.cut_source={kind:'version-preview',identity:cut,path,resolved_path:path,version,verified:true,complete_file_read:true,bytes:669415,sha256:'d'.repeat(64),piece:'project_folder:fixture'};
  input.target=version;return input;
}
async function bound(v,x,{omitMeasure=false,omitGather=false}={}){
  const made=[{kind:'Video',piece:'thing:fixture:piece:1',version:x.target,ref:'main'}];
  const seeds=[{id:v.answer,kind:'return',config:{value:{results:[x.result],ready:[],reviews:[]}}},{id:'edit#answer',kind:'return',config:{value:{made,cuts:[{file:cut,version:x.target}]}}},
    ...(!omitMeasure?[{id:v.measure,kind:'return',config:{value:x.measured}}]:[]),...(!omitGather?[{id:v.gather,kind:'return',config:{value:x.gathered}}]:[])];
  const steps=[...seeds,clone(v.corrected)],definition={id:'workflow:disposable-measured-spans',name:'Disposable actual writer binding',kind:'workflow',is_active:true,version:1,steps,edges:steps.slice(0,-1).map((s,i)=>({from:s.id,to:steps[i+1].id,kind:'always'}))};
  const result=await runWorkflow({definitions:[definition],workflow_id:definition.id,input:{database:'fixture-only-no-sql-host',store:{credential_name:'fixture-only-no-sql-host-connection'},cut:x.target,piece:'fixture'},partition:'disposable-measured-spans'});
  assert.equal(result.status,'paused',JSON.stringify(result));assert.equal(result.waiting.length,1);assert.equal(result.waiting[0].step_id,v.writer);
  return result.waiting[0].input;
}

for(const v of variants){
  test(`${v.name}: exact correction, guarded dependencies, all other fields and replay`,()=>{
    assert.equal(correctedDefinition(v.before,v.rule).changed,true);assert.equal(correctedDefinition(v.after,v.rule).changed,false);
    const restored=clone(v.after);restored.steps.find(s=>s.id===v.writer).config.input=clone(v.original.config.input);assert.deepEqual(restored,v.before);
    assert.deepEqual(v.corrected.config.input.params.slice(0,v.original.config.input.params.length),v.original.config.input.params);
    const sql=v.corrected.config.input.sql,from=sql.indexOf('span_inputs AS ('),to=sql.indexOf('ins AS (INSERT',from);
    assert.ok(from>0&&to>from);
    const evidenceAddition=" || coalesce((SELECT measured_spans.evidence FROM measured_spans WHERE measured_spans.fid=pick.fid AND measured_spans.check_id=pick.check_id),'{}'::jsonb)";
    assert.equal((sql.slice(0,from)+sql.slice(to)).replace(evidenceAddition,''),v.original.config.input.sql,'every original required-check, reviewer, maker, verdict and output expression is retained');
    for(const id of [v.writer,v.measure]){
      const changed=clone(v.before);changed.steps.find(s=>s.id===id).concurrent_fixture=true;const held=clone(changed);
      assert.throws(()=>correctedDefinition(changed,v.rule),/step_changed/);assert.deepEqual(changed,held);
    }
    const concurrent=clone(v.before);concurrent.steps.find(s=>![v.writer,v.measure].includes(s.id)).unrelated_fixture=true;
    assert.ok(correctedDefinition(concurrent,v.rule).definition.steps.some(s=>s.unrelated_fixture===true));
  });
  test(`${v.name}: real engine binds direct tool and gather outputs in fixed trailing positions`,async()=>{
    const x=inputs(),ask=await bound(v,x),n=v.original.config.input.params.length;
    assert.equal(ask.params.length,n+2);assert.deepEqual(JSON.parse(ask.params[n]),x.measured);assert.deepEqual(JSON.parse(ask.params[n+1]),x.gathered);
    for(const missing of [{omitMeasure:true},{omitGather:true},{omitMeasure:true,omitGather:true}]){
      const empty=await bound(v,x,missing);assert.equal(empty.params.length,n+2);
      if(missing.omitMeasure)assert.equal(empty.params[n],null);
      if(missing.omitGather)assert.equal(empty.params[n+1],null);
    }
  });
}

let db;
test.before(async()=>{
  db=new PGlite();
  await db.exec(`CREATE TABLE public.things(id text,kind text,facts jsonb);
    CREATE TABLE public.piece_gate_decisions(piece text,kind text,at timestamptz);
    CREATE TABLE public.piece_required_checks(kind text,check_id text,threshold jsonb,required boolean,since timestamptz);
    CREATE TABLE public.piece_kinds(kind text,description text,is_a text);
    CREATE TABLE public.piece_check_verdicts(file_identity text,check_id text,passed boolean,reviewer text,maker text,reason text,evidence jsonb,run text,piece text);`);
});
test.after(async()=>{await db?.close();});
async function execute(v,x,{expectSpans,omitMeasure=false,omitGather=false,inspect}={}){
  const ask=await bound(v,x,{omitMeasure,omitGather}),n=v.original.config.input.params.length;
  await db.exec('TRUNCATE public.things,public.piece_gate_decisions,public.piece_required_checks,public.piece_check_verdicts');
  await db.query("INSERT INTO public.piece_required_checks(kind,check_id,threshold,required) VALUES('Video',$1,$2::jsonb,true)",[x.required,JSON.stringify(x.required===check?{}:{bar:{superseded_by:check}})]);
  const get=async()=>(await db.query('SELECT * FROM public.piece_check_verdicts ORDER BY file_identity,check_id')).rows;
  const originalResult=await db.query(v.original.config.input.sql,ask.params.slice(0,n)),beforeRows=await get();
  await db.exec('TRUNCATE public.piece_check_verdicts');
  const result=await db.query(ask.sql,ask.params),afterRows=await get();
  assert.deepEqual(result.rows,originalResult.rows,'verdict count/status/reviewer/no_result behavior is unchanged');
  const stripped=clone(afterRows);for(const row of stripped){delete row.evidence.spans;delete row.evidence.spans_source;}
  assert.deepEqual(stripped,beforeRows,'only the new evidence projection may differ');
  assert.equal(afterRows.length,1);
  if(expectSpans===undefined)assert.equal(Object.hasOwn(afterRows[0].evidence,'spans'),false);
  else{
    assert.deepEqual(afterRows[0].evidence.spans,expectSpans);
    assert.deepEqual(afterRows[0].evidence.spans_source,{step:v.measure,tool,cut,measured_cut:x.measured.cut,check,passed:false,locations:'where'});
  }
  assert.equal(afterRows[0].evidence.result.evidence,x.result.evidence,'human-readable source evidence is retained');
  if(inspect)inspect(afterRows[0]);
}

for(const v of variants){
  test(`${v.name}: direct measured identity keeps only the explicit failed interval`,async()=>{
    await execute(v,inputs(),{expectSpans:[{start_s:0,end_s:21.4,passed:false}]});
  });
  test(`${v.name}: current verified producer copy and exact version-preview link are preserved`,async()=>{
    const x=preview();
    await execute(v,x,{expectSpans:[{start_s:0,end_s:21.4,passed:false}],inspect:row=>assert.equal(row.file_identity,v.fix?cut:version)});
    const producer=preview();producer.target=cut;producer.gathered.cut_source.kind='current-producer-local-copy';delete producer.gathered.cut_source.version;
    await execute(v,producer,{expectSpans:[{start_s:0,end_s:21.4,passed:false}]});
  });
  test(`${v.name}: existing superseded-by mapping retains the actual measuring check identity`,async()=>{
    const x=inputs();x.required='fixture-superseded-check';await execute(v,x,{expectSpans:[{start_s:0,end_s:21.4,passed:false}]});
  });
  test(`${v.name}: missing or malformed raw outputs preserve all existing verdict behavior without spans`,async()=>{
    for(const options of [{omitMeasure:true},{omitGather:true},{omitMeasure:true,omitGather:true}])await execute(v,inputs(),options);
    for(const malformed of [null,[],{},'prose only']){
      const x=inputs();x.measured=malformed;await execute(v,x);
      const y=inputs();y.gathered=malformed;await execute(v,y);
    }
  });
  test(`${v.name}: no model-provided intervals, successful intervals, unknown checks or duplicated tool checks are admitted`,async()=>{
    const changes=[
      x=>{x.measured.checks[0].passed=true;},x=>{x.measured.checks[0].passed=null;},x=>{x.measured.checks[0].passed='false';},
      x=>{x.measured.checks[0].not_run='not measured';},x=>{x.measured.checks[0].empty_set='nothing to measure';},
      x=>{x.result.status='passed';},x=>{x.result.status='not-run';},x=>{x.result.by='ai:fixture-reviewer';},
      x=>{x.measured.checks[0].id='another-check';},x=>{x.measured.checks.push(clone(x.measured.checks[0]));},
      x=>{delete x.measured.checks[0].where;x.result.spans=[{start_s:900,end_s:999,passed:true}];},
      x=>{delete x.measured.checks[0].where;x.result.evidence='failure from 10 to 15 seconds';},
    ];
    for(const change of changes){const x=inputs();change(x);await execute(v,x);}
  });
  test(`${v.name}: exact cut/request/proof mismatches cannot attach spans to a different timeline`,async()=>{
    const changes=[
      x=>{x.measured.cut='/fixture/other-preview.mp4';},x=>{x.gathered.request.cut='/fixture/other-preview.mp4';},
      x=>{x.gathered.cut=other;},x=>{x.result.cut=other;},x=>{x.gathered.measure=false;},x=>{x.gathered.measure='true';},
      x=>{x.gathered.made_by_this_run=false;},x=>{x.gathered.cut_source.verified=false;},x=>{x.gathered.cut_source.verified='true';},
      x=>{x.gathered.cut_source.complete_file_read=false;},x=>{x.gathered.cut_source.identity=other;},
      x=>{x.gathered.cut_source.path='/fixture/other-preview.mp4';},x=>{x.gathered.cut_source.sha256='not-a-hash';},
      x=>{x.gathered.cut_source.bytes=0;},x=>{x.gathered.cut_source.bytes='669415';},x=>{x.gathered.cut_source.kind='unverified-guess';},
    ];
    for(const change of changes){const x=preview();change(x);await execute(v,x);}
    if(!v.fix){
      const wrongVersion=preview();wrongVersion.gathered.cut_source.version=other;await execute(v,wrongVersion);
      const unlinked=preview();unlinked.gathered.cut_source.kind='current-producer-local-copy';await execute(v,unlinked);
    }
  });
  test(`${v.name}: intervals require supplied finite ordered nonnegative endpoints without synthesizing point widths`,async()=>{
    const invalid=[{start_s:1,end_s:null},{start_s:1},{end_s:2},{start_s:'1',end_s:2},{start_s:1,end_s:'2'},
      {start_s:-1,end_s:2},{start_s:2,end_s:1},{start_s:2,end_s:2},{start_s:0,end_s:'Infinity'},null,'prose'];
    for(const location of invalid){const x=inputs();x.measured.checks[0].where=[location];await execute(v,x);}
    const mixed=inputs();mixed.measured.checks[0].where=[...invalid,{start_s:0,end_s:0.125},{start_s:3.125,end_s:3.75}];
    await execute(v,mixed,{expectSpans:[{start_s:0,end_s:0.125,passed:false},{start_s:3.125,end_s:3.75,passed:false}]});
    for(const where of [null,{},'a failure from 0 to 20 seconds',[]]){const x=inputs();x.measured.checks[0].where=where;await execute(v,x);}
  });
}
