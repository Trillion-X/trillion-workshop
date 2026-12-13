import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {initSync, run} from '../../build-engine-modules-for-web-hosts/built-stored-bytes/workflow-engine/workflow_engine.js';
import {applyCorrection, correctedDefinition, correctedInputSchema, correction, hash} from '../do-work/correct-checks-read-bindings.mjs';

// The exact inspected row is a regression fixture, not another workflow store.
const baseline=JSON.parse(readFileSync(new URL('./fixtures/own-voice-second-retry-20261213.json',import.meta.url),'utf8'));
const rule=correction('own-voice-second-retry-reads-its-own-heard-file');
const request=JSON.parse(readFileSync(new URL('../checks/requests/own-voice-second-retry-20261213.request.json',import.meta.url),'utf8'));
const inside='workflow:say-a-script-in-his-own-voice:say-one';
const step=(definition,id)=>definition.uses.find(row=>row.id===inside).steps.find(row=>row.id===id);
const fixed=()=>correctedDefinition(baseline.definition,rule).definition;
const moduleBytes=readFileSync(new URL('../../build-engine-modules-for-web-hosts/built-stored-bytes/workflow-engine/workflow_engine_bg.wasm',import.meta.url));
initSync({module:moduleBytes});
const checker=fileURLToPath(new URL('../../compare-voice-and-music-models/do-work/read_back_check.py',import.meta.url));
const originalChecker='/Users/brianakhtar/dev/trillion-workshop/tools/compare-voice-and-music-models/do-work/read_back_check.py';
const script='Keep every word in this sentence';
const heard=text=>text.split(' ').map(text=>({text}));
const evidence=[];
const encode=value=>new TextEncoder().encode(JSON.stringify(value));
const sha256=value=>createHash('sha256').update(value).digest('hex');

// Only the synthesis and transcription answers are supplied by this disposable fixture.
// The shipped workflow engine resolves the ORIGINAL two consumer steps, including nested
// loop/step/concat/coalesce bindings. Its ask callback runs the real shell writer and the
// original Python readback/pace program, relocating only its computer-specific checker path.
// Neither a voice model nor a transcriber nor any external workflow tool is reachable here.
async function attempt(label,definition,lines=[{}]) {
  const folder=mkdtempSync(join(tmpdir(),'own-voice-retry-'));
  const calls=[];
  try {
    const inputs=lines.map((line,i)=>{
      const out=join(folder,`line ${i+1} with spaces`,'second retry.wav');
      const words=line.words??heard(script);
      const envelope=line.direct?{structuredContent:{words}}:{result:{structuredContent:{words}}};
      if(Object.hasOwn(line,'stale')) {
        mkdirSync(dirname(out),{recursive:true});
        writeFileSync(out+'.heard-again.json',JSON.stringify(line.stale));
      }
      return {text:line.text??script,out,synthetic_said:{result:{said:[{out,seconds:line.seconds??3}]}},synthetic_heard:envelope};
    });
    const steps=[
      {id:'again2',kind:'return',config:{value:{$kind:'binding',select:{from:'loop',path:'line.synthetic_said'}}}},
      {id:'hear-again2',kind:'return',config:{value:{$kind:'binding',select:{from:'loop',path:'line.synthetic_heard'}}}},
      ...['heard-save-again2','readback-again2'].map(id=>step(definition,id))
    ];
    const subject={id:inside,name:'Disposable second-retry consumer',kind:'workflow',is_active:true,version:1,steps,
      edges:steps.slice(1).map((row,i)=>({from:steps[i].id,to:row.id,kind:'always'}))};
    const outer={id:'own-voice-second-retry-regression',name:'Disposable loop context',kind:'workflow',is_active:true,version:1,
      steps:[{id:'one-line',kind:'loop',config:{source:{$kind:'binding',select:{from:'input',path:'lines'}},
        item_var:'line',parallel:false,definition_id:inside}}],edges:[]};
    const ask=async(name,bytes)=>{
      const input=JSON.parse(new TextDecoder().decode(bytes));
      const call={name,resolved_input:input}; calls.push(call);
      let argv=[...input.argv];
      if(name==='python3') {
        assert.equal(argv[2],step(baseline.definition,'readback-again2').config.input.argv[2]);
        assert.equal(argv[2].split(originalChecker).length,2,'only the existing checker installation path is relocated');
        argv[2]=argv[2].replace(originalChecker,checker);
      } else assert.equal(name,'/bin/sh','the fixture cannot invoke synthesis, transcription or other tools');
      const done=spawnSync(name,argv,{input:input.stdin===undefined?undefined:JSON.stringify(input.stdin),
        encoding:'utf8',timeout:10000,maxBuffer:1<<20});
      call.executed_argv=argv;
      call.process={status:done.status,stdout:done.stdout,stderr:done.stderr,error:done.error?.message??null};
      if(done.error||done.status!==0)throw new Error(`The original ${name} program failed (${done.status}): ${done.error?.message??done.stderr}`);
      return encode(done.stdout.trim()?JSON.parse(done.stdout):{});
    };
    const result=JSON.parse(await run(JSON.stringify([outer,subject]),outer.id,JSON.stringify({lines:inputs}),
      'disposable:own-voice-regression','regression_test',ask,async()=>{throw new Error('No external read is allowed in this fixture');}));
    const files=inputs.map(line=>{
      const path=line.out+'.heard-again2.json';
      const contents=existsSync(path)?readFileSync(path,'utf8'):null;
      return {out:line.out,path,contents,sha256:contents===null?null:sha256(contents)};
    });
    const answer={label,result,calls,files}; evidence.push(answer); return answer;
  } finally {rmSync(folder,{recursive:true,force:true});}
}
const readbacks=answer=>answer.calls.filter(call=>call.name==='python3');
const verdicts=answer=>readbacks(answer).map(call=>call.process.stdout.trim()?JSON.parse(call.process.stdout).result:null);

test('the real resolver writes the current second-retry words, and the correction reads that exact file',async()=>{
  const before=await attempt('original missing filename',baseline.definition);
  const after=await attempt('corrected current filename',fixed());
  assert.equal(before.result.status,'failed');
  assert.equal(readbacks(before)[0].process.status,1);
  assert.notEqual(before.calls[0].resolved_input.argv[3],readbacks(before)[0].resolved_input.argv[4]);
  assert.equal(after.result.status,'completed');
  assert.equal(after.calls[0].resolved_input.argv[3],readbacks(after)[0].resolved_input.argv[4]);
  assert.deepEqual(JSON.parse(after.files[0].contents),heard(script));
  assert.deepEqual(verdicts(after),[{ok:true,script_words:6,missing:[],
    ok_means:'every script word read back in order; the pace is measured beside it',read_ok:true,
    pace_wpm:120,pace_ok:true,seconds:3}]);
});

test('a stale legacy sidecar cannot accept a second retry that actually omits a script word',async()=>{
  const line={words:heard('Keep every in this sentence'),stale:heard(script)};
  const before=await attempt('original stale sidecar false acceptance',baseline.definition,[line]);
  const after=await attempt('corrected current missing-word refusal',fixed(),[line]);
  assert.equal(verdicts(before)[0].ok,true,'the original consumer reads the deliberately stale complete sidecar');
  assert.equal(verdicts(after)[0].ok,false);
  assert.equal(verdicts(after)[0].read_ok,false);
  assert.deepEqual(verdicts(after)[0].missing,['word']);
});

test('a stale incomplete sidecar cannot reject a complete current retry',async()=>{
  const line={stale:heard('Keep every in this sentence')};
  const before=await attempt('original stale sidecar false rejection',baseline.definition,[line]);
  const after=await attempt('corrected ignores stale incomplete sidecar',fixed(),[line]);
  assert.equal(verdicts(before)[0].ok,false);
  assert.equal(verdicts(after)[0].ok,true);
});

test('both original transcription answer envelopes and separate loop lines resolve to their own files',async()=>{
  const answer=await attempt('wrapped and direct heard answers',fixed(),[{},
    {direct:true,text:'Preserve this separate natural sentence',words:heard('Preserve this separate natural sentence'),seconds:2.5}]);
  assert.equal(answer.result.status,'completed');
  assert.deepEqual(verdicts(answer).map(row=>[row.ok,row.script_words,row.pace_wpm]),[[true,6,120],[true,5,120]]);
  const paths=readbacks(answer).map(call=>call.resolved_input.argv[4]);
  assert.equal(new Set(paths).size,2);
  assert.deepEqual(paths,answer.files.map(file=>file.path));
  assert.deepEqual(JSON.parse(answer.files[1].contents),heard('Preserve this separate natural sentence'));
});

test('the existing checker still refuses malformed heard words and reports pace separately',async()=>{
  const malformed=await attempt('malformed heard row refusal',fixed(),[{words:[{text:17}]}]);
  assert.equal(malformed.result.status,'failed');
  assert.equal(readbacks(malformed)[0].process.status,1);
  const slow=await attempt('unchanged slow-pace reporting',fixed(),[{seconds:10}]);
  assert.equal(slow.result.status,'completed');
  assert.deepEqual([verdicts(slow)[0].ok,verdicts(slow)[0].read_ok,verdicts(slow)[0].pace_wpm,verdicts(slow)[0].pace_ok],[true,true,36,false]);
  assert.deepEqual(readbacks(slow)[0].resolved_input.argv.slice(-2),['100','260']);
});

test('only the reviewed suffix changes; the complete workflow, source, schema and voice choices are preserved',()=>{
  const before=structuredClone(baseline);
  const after=fixed();
  step(after,'readback-again2').config.input.argv[4].transform[0].args.values[1]='.heard-again.json';
  assert.deepEqual(after,baseline.definition);
  assert.deepEqual(baseline,before);
  assert.deepEqual(correctedInputSchema(baseline.input_schema,rule),{changed:false,input_schema:baseline.input_schema});
  assert.equal(correctedDefinition(fixed(),rule).changed,false);
  assert.equal(hash(step(baseline.definition,'heard-save-again2')),rule.steps[0].corrected_step_sha256);
  assert.deepEqual(rule.steps[0].changes,[],'the producer is guarded, never changed');
});

test('the existing nested-step guards refuse concurrent producer or consumer changes and missing or duplicate owners',()=>{
  for(const id of ['heard-save-again2','readback-again2']) {
    const changed=structuredClone(baseline.definition);step(changed,id).config.context.title+=' Another current owner.';
    assert.throws(()=>correctedDefinition(changed,rule),/step_changed/);
  }
  const missing=structuredClone(baseline.definition);missing.uses=[];
  assert.throws(()=>correctedDefinition(missing,rule),/inside_workflow_missing_or_duplicated/);
  const duplicate=structuredClone(baseline.definition);duplicate.uses.push(structuredClone(duplicate.uses[0]));
  assert.throws(()=>correctedDefinition(duplicate,rule),/inside_workflow_missing_or_duplicated/);
});

test('the unchanged owner uses the fresh complete row and exact PostgreSQL read token, preserving unrelated progress',async()=>{
  const current=structuredClone(baseline);
  current.definition.name+=' Current unrelated title change.';
  current.input_schema.description='A current owner description.';
  current.source.current_unrelated_progress={kept:true};
  current.read_kept_at='2026-12-13 00:23:17.123456+00';
  const before=structuredClone(current),calls=[];
  const answer=await applyCorrection({database:request.database,by:request.by,rule},{sqlRows(sql,params){
    calls.push({sql,params});
    if(sql.startsWith('select')&&calls.length===1)return [structuredClone(current)];
    if(sql.startsWith('update')) {
      assert.deepEqual(JSON.parse(params[3]),before.definition);
      assert.deepEqual(JSON.parse(params[4]),before.source);
      assert.equal(params[5],null);
      assert.deepEqual(JSON.parse(params[6]),before.input_schema);
      assert.equal(params[7],before.read_kept_at);
      assert.match(sql,/kept_at=\$8::timestamptz/);
      assert.match(sql,/set_config\('recipes\.read_kept_at', \$8::text, true\)/);
      current.definition=JSON.parse(params[0]);current.source=JSON.parse(params[1]);return [{recipe:rule.recipe}];
    }
    return [structuredClone(current)];
  }});
  assert.equal(answer.changed,true);assert.equal(answer.read_back,true);
  assert.equal(current.definition.name,before.definition.name);
  assert.deepEqual(current.input_schema,before.input_schema);
  assert.deepEqual(current.source.current_unrelated_progress,{kept:true});
  assert.equal(current.source[rule.source_key].by,request.by);
  assert.equal(calls.length,3);
});

test('a row that changes between the original read and CAS is refused without readback or another write',async()=>{
  const calls=[];
  await assert.rejects(applyCorrection({database:request.database,by:request.by,rule},{sqlRows(sql,params){
    calls.push({sql,params});return sql.startsWith('select')?[structuredClone(baseline)]:[];
  }}),/original_recipe_changed/);
  assert.equal(calls.length,2);
  assert.equal(calls.filter(call=>call.sql.startsWith('update')).length,1);
});

test('the source-bound request carries exact original task claim, both step hashes and the complete observed row',()=>{
  const {name,...rawRule}=rule;
  assert.equal(request.correction_name,name);assert.equal(request.rule_sha256,hash(rawRule));
  assert.deepEqual(request.step_hashes,rule.steps.map(row=>({step:row.step,original:row.original_step_sha256,corrected:row.corrected_step_sha256})));
  assert.equal(rule.baseline_observation.read_kept_at,baseline.read_kept_at);
  assert.equal(rule.baseline_observation.definition_sha256,hash(baseline.definition));
  assert.equal(rule.baseline_observation.input_schema_sha256,hash(baseline.input_schema));
  assert.equal(rule.baseline_observation.source_sha256,hash({is_sql_null:baseline.source_is_sql_null,value:baseline.source}));
  assert.equal(request.task_id,'record:calendar-task:plan-one-piece-one-history:finding-edit-never-uses-sound-music-motion');
  assert.equal(request.taken_at,'2026-12-12T20:41:57.223Z');
});

after(()=>{
  if(process.env.WS4_OWN_VOICE_EVIDENCE)writeFileSync(process.env.WS4_OWN_VOICE_EVIDENCE,JSON.stringify({
    schema:'own-voice-second-retry-model-free-regression/1',scope:'Actual shipped workflow engine resolves the exact stored writer/readback consumers; synthetic synthesis/transcription answers only; existing checker path relocated to this checkout. No voice, transcription model, native Mac job or production workflow was run.',
    workflow_wasm_sha256:sha256(moduleBytes),baseline_definition_sha256:hash(baseline.definition),corrected_definition_sha256:hash(fixed()),cases:evidence
  },null,2)+'\n');
});
