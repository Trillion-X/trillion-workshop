import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { alternateProviderReview, restoredProviderReview, providerReviewCredit, parkedOnlyByLimits, releaseHeld } from '../harness/take-open-work.mjs';
import { executionAllowance } from '../harness/task-execution-budget.mjs';
import shared from '../harness/take-open-work.json' with { type: 'json' };

const OLD='2026-12-04T08:00:00.000Z', TAKEN='2026-12-04T09:00:00.000Z';
const ENDED='2026-12-04T09:01:00.000Z', RESET='2026-12-04T10:00:00.000Z', NOW='2026-12-04T11:00:00.000Z';
const ME='ai:take-open-work-fixture', ID='record:calendar-task:same-reviewed-original';
function fixture() {
  const settings={...shared,tasks_store:'fixture-store',use_ai:'codex',ai_order:['codex','claude'],
    ais:shared.ais.map(row=>({...row,command:['node']})),resting:{},
    tasks:{...shared.tasks,recovery_after_seconds:0}};
  const task={id:ID,handoff_id:ID,state:'blocked',status:'Waiting',title:'Finish the same outcome',description:'Preserve all effects.',
    outcome:'The existing consumer works',priority:'urgent',assignees:[ME],sent_by:'person:original-giver',sent_at:OLD,
    source:{kind:'user-conversation',ref:'chat:original-instructions'},taken_by:ME,taken_at:OLD,
    take_request:{key:'old:take:'+ID,taken_at:OLD},continuation:{owner:ME,action:settings.tasks.review_action,after:OLD,reason:'Original service failure.'}};
  const contract=Object.fromEntries(settings.tasks.revision_fields.map(field=>[field,field==='priority'?4:task[field]??null]));
  const original={handoff_id:ID,agent_id:ME,request_key:'old',taken_at:OLD,ended_at:OLD,released_at:OLD,
    ai_id:'codex',rests_as:'codex',pid:2_000_000_000,executor_starts:3,code:1,job_contract:contract};
  const review=alternateProviderReview(task,original,[],settings,NOW).review;
  assert.ok(review);
  const provider_outputs=[{path:'/fixture/current-log',from:0,device:'1',inode:'2'}];
  const failure={kind:'usage_limit',ai_id:'claude',rests_as:'claude',at:ENDED,reset_at:RESET,until:RESET,
    output_identity:makeHashCodeHexFromBytes(Buffer.from(JSON.stringify(provider_outputs))),said:"You've hit your limit; resets 10am (UTC)"};
  const record={...original,request_key:'reviewed-attempt',taken_at:TAKEN,ended_at:ENDED,released_at:ENDED,
    ai_id:'claude',rests_as:'claude',executor_starts:4,execution_ceiling:4,provider_outputs,
    provider_review:review,provider_failure:failure,provider_failure_applied:true,not_a_task_attempt:true,limit_hit:true,parked:true};
  Object.assign(record,executionAllowance(record,settings,'provider-refusal'));
  Object.assign(task,{taken_at:TAKEN,take_request:{key:record.request_key+':take:'+ID,taken_at:TAKEN},continuation_reviews:[review]});
  return {task,record,settings,review,choose:(t=task,r=record,s=settings,at=NOW,ready=()=>true,proof=null)=>restoredProviderReview(t,r,s,at,ready,proof)};
}

test('an elapsed exact quota keeps the same reviewed provider and spends one new finite allowance without lowering actual starts',()=>{
  const f=fixture(), before=structuredClone(f.record), next=f.choose().review;
  assert.equal(next.ai_id,'claude'); assert.equal(next.executor_starts_before,4); assert.equal(next.executor_ceiling,5);
  assert.notEqual(next.id,f.review.id); assert.equal(next.restored_after.review_id,f.review.id);
  assert.equal(next.restored_after.allowance_id,f.record.execution_allowances[0].id);
  assert.deepEqual(f.record,before);
  const kept={...f.task,continuation_reviews:[f.review,next]};
  assert.deepEqual(providerReviewCredit(kept,f.record,f.settings),next);
  const newReceipt={...f.record,request_key:'restored-take',taken_at:NOW,pid:undefined,provider_review:next};
  assert.deepEqual(providerReviewCredit(kept,newReceipt,f.settings),next);
  assert.equal(providerReviewCredit(kept,{...newReceipt,pid:2_000_000_001,executor_starts:5,not_a_task_attempt:false},f.settings),null);
});

test('a quota reset cannot substitute the primary provider or run before the named reset and current cooldown',()=>{
  const f=fixture();
  assert.equal(f.choose(undefined,undefined,undefined,ENDED).review,null);
  assert.equal(f.choose(undefined,undefined,{...f.settings,resting:{claude:'2026-12-05T10:00:00.000Z'}}).review,null);
  assert.equal(f.choose(undefined,undefined,{...f.settings,ai_order:['codex']}).review,null);
  assert.equal(f.choose(undefined,undefined,undefined,NOW,()=>false).review,null);
  const review=alternateProviderReview(f.task,f.record,[],f.settings,NOW).review;
  assert.equal(review.ai_id,'claude'); assert.equal(review.executor_starts_before,4);
});

test('generic service errors, legacy guessed boundaries, login refusal and duplicate allowances do not buy a restored review',()=>{
  const f=fixture();
  assert.equal(f.choose(undefined,{...f.record,provider_failure:{kind:'service_error'}}),null);
  for(const change of [
    {provider_outputs:undefined}, {provider_failure_applied:false},
    {provider_failure:{...f.record.provider_failure,reset_at:null}},
    {provider_failure:{...f.record.provider_failure,kind:'login_refused'}},
    {provider_failure:{...f.record.provider_failure,ai_id:'codex'}},
    {provider_failure:{...f.record.provider_failure,output_identity:'1f:'+'0'.repeat(64)}},
    {execution_allowances:[]}, {execution_allowances:[...f.record.execution_allowances,...f.record.execution_allowances]},
    {execution_ceiling:6}, {executor_starts:3}
  ]) assert.equal(f.choose(undefined,{...f.record,...change})?.review??null,null,JSON.stringify(change));
  assert.equal(parkedOnlyByLimits(f.record,[f.record]),false);
});

test('current claim, original contract, explicit stops and unresolved result or process evidence still dominate quota availability',t=>{
  const f=fixture(), folder=mkdtempSync(join(tmpdir(),'reviewed-quota-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true})); const result=join(folder,'kept-result');writeFileSync(result,'{}');
  for(const change of [{status:'Done'},{user_stop:true},{user_stop:{resume_only_on_new_explicit_user_instruction:true}},
    {continuation:{...f.task.continuation,cancelled:true}}, {continuation:{...f.task.continuation,owner:'person:external'}},
    {taken_by:'ai:other'},{taken_at:NOW},{description:'A different original'}, {assignees:['ai:other']}])
    assert.equal(f.choose({...f.task,...change}).review,null,JSON.stringify(change));
  for(const change of [{pid:process.pid},{pid:undefined},{answer_pending:true},{result_file:result},
    {native_delivery:{needs_review:true}},{native_parent_previous_delivery:{pending:true}}])
    assert.equal(f.choose(undefined,{...f.record,...change}).review,null,JSON.stringify(change));
});

test('native repair restoration requires the exact still-current parent condition and preserves its consumed-answer context',()=>{
  const f=fixture(), native_parent={task:ID,run:'/fixture/original',answer_identity:'1f:'+'a'.repeat(64)};
  f.review={...f.review,kind:'native-parent-repair',condition_identity:'original-failure',native_parent};
  f.task.continuation_reviews=[f.review]; f.record.provider_review=f.review;
  const proof={admitted:true,condition_identity:'original-failure',native_parent};
  assert.equal(f.choose(undefined,undefined,undefined,NOW,()=>true,null).review,null);
  assert.equal(f.choose(undefined,undefined,undefined,NOW,()=>true,{...proof,condition_identity:'changed'}).review,null);
  const next=f.choose(undefined,undefined,undefined,NOW,()=>true,proof).review;
  assert.equal(next.kind,'native-parent-repair'); assert.deepEqual(next.native_parent,native_parent);
  assert.equal(next.executor_starts_before,4); assert.equal(next.ai_id,'claude');
});

test('the ended reviewed quota is canonically parked even while its single logical allowance remains',async t=>{
  const f=fixture(), calls=[], folder=mkdtempSync(join(tmpdir(),'reviewed-quota-release-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const call=Object.assign(async(path,body)=>{
    calls.push({path,body});
    if(path==='/handoffs/read')return {handoff:{state:'taken',taken_by:ME,taken_at:TAKEN}};
    if(path==='/handoffs/release')return {moved:true};
    throw new Error(path);
  },{tasks:true});
  assert.equal(await releaseHeld(call,{...f.settings,state_folder:folder},f.record),true);
  assert.equal(calls.at(-1).body.park,true);assert.equal(calls.at(-1).body.taken_at,TAKEN);
});
