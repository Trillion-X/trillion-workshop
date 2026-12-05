import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {CORRECTION,correctedDefinition,hash,applyCorrection,sourceCompareParam} from '../do-work/correct-checks-read-bindings.mjs';

function fixture() {
  const step={id:'checks#gather',kind:'ask',config:{name:'python3',files_read:{prefix:'checks',cap_bytes:170000000},
    approval:{required:true},input:{argv:['-I','-c',CORRECTION.replacements.map(x=>x.before).join('\n')],
      stdin:{transform:[{args:{values:[{cut:{held:'binding'}}]}}]},submit:{required:['measure']}}}};
  const before={steps:[{id:'already-answered',answer:{held:true}},step],edges:[{from:'already-answered',to:'checks#gather'}]};
  const expected=structuredClone(before),next=expected.steps[1];
  for(const change of CORRECTION.replacements)next.config.input.argv[2]=next.config.input.argv[2].replace(change.before,change.after);
  const value=next.config.input.stdin.transform[0].args.values[0];
  value.files_labels={$kind:'binding',select:{from:'input',path:'files_labels'}};
  value.files_read=structuredClone(next.config.files_read);
  return {before,expected,rule:{...CORRECTION,original_step_sha256:hash(step),corrected_step_sha256:hash(next)}};
}

test('only the gather program and binding change; original allowance, gates and previous steps survive',()=>{
  const {before,expected,rule}=fixture(),snapshot=structuredClone(before);
  const result=correctedDefinition(before,rule);
  assert.equal(result.changed,true);assert.deepEqual(result.definition,expected);assert.deepEqual(before,snapshot);
  for(const value of [snapshot,result.definition]){delete value.steps[1].config.input.argv;delete value.steps[1].config.input.stdin;}
  assert.deepEqual(snapshot,result.definition);
});

test('exact corrected step is idempotent; stale source, cap and approval are refused',()=>{
  const {before,expected,rule}=fixture();assert.equal(correctedDefinition(expected,rule).changed,false);
  for(const change of [s=>s.config.files_read.cap_bytes++,s=>s.config.approval.required=false,s=>s.config.input.argv[2]+='\n']) {
    const stale=structuredClone(before);change(stale.steps[1]);
    assert.throws(()=>correctedDefinition(stale,rule),/gather_step_changed/);
  }
});

test('duplicate or missing gathers refuse without touching a definition',()=>{
  const {before,rule}=fixture();before.steps.push(structuredClone(before.steps[1]));
  assert.throws(()=>correctedDefinition(before,rule),/missing_or_duplicated/);
  before.steps=before.steps.slice(0,1);assert.throws(()=>correctedDefinition(before,rule),/missing_or_duplicated/);
});

test('run and allowance validation refuses foreign labels and absent releases; full and short run IDs agree',()=>{
  const added=CORRECTION.replacements[0].after.slice(0,-CORRECTION.replacements[0].before.length);
  const code=`import ast,json,re\nsource=json.loads(${JSON.stringify(JSON.stringify(added))})\nnode=next(n for n in ast.parse(source).body if isinstance(n,ast.FunctionDef))\nexec(compile(ast.Module(body=[node],type_ignores=[]),'gather','exec'))\nbase={'run':'1796400558-45470421690000','files_read':{'prefix':'checks','cap_bytes':170000000},'files_labels':{'checks':'checks-1796400558-45470421690000'}}\na=released_stream_options(base)\nassert a=={'caller':'checks-1796400558-45470421690000','run':base['run'],'read_cap_bytes':170000000}\nassert released_stream_options(dict(base,run=base['run']+'-workflow_make-one-piece'))==a\nfor bad in [dict(base,files_labels={}),dict(base,files_labels={'checks':'checks-2-3'}),dict(base,run='wrong'),dict(base,files_read={'prefix':'checks','cap_bytes':True})]:\n try: released_stream_options(bad)\n except ValueError: pass\n else: raise AssertionError('invalid release binding accepted')\nprint('six binding cases passed')\n`;
  const answer=spawnSync('python3',['-c',code],{encoding:'utf8'});
  assert.equal(answer.status,0,answer.stderr);assert.match(answer.stdout,/six binding cases/);
});

test('all three consumers use the same options and no smaller hardcoded allowance survives',()=>{
  const {before,rule}=fixture(),p=correctedDefinition(before,rule).definition.steps[1].config.input.argv[2];
  assert.equal((p.match(/dict\(stream_options\)/g)||[]).length,3);
  assert.doesNotMatch(p,/20_000_000|150_000_000/);
  assert.match(p,/'files_stream': \{'options': dict\(stream_options\)\}/);
});

test('canonical apply refuses missing owner metadata or a missing recipe before writes',async()=>{
  await assert.rejects(()=>applyCorrection({database:'db',by:''},{sqlRows:()=>{throw Error('unexpected IO');}}),/actor_required/);
  let calls=0;await assert.rejects(()=>applyCorrection({database:'db',by:'actor'},{sqlRows:()=>{calls++;return[];}}),/recipe_missing/);
  assert.equal(calls,1);
});

test('CAS preserves the difference between SQL NULL, JSON null and metadata',()=>{
  assert.equal(sourceCompareParam({source:null,source_is_sql_null:true}),null);
  assert.equal(sourceCompareParam({source:null,source_is_sql_null:false}),'null');
  assert.equal(sourceCompareParam({source:{by:'owner'},source_is_sql_null:false}),'{"by":"owner"}');
  assert.throws(()=>sourceCompareParam({source:null}),/source_null_state_missing/);
});
