import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {correctedDefinition} from '../do-work/correct-checks-read-bindings.mjs';

const read=p=>JSON.parse(fs.readFileSync(new URL(p,import.meta.url),'utf8'));
const fixture=read('./fixtures/make-one-piece-checks-fix-once-before-measured-spans.json');
const held=read('./fixtures/unmeasured-required-check-results.json');
const correction=read('../corrections/make-one-piece-checks-fix-once-keeps-unmeasured-checks-unresolved.json');
const before=fixture.definition,after=correctedDefinition(before,correction).definition;
const code=(definition,id)=>definition.steps.find(s=>s.id===id).config.input.argv[2];
const python=String.raw`
import ast,json,sys
data=json.load(sys.stdin);source=data['source'];tree=ast.parse(source)
# Compile the whole source for syntax only. Execute only its pure classifier, never routing or I/O.
compile(tree,'canonical-inline-step','exec')
node=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='failing')
ns={'json':json};exec(compile(ast.Module(body=[node],type_ignores=[]),'canonical-pure-failing','exec'),ns)
out=[ns['failing'](c.get('results'),c.get('measure'),c.get('lips'),c.get('clips')) for c in data['cases']]
print(json.dumps(out))
`;
function classify(source,cases){
  const result=spawnSync('python3',['-I','-B','-c',python],{input:JSON.stringify({source,cases}),encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
}
const wordResult=held.results.find(r=>r.check==='final-words-match-the-outline');
const wordMeasure=held.measurements.find(r=>r.id==='final-words-match-the-outline');
const pauseMeasure=held.measurements.find(r=>r.id==='no-long-stretch-without-speech');
const heldCases=[{results:[wordResult]},{measure:[wordMeasure]},{measure:[pauseMeasure]},{results:[wordResult],measure:[wordMeasure]}];

for(const id of ['fix#failures','fix#route']){
  test(`${id}: reproduce then preserve four equivalent unmeasured result shapes`,()=>{
    assert.equal(wordResult.status,'not-run');assert.equal(wordMeasure.passed,null);assert.equal(pauseMeasure.passed,null);
    assert.deepEqual(classify(code(before,id),heldCases),[[],[],[],[]]);
    const result=classify(code(after,id),heldCases);
    assert.deepEqual(result[0],[wordResult]);assert.deepEqual(result[3],[wordResult]);
    assert.equal(result[1][0].check,wordMeasure.id);assert.equal(result[1][0].status,'not-run');assert.equal(result[1][0].evidence,wordMeasure.not_run);
    assert.equal(result[2][0].check,pauseMeasure.id);assert.equal(result[2][0].status,'not-run');assert.equal(result[2][0].evidence,pauseMeasure.not_run);
  });

  test(`${id}: existing legitimate successes and failures keep their classifications`,()=>{
    const passed=held.results.find(r=>r.status==='passed'),failed=held.results.find(r=>r.status==='failed');
    const measurePass=held.measurements.find(r=>r.passed===true),measureFail=held.measurements.find(r=>r.passed===false);
    const cases=[{results:[passed]},{results:[failed]},{measure:[measurePass]},{measure:[measureFail]},
      {lips:{verdict:'pass',converted_spans:0}},{lips:{verdict:'fail',failed:[1],spans:[{start:1,end:2,verdict:'fail',reasons:['held fixture']}]}},
      {clips:{verdict:'pass',clips:[]}},{clips:{verdict:'fail',failed:[{clip:'fixture',reasons:['held fixture']}]}},
      {measure:[{id:'empty-kind-fixture',passed:true,empty_set:'nothing of this kind in the cut: met, with nothing to measure'}]}];
    assert.deepEqual(classify(code(after,id),cases),classify(code(before,id),cases));
  });

  test(`${id}: known check IDs with missing, null or unknown result states remain unresolved`,()=>{
    const cases=[
      {results:[{check:'fixture-required',evidence:'A result was received without status.'}]},
      {results:[{check:'fixture-required',status:null,evidence:'The producer did not provide status.'}]},
      {results:[{check:'fixture-required',status:'unknown',evidence:'The producer could not judge.'}]},
      {measure:[{id:'fixture-required'}]},
      {measure:[{id:'fixture-required',passed:null}]},
      {measure:[{id:'fixture-required',passed:'true'}]},
      {measure:[{id:'fixture-required',passed:0}]},
      {measure:[{id:'fixture-required',passed:true,not_run:'The producer explicitly says it did not run.'}]},
      {lips:{}},{lips:{verdict:null,error:'No lip result was obtained.'}},{lips:{verdict:'unknown'}},
      {clips:{}},{clips:{verdict:null,error:'No geometry was obtained.'}},{clips:{verdict:'unknown'}}];
    const results=classify(code(after,id),cases);
    for(let i=0;i<results.length;i++){
      assert.equal(results[i].length,1,`case ${i}`);assert.equal(results[i][0].status,'not-run',`case ${i}`);assert.ok(results[i][0].evidence);
    }
    assert.equal(results[0][0].check,'fixture-required');assert.equal(results[2][0].received_status,'unknown');
    assert.equal(results[5][0].received_passed,'true');assert.equal(results[8][0].check,'voice-and-mouth-in-sync');
    assert.equal(results[11][0].check,'no-upscaled-low-quality-sources');
  });

  test(`${id}: negative raw evidence survives a typed positive and duplicate unmeasured IDs stay unresolved`,()=>{
    const result=classify(code(after,id),[
      {results:[{check:'fixture-required',status:'passed',evidence:'Typed positive.'}],measure:[{id:'fixture-required',passed:null,not_run:'No measurement exists.'}]},
      {results:[{check:'fixture-required',status:'not-run',evidence:'A required input is absent.'}],measure:[{id:'fixture-required',passed:false,value:2,limit:0}]},
      {measure:[{id:'fixture-required',passed:null},{id:'fixture-required',passed:null}]},
    ]);
    for(const rows of result){assert.equal(rows.length,1);assert.equal(rows[0].check,'fixture-required');assert.equal(rows[0].status,'not-run');}
  });

  test(`${id}: absent optional containers do not manufacture check IDs or a coverage claim`,()=>{
    assert.deepEqual(classify(code(after,id),[{}, {results:null,measure:null,lips:null,clips:null}]),[[],[]]);
    // An empty returned set is not proof that every required check exists. That separate boundary is unchanged.
    assert.match(code(after,id),/absence of every result is not coverage proof/);
  });
}

test('only the two pure classifiers change; routes, budgets, inputs, approvals, writers and edges remain exact',()=>{
  const restored=structuredClone(after);
  for(const id of ['fix#failures','fix#route']){
    const prior=code(before,id),changed=code(after,id),pattern=/def failing\([\s\S]*?    return out\n/;
    assert.equal(changed.replace(pattern,'PURE_CLASSIFIER\n'),prior.replace(pattern,'PURE_CLASSIFIER\n'));
    restored.steps.find(s=>s.id===id).config.input.argv[2]=prior;
  }
  assert.deepEqual(restored,before);
});

test('correction applies once, guards both exact step hashes and preserves an unrelated writer correction',()=>{
  assert.equal(correctedDefinition(after,correction).changed,false);
  for(const id of ['fix#failures','fix#route']){
    const concurrent=structuredClone(before);concurrent.steps.find(s=>s.id===id).config.input.argv[2]+='\n# Another owner changed this step.\n';
    const preserved=structuredClone(concurrent);assert.throws(()=>correctedDefinition(concurrent,correction),/step_changed/);assert.deepEqual(concurrent,preserved);
  }
  const concurrent=structuredClone(before);concurrent.steps.find(s=>s.id==='checks#reverdicts').config.concurrent_fixture=true;
  assert.equal(correctedDefinition(concurrent,correction).definition.steps.find(s=>s.id==='checks#reverdicts').config.concurrent_fixture,true);
});
