import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {correction,correctedDefinition,hash,applyCorrection,sourceCompareParam} from '../do-work/correct-checks-read-bindings.mjs';

const RELEASE=correction('checks-reuse-declared-files-read');
const PER_CORRECTION=correction('checks-accept-per-correction-files-labels');

// The program text each record leaves behind, applied the way the applier applies it.
const corrected=(program,rule)=>rule.replacements.reduce((text,change)=>text.replace(change.before,()=>change.after),program);

// A definition holding one gather step with `program`, and what `rule` makes of it, with the rule's hashes made from both.
function fixture(rule,program) {
  const step={id:'checks#gather',kind:'ask',config:{name:'python3',files_read:{prefix:'checks',cap_bytes:170000000},
    approval:{required:true},input:{argv:['-I','-c',program],
      stdin:{transform:[{args:{values:[{cut:{held:'binding'}}]}}]},submit:{required:['measure']}}}};
  const before={steps:[{id:'already-answered',answer:{held:true}},step],edges:[{from:'already-answered',to:'checks#gather'}]};
  const expected=structuredClone(before),next=expected.steps[1];
  next.config.input.argv[2]=corrected(program,rule);
  const value=next.config.input.stdin.transform[0].args.values[0];
  for(const [key,added] of Object.entries(rule.stdin_values_added??{}))value[key]=structuredClone(added);
  return {before,expected,rule:{...rule,original_step_sha256:hash(step),corrected_step_sha256:hash(next)}};
}
const unreleasedProgram=()=>RELEASE.replacements.map(x=>x.before).join('\n');
const releasedProgram=()=>corrected(unreleasedProgram(),RELEASE);
const releaseFixture=()=>fixture(RELEASE,unreleasedProgram());

// The released_stream_options function a program text defines, run by python3 against `cases` (Python source).
function pythonCases(program,cases) {
  const code=`import ast,json,re\nsource=json.loads(${JSON.stringify(JSON.stringify(program))})\nnode=next(n for n in ast.parse(source).body if isinstance(n,ast.FunctionDef) and n.name=='released_stream_options')\nexec(compile(ast.Module(body=[node],type_ignores=[]),'gather','exec'))\n${cases}`;
  return spawnSync('python3',['-I','-c',code],{encoding:'utf8'});
}
const releaseFunction=()=>RELEASE.replacements[0].after.slice(0,-RELEASE.replacements[0].before.length);

test('only the gather program and binding change; original allowance, gates and previous steps survive',()=>{
  const {before,expected,rule}=releaseFixture(),snapshot=structuredClone(before);
  const result=correctedDefinition(before,rule);
  assert.equal(result.changed,true);assert.deepEqual(result.definition,expected);assert.deepEqual(before,snapshot);
  for(const value of [snapshot,result.definition]){delete value.steps[1].config.input.argv;delete value.steps[1].config.input.stdin;}
  assert.deepEqual(snapshot,result.definition);
});

test('exact corrected step is idempotent; stale source, cap and approval are refused',()=>{
  const {before,expected,rule}=releaseFixture();assert.equal(correctedDefinition(expected,rule).changed,false);
  for(const change of [s=>s.config.files_read.cap_bytes++,s=>s.config.approval.required=false,s=>s.config.input.argv[2]+='\n']) {
    const stale=structuredClone(before);change(stale.steps[1]);
    assert.throws(()=>correctedDefinition(stale,rule),/gather_step_changed/);
  }
});

test('duplicate or missing gathers refuse without touching a definition',()=>{
  const {before,rule}=releaseFixture();before.steps.push(structuredClone(before.steps[1]));
  assert.throws(()=>correctedDefinition(before,rule),/missing_or_duplicated/);
  before.steps=before.steps.slice(0,1);assert.throws(()=>correctedDefinition(before,rule),/missing_or_duplicated/);
});

test('a record that adds a stdin value refuses a gather that already holds it',()=>{
  const {before,rule}=releaseFixture();before.steps[1].config.input.stdin.transform[0].args.values[0].files_labels='held';
  assert.throws(()=>correctedDefinition(before,{...rule,original_step_sha256:hash(before.steps[1])}),/gather_binding_changed/);
});

test('run and allowance validation refuses foreign labels and absent releases; full and short run IDs agree',()=>{
  const answer=pythonCases(releaseFunction(),`base={'run':'1796400558-45470421690000','files_read':{'prefix':'checks','cap_bytes':170000000},'files_labels':{'checks':'checks-1796400558-45470421690000'}}\na=released_stream_options(base)\nassert a=={'caller':'checks-1796400558-45470421690000','run':base['run'],'read_cap_bytes':170000000}\nassert released_stream_options(dict(base,run=base['run']+'-workflow_make-one-piece'))==a\nfor bad in [dict(base,files_labels={}),dict(base,files_labels={'checks':'checks-2-3'}),dict(base,run='wrong'),dict(base,files_read={'prefix':'checks','cap_bytes':True})]:\n try: released_stream_options(bad)\n except ValueError: pass\n else: raise AssertionError('invalid release binding accepted')\nprint('six binding cases passed')\n`);
  assert.equal(answer.status,0,answer.stderr);assert.match(answer.stdout,/six binding cases/);
});

test('all three consumers use the same options and no smaller hardcoded allowance survives',()=>{
  const {before,rule}=releaseFixture(),p=correctedDefinition(before,rule).definition.steps[1].config.input.argv[2];
  assert.equal((p.match(/dict\(stream_options\)/g)||[]).length,3);
  assert.doesNotMatch(p,/20_000_000|150_000_000/);
  assert.match(p,/'files_stream': \{'options': dict\(stream_options\)\}/);
});

test('the per-correction record changes only the label check of a released gather, once',()=>{
  const {before,expected,rule}=fixture(PER_CORRECTION,releasedProgram()),snapshot=structuredClone(before);
  const result=correctedDefinition(before,rule);
  assert.equal(result.changed,true);assert.deepEqual(result.definition,expected);assert.deepEqual(before,snapshot);
  assert.deepEqual(result.definition.steps[1].config.input.stdin,snapshot.steps[1].config.input.stdin);
  assert.equal(correctedDefinition(result.definition,rule).changed,false);
  assert.throws(()=>correctedDefinition(before,{...rule,original_step_sha256:'0'.repeat(64)}),/gather_step_changed/);
});

test('the run label and each of its correction labels pass as given; every other label is refused',()=>{
  const fixed=corrected(releaseFunction(),PER_CORRECTION);
  assert.notEqual(fixed,releaseFunction());
  const answer=pythonCases(fixed,`run='1796769923-48201750864000'\nbase={'run':run+'-workflow_make-one-piece-of-content-from-audience-to-publish','files_read':{'prefix':'checks','cap_bytes':170000000}}\ndef given(label, prefix='checks'):\n return dict(base,files_labels={prefix:label})\nfor label in ['checks-'+run,'checks-'+run+'-c1','checks-'+run+'-c3','checks-'+run+'-c12']:\n assert released_stream_options(given(label))=={'caller':label,'run':run,'read_cap_bytes':170000000}, label\nrefused=['checks-1796769923-48201750864001','checks-1796769923-48201750864001-c1','checks-2-3-c1','checks-'+run+'-cX','checks-'+run+'-c','checks-'+run+'-c1x','checks-'+run+'-c1\\n','checks-'+run+'c1','checks-'+run+'-c1-c2','checks-'+run+'-C1','lips-'+run,'lips-'+run+'-c1',None,['checks-'+run]]\nfor label in refused:\n try: released_stream_options(given(label))\n except ValueError as error: assert 'does not belong to this workflow run' in str(error), (label, error)\n else: raise AssertionError('a foreign label was accepted: %r' % (label,))\nfor bad in [given('checks-'+run+'-c1','lips'),dict(base,files_read={'prefix':'lips','cap_bytes':170000000},files_labels={'checks':'checks-'+run+'-c1'})]:\n try: released_stream_options(bad)\n except ValueError: pass\n else: raise AssertionError('a label under another prefix was accepted')\nprint('per-correction label cases passed', 4, len(refused)+2)\n`);
  assert.equal(answer.status,0,answer.stderr);assert.match(answer.stdout,/per-correction label cases passed 4 16/);
});

test('canonical apply refuses missing owner metadata, a missing record or a missing recipe before writes',async()=>{
  const unexpected=()=>{throw Error('unexpected IO');};
  await assert.rejects(()=>applyCorrection({database:'db',by:'',rule:PER_CORRECTION},{sqlRows:unexpected}),/actor_required/);
  await assert.rejects(()=>applyCorrection({database:'db',by:'actor'},{sqlRows:unexpected}),/correction_record_required/);
  assert.throws(()=>correction('../secrets'),/correction_name_required/);
  let calls=0;await assert.rejects(()=>applyCorrection({database:'db',by:'actor',rule:PER_CORRECTION},{sqlRows:()=>{calls++;return[];}}),/recipe_missing/);
  assert.equal(calls,1);
});

test('canonical apply writes under its own source key with a compare-and-swap and reads it back',async()=>{
  const {before,expected,rule}=fixture(PER_CORRECTION,releasedProgram());
  const held={recipe:rule.recipe,definition:before,source:{checks_files_read_correction:{by:'earlier'}},source_is_sql_null:false};
  const statements=[];let written;
  const sqlRows=(sql,params)=>{statements.push(sql);
    if(sql.startsWith('select recipe,definition,source,source is null'))return [held];
    if(sql.startsWith('update')){assert.equal(params[3],JSON.stringify(before));assert.equal(params[4],JSON.stringify(held.source));
      written={recipe:params[2],definition:JSON.parse(params[0]),source:JSON.parse(params[1])};return [{recipe:params[2]}];}
    return [written];};
  const answer=await applyCorrection({database:'db',by:'actor',rule},{sqlRows});
  assert.equal(answer.changed,true);assert.equal(answer.read_back,true);assert.equal(answer.correction,PER_CORRECTION.name);
  assert.deepEqual(written.definition,expected);
  assert.deepEqual(written.source.checks_files_read_correction,{by:'earlier'});
  assert.equal(written.source.checks_files_label_per_correction.source_path,'tools/workflows/corrections/checks-accept-per-correction-files-labels.json');
  assert.equal(statements.length,3);
});

test('CAS preserves the difference between SQL NULL, JSON null and metadata',()=>{
  assert.equal(sourceCompareParam({source:null,source_is_sql_null:true}),null);
  assert.equal(sourceCompareParam({source:null,source_is_sql_null:false}),'null');
  assert.equal(sourceCompareParam({source:{by:'owner'},source_is_sql_null:false}),'{"by":"owner"}');
  assert.throws(()=>sourceCompareParam({source:null}),/source_null_state_missing/);
});
