import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {correction,correctedDefinition,hash,applyCorrection,sourceCompareParam} from '../do-work/correct-checks-read-bindings.mjs';

const RELEASE=correction('checks-reuse-declared-files-read');
const PER_CORRECTION=correction('checks-accept-per-correction-files-labels');
const KEPT_FOLDER=correction('checks-read-the-kept-folder-copy');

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

// The gather's producer-copy reader in its original shape, cut to the text each anchor of the kept-folder record holds. The verifier
// body after the record's split keeps the original's refusal order in miniature (identity form, run, a complete read compared with
// the cut); '1f:' + SHA256 stands in for the BLAKE3 identity so the case needs no blake3 module. The run proof reads the real one.
const keptOriginal=()=>`import hashlib, json, os, re, sys
given = json.loads(os.environ['GATHER_GIVEN'])
current_kept_rows = given.pop('kept_rows')
${KEPT_FOLDER.replacements[3].before}

def report_json(answer):
    global verified_local_copy
    if verified_local_copy is not None:
        answer = dict(answer, cut_source=dict(verified_local_copy))
${KEPT_FOLDER.replacements[4].before}    return json.dumps(dict(answer, gather_route=route))


class ProducerCopyRefused(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _copy_refuse(code, message):
    raise ProducerCopyRefused(code, message)
${KEPT_FOLDER.replacements[0].before}    rows = [(row, row.get('facts') or {}) for row in kept_rows]
    named = [(row, facts, facts['native_render'], 'facts.native_render')
             for row, facts in rows if 'native_render' in facts]
    candidates = named or [(row, facts, {'path': facts['actual_new_production']['output']},
                            'facts.actual_new_production.output')
                           for row, facts in rows
                           if isinstance(facts.get('actual_new_production'), dict)
                           and 'output' in facts['actual_new_production']]
${KEPT_FOLDER.replacements[1].before}    if not re.fullmatch(r'1f:[0-9a-f]{64}', str(cut)):
        _copy_refuse('producer-copy-identity-unsupported', 'the local-copy route requires a complete 1f identity')
    row, facts, value, hint = candidates[0]
    if (row.get('made_by_run') or {}).get('run') != run:
        _copy_refuse('producer-copy-run-mismatch', 'the kept producer copy is not from the current workflow run')
    try:
        with open(value['path'], 'rb') as source:
            data = source.read()
    except OSError as error:
        _copy_refuse('producer-copy-file-unavailable', str(error))
    if '1f:' + hashlib.sha256(data).hexdigest() != cut:
        _copy_refuse('producer-copy-identity-mismatch', 'the local bytes are another identity')
    return {'verified': True, 'kind': 'current-producer-local-copy', 'path': value['path'], 'source_hint': hint}


${KEPT_FOLDER.replacements[2].before}    print(report_json({'measure': False, 'cut_source': {'verified': False, 'code': error.code}}))
    sys.exit(0)
print(report_json({'measure': True, 'cut': given['cut']}))
`;
const keptCorrected=()=>corrected(keptOriginal(),KEPT_FOLDER);

// One gather run of `program` over a cut whose kept rows are `facts` (one row each), in a folder holding cut.mp4 and other.mp4.
function keptCase(program,facts,{cut,run}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kept-folder-'));
  fs.writeFileSync(path.join(dir,'cut.mp4'),'the cut');fs.writeFileSync(path.join(dir,'other.mp4'),'other bytes');
  const id='1f:'+createHash('sha256').update('the cut').digest('hex'),own='1796769923-48201750864000';
  const rows=facts(dir).map(f=>({database:'db',id:'thing',made_by_run:{run:run??own,step:'edit#continue'},facts:f}));
  const answer=spawnSync('python3',['-I','-c',program],{encoding:'utf8',
    env:{...process.env,GATHER_GIVEN:JSON.stringify({cut:cut??id,run:own,kept_rows:rows})}});
  assert.equal(answer.status,0,answer.stderr);
  return {dir,answer:JSON.parse(answer.stdout)};
}
const kept=(dir,name='cut.mp4')=>({former_folder:dir,file_name:name,kept_before_delete:true});

test('the kept-folder record chains onto the per-correction gather and changes only its program, once',()=>{
  assert.equal(KEPT_FOLDER.original_step_sha256,PER_CORRECTION.corrected_step_sha256);
  const {before,expected,rule}=fixture(KEPT_FOLDER,keptOriginal()),snapshot=structuredClone(before);
  const result=correctedDefinition(before,rule);
  assert.equal(result.changed,true);assert.deepEqual(result.definition,expected);assert.deepEqual(before,snapshot);
  assert.deepEqual(result.definition.steps[1].config.input.stdin,snapshot.steps[1].config.input.stdin);
  assert.deepEqual(result.definition.steps[1].config.files_read,{prefix:'checks',cap_bytes:170000000});
  assert.equal(correctedDefinition(result.definition,rule).changed,false);
});

test('before the record, a cut kept with its producer folder is read from Files: no cut_source (run 1796769923)',()=>{
  const {answer}=keptCase(keptOriginal(),dir=>[kept(dir)]);
  assert.equal(answer.measure,true);assert.equal(answer.cut_source,undefined);
});

test('the keeper\'s folder record is verified as the cut and becomes cut_source',()=>{
  const {dir,answer}=keptCase(keptCorrected(),d=>[kept(d)]);
  assert.equal(answer.measure,true);assert.equal(answer.local_copy_not_used,undefined);
  assert.deepEqual(answer.cut_source,{verified:true,kind:'current-producer-local-copy',path:path.join(dir,'cut.mp4'),
    source_hint:'facts.former_folder/file_name'});
});

test('a kept folder that no longer holds the cut reads Files and says why; it never refuses the measurement',()=>{
  for(const [facts,options,code] of [
    [d=>[kept(d,'gone.mp4')],{},'producer-copy-file-unavailable'],
    [d=>[kept(d,'other.mp4')],{},'producer-copy-identity-mismatch'],
    [d=>[kept(d)],{cut:'12:'+'a'.repeat(64)},'producer-copy-identity-unsupported'],
    [d=>[kept(d)],{run:'1796769923-48201750864001'},'producer-copy-run-mismatch'],
  ]) {
    const {answer}=keptCase(keptCorrected(),facts,options);
    assert.equal(answer.measure,true,code);assert.equal(answer.cut_source,undefined,code);
    assert.equal(answer.local_copy_not_used.code,code);assert.equal(answer.local_copy_not_used.read_from,'files');
    assert.equal(answer.local_copy_not_used.hint,'facts.former_folder/file_name');
  }
});

test('a folder record that is not one plain file name in an absolute folder is no candidate at all',()=>{
  for(const facts of [d=>[kept(d,'../cut.mp4')],d=>[kept(d,'sub/cut.mp4')],d=>[kept(d,'')],d=>[kept(d,'..')],
    ()=>[kept('relative/folder')],d=>[{former_folder:d}],d=>[{file_name:'cut.mp4'}],d=>[kept(d,'cut.mp4\u0000x')]]) {
    const {answer}=keptCase(keptCorrected(),facts);
    assert.equal(answer.measure,true);assert.equal(answer.cut_source,undefined);assert.equal(answer.local_copy_not_used,undefined);
  }
});

test('a declared native copy still wins over the folder record, and a bad declaration still refuses',()=>{
  const native=keptCase(keptCorrected(),d=>[{...kept(d),native_render:{path:path.join(d,'gone.mp4')}}]).answer;
  assert.equal(native.measure,false);assert.deepEqual(native.cut_source,{verified:false,code:'producer-copy-file-unavailable'});
  const legacy=keptCase(keptCorrected(),d=>[{...kept(d),actual_new_production:{output:path.join(d,'other.mp4')}}]).answer;
  assert.equal(legacy.measure,false);assert.deepEqual(legacy.cut_source,{verified:false,code:'producer-copy-identity-mismatch'});
  const good=keptCase(keptCorrected(),d=>[{...kept(d,'gone.mp4'),actual_new_production:{output:path.join(d,'cut.mp4')}}]);
  assert.equal(good.answer.cut_source.source_hint,'facts.actual_new_production.output');
});
