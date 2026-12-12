import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkInput, candidateOf, wantedFromRow, checkMadeRequest, nativeTargets, planProjection, ownerCompleted, runNativeEngine } from '../do-work/native-engine-build.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const serialize = value => `${JSON.stringify(value, null, 1)}\n`;
const input = () => ({ operation:'make', computer_name:'test-server', actor:'ai:actual-owner', workshop_commit:'1'.repeat(40), commit:'2'.repeat(40), archive_blake3:'3'.repeat(64), binary_blake3:'4'.repeat(64), artifact_folder:'/kept/archive', targets_file:'/person/targets.json' });
const candidate = () => candidateOf(input(), '5'.repeat(64));
const row = () => ({ name:'test-server',address:'192.0.2.1',os:'linux',arch:'x86_64',libc:'gnu',_what:'test fixture',runs:{rendered_from_workshop:'1'.repeat(40),engine_build:{engine_commit:'a'.repeat(40),engine_archive_blake3:'b'.repeat(64),engine_binary_blake3:'c'.repeat(64),engine_sha256:'d'.repeat(64),wf_revision:'unchanged',service:'engine'},units:[{unit:'keep-me.service'}]}});
const review = () => ({unit:'review-player.service',repository:'https://github.com/Trillion-X/trillion-workshop.git',program:'tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs',workshop_commit:'e'.repeat(40),arguments:'unchanged'});
const planned = () => ({plan:true,written:['compose.yml'],restarted:['engine'],removed:[],not_run:['docker build']});
function fixture({ changePlan=false, apply={}, make={}, differences={}, withReview=false }={}) {
  const before=row(),asked=input();
  if(withReview){before.runs.units.push(review());asked.review_player_commit='f'.repeat(40);}
  const calls = [], kept = {}, request = wantedFromRow(before,asked,candidate());
  const session = {
    readRow:async()=>before,
    owner:async(operation,value)=>{calls.push({operation,value});if(operation==='make')return{exit:0,receipt:value,...make};if(operation==='plan')return{exit:0,receipt:changePlan?{...planned(),removed:['unplanned']}:planned()};if(operation==='differences')return{exit:0,receipt:{operation:'differences',read_only:true,differences:[{path:'/etc/extra',reason:'existing drift'}]},...differences};if(apply.throw)throw new Error('ack lost');return{exit:0,receipt:{computer:'test-server',workshop_commit:'1'.repeat(40),apply_exit:0,row_written:true,probe:{sent:20,ok:20,failed:0,retried:0,slow:0},log_folder:'/native/owner'},...apply};},
    keepRequest:async value=>{kept.value=value;return{request_file:'/native/request',request_sha256:hash(serialize(value))};},
  };
  const deps={verifyArtifact:async()=>({binary_sha256:'5'.repeat(64)}),prepare:async()=>session,readRequest:async()=>Buffer.from(serialize(request))};
  const applyInput={...asked,operation:'apply',request_file:'/native/request',request_sha256:hash(serialize(request)),expected_plan_sha256:hash(serialize(planProjection(planned())))};
  return{calls,kept,request,deps,applyInput};
}

test('the typed entry refuses caller programs, edited paths and unsupported operations',()=>{
  assert.throws(()=>checkInput({...input(),command:['sh','-c','true']}),/unsupported/);
  assert.throws(()=>checkInput({...input(),operation:'shell'}),/Say artifact/);
  assert.throws(()=>checkInput({...input(),artifact_folder:'relative'}),/absolute/);
  assert.throws(()=>checkInput({...input(),operation:'apply'}),/exact made request/);
});
test('the four changed pins retain a complete no-op CAS of the prior row',()=>{
  const before=row(),request=wantedFromRow(before,input(),candidate());
  assert.deepEqual(checkMadeRequest(request,input(),candidate()),request);
  const runs=request.edits.find(x=>x.at==='runs');
  assert.deepEqual(runs.from,before.runs);
  assert.equal(runs.to.engine_build.wf_revision,'unchanged');
  assert.deepEqual(runs.to.units,before.runs.units);
  assert.equal(before.runs.engine_build.engine_commit,'a'.repeat(40));
});
test('the entry cannot smuggle another unit, command, routing edit, missing snapshot or scope',()=>{
  for(const change of [r=>r.edits.at(-1).to.units.push({unit:'extra'}),r=>r.edits.at(-1).to.engine_build.service='other',r=>r.edits.find(x=>x.at==='address').to='198.51.100.2',r=>r.edits.splice(0,1),r=>r.scope={kind:'engine-slot'},r=>r.edits.push(r.edits[0])]){
    const request=wantedFromRow(row(),input(),candidate());change(request);assert.throws(()=>checkMadeRequest(request,input(),candidate()));
  }
});
test('only the existing Linux Docker engine shape is accepted',()=>{
  const wrong=row();wrong.os='macos';assert.throws(()=>wantedFromRow(wrong,input(),candidate()),/Linux/);
  const absent=row();delete absent.runs.engine_build;assert.throws(()=>wantedFromRow(absent,input(),candidate()),/Docker/);
});
test('the optional review pin changes exactly one existing player and omission preserves it',()=>{
  const before=row();before.runs.units.push(review());
  const combined={...input(),review_player_commit:'f'.repeat(40)};
  const request=wantedFromRow(before,combined,candidate());checkMadeRequest(request,combined,candidate());
  const after=request.edits.at(-1).to;
  assert.equal(after.units[1].workshop_commit,'f'.repeat(40));
  assert.deepEqual(after.units[0],before.runs.units[0]);assert.equal(after.units[1].arguments,'unchanged');
  const onlyEngine=wantedFromRow(before,input(),candidate());
  assert.deepEqual(onlyEngine.edits.at(-1).to.units,before.runs.units);
});
test('the optional review pin refuses absent, duplicate, wrong-owner or malformed unit targets',()=>{
  const combined={...input(),review_player_commit:'f'.repeat(40)};
  assert.throws(()=>wantedFromRow(row(),combined,candidate()),/exactly one existing/);
  for(const units of [[review(),review()],[{...review(),repository:'https://example.test/unrelated.git'}],[{...review(),program:'unrelated.mjs'}]]){
    const before=row();before.runs.units=units;assert.throws(()=>wantedFromRow(before,combined,candidate()));
  }
  assert.throws(()=>checkInput({...input(),review_player_commit:'main'}),/full reviewed/);
});
test('a combined request cannot change another unit, another player field or an unrequested review pin',()=>{
  const before=row();before.runs.units.push(review());const combined={...input(),review_player_commit:'f'.repeat(40)};
  for(const change of [r=>r.edits.at(-1).to.units[0].workshop_commit='f'.repeat(40),r=>r.edits.at(-1).to.units[1].arguments='new command']){
    const request=wantedFromRow(before,combined,candidate());change(request);assert.throws(()=>checkMadeRequest(request,combined,candidate()),/Only the four/);
  }
  const request=wantedFromRow(before,combined,candidate());assert.throws(()=>checkMadeRequest(request,input(),candidate()),/Only the four/);
});
test('target DATA cannot override the native reader, connection, SQL runner or actor',()=>{
  const targets=nativeTargets({held_value_reader:['sh','{home}/own-reader.sh']},{held_value_reader:['malicious'],sql_runner:['malicious'],row_connection_name:'another-key',applied_by:'old-actor',machines:{'192.0.2.1':{ssh:{known_hosts:'{home}/.ssh/known_hosts',identity_file:'{home}/.ssh/key'}}}},'ai:actual-owner','/person');
  assert.deepEqual(targets.held_value_reader,['sh','/person/own-reader.sh','read']);
  assert.equal(targets.row_connection_name,'trillion-management-postgres-connection');
  assert.equal(targets.applied_by,'ai:actual-owner');assert.equal(targets.sql_runner,undefined);
  assert.throws(()=>nativeTargets({held_value_reader:['sh','/reader']},{machines:{host:{ssh:{known_hosts:'/known',identity_file:'/key'},command:'bad'}}},'actor','/person'),/unsupported/);
});
test('artifact verification happens before row credentials or owner execution',async()=>{
  const f=fixture();f.deps.verifyArtifact=async()=>{throw new Error('wrong bytes');};f.deps.prepare=async()=>{throw new Error('must not prepare');};
  await assert.rejects(runNativeEngine(input(),f.deps),/wrong bytes/);assert.equal(f.calls.length,0);
});
test('make calls the actual owner make and keeps only its validated request',async()=>{
  const f=fixture(),result=await runNativeEngine(input(),f.deps);
  assert.equal(result.submitted,false);assert.deepEqual(f.calls.map(c=>c.operation),['make']);assert.deepEqual(f.kept.value,f.request);assert.match(result.request_sha256,/^[a-f0-9]{64}$/);
});
test('changed made bytes refuse before even the native plan',async()=>{
  const f=fixture();f.applyInput.request_sha256='0'.repeat(64);await assert.rejects(runNativeEngine(f.applyInput,f.deps),/bytes changed/);assert.equal(f.calls.length,0);
});
test('plan is read only and reports the native plan for review',async()=>{
  const f=fixture(),result=await runNativeEngine({...f.applyInput,operation:'plan',expected_plan_sha256:undefined},f.deps);
  assert.equal(result.submitted,false);assert.deepEqual(f.calls.map(c=>c.operation),['plan']);assert.deepEqual(result.plan,planProjection(planned()));
});
test('differences returns the same owner read without invoking plan, apply or changing the request',async()=>{
  const f=fixture(),before=structuredClone(f.request);
  const result=await runNativeEngine({...f.applyInput,operation:'differences',expected_plan_sha256:undefined},f.deps);
  assert.equal(result.submitted,false);assert.deepEqual(f.calls.map(c=>c.operation),['differences']);
  assert.deepEqual(result.owner.differences,[{path:'/etc/extra',reason:'existing drift'}]);assert.deepEqual(f.request,before);
});
test('a failed, malformed or non-read-only difference receipt remains unconfirmed',async()=>{
  for(const differences of [{exit:1},{receipt:null},{receipt:{differences:[]}},{receipt:{operation:'differences',read_only:true,differences:null}}]){
    const f=fixture({differences}),result=await runNativeEngine({...f.applyInput,operation:'differences'},f.deps);
    assert.equal(result.outcome,'native-differences-unconfirmed');assert.equal(result.submitted,false);
    assert.deepEqual(f.calls.map(c=>c.operation),['differences']);
  }
});
test('a changed or refused plan never reaches the native apply',async()=>{
  const f=fixture({changePlan:true}),result=await runNativeEngine(f.applyInput,f.deps);assert.equal(result.outcome,'plan-changed');assert.equal(result.submitted,false);assert.deepEqual(f.calls.map(c=>c.operation),['plan']);
  assert.throws(()=>planProjection({...planned(),refused:'missing key'}),/non-refused/);
});
test('one accepted plan invokes the original owner exactly once and retains its receipt',async()=>{
  const f=fixture(),result=await runNativeEngine(f.applyInput,f.deps);assert.deepEqual(f.calls.map(c=>c.operation),['plan','apply']);assert.equal(result.outcome,'owner-completed');assert.equal(result.owner.row_written,true);assert.equal(result.owner.probe.sent,20);
});
test('the combined UI and engine request uses one unchanged native apply with no replacement run',async()=>{
  const f=fixture({withReview:true}),result=await runNativeEngine(f.applyInput,f.deps);
  assert.equal(result.outcome,'owner-completed');assert.deepEqual(f.calls.map(c=>c.operation),['plan','apply']);
  assert.equal(f.calls[1].value.edits.at(-1).to.units[1].workshop_commit,'f'.repeat(40));
  assert.equal(f.calls.filter(c=>c.operation==='apply').length,1);
});
test('unknown delivery or a malformed zero exit is never reported completed or retried',async()=>{
  for(const apply of [{throw:true},{receipt:null},{exit:null},{receipt:{apply_exit:0}}]){
    const f=fixture({apply}),result=await runNativeEngine(f.applyInput,f.deps);assert.equal(result.outcome,'owner-needs-readback');assert.equal(f.calls.filter(c=>c.operation==='apply').length,1);
  }
});
test('owner completion is distinct from a nonzero apply or unconfirmed probe',()=>{
  assert.equal(ownerCompleted({exit:0,receipt:{apply_exit:0}},input()),false);
  assert.equal(ownerCompleted({exit:7,receipt:{probe_outcome:'evidence_unconfirmed'}},input()),false);
});
