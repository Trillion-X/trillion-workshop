// Actual draft, review, readiness and sender owners; SDK constructors and unused adapters are stubbed by the
// same isolated loader as trial-send-boundary. No record store, network, real credential or publication is used.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {draftAPost,approveAPost,publishAPostNow,checkAPost} from '../read-data/posts.mjs';
import {approvalValues,contentOf} from '../read-data/post-shape.mjs';
import {approvalValues as oldApprovalValues,contentOf as oldContentOf} from './fixtures/approval-shape-before-format.mjs';
import {register} from 'node:module';
register(new URL('./fixtures/trial-sdk-loader.mjs', import.meta.url));
const {sendAPost} = await import('../read-data/send-a-post.mjs');

const observations=[];
const ACCOUNT='instagram:synthetic-route-boundary';
const NOW=new Date('2026-12-12T23:00:00Z');
const CLOCK={now:()=>NOW};
const connection={id:'connection:'+encodeURIComponent(ACCOUNT),type:'connection',value:{connection_id:ACCOUNT,vendor:'instagram',plain:{ig_user_id:'synthetic-route-account'},held:['access_token']}};
function post(overrides={}){
  return {post_id:'post:route-boundary',status:'approved',caption:'Synthetic local route fixture.',caption_by_platform:{},settings_by_platform:{instagram:{share_to_feed:false}},destinations:[ACCOUNT],
    media:{identity:'synthetic-file',media_type:'video/mp4',byte_length:1000000,facts:{duration_seconds:15,width:1080,height:1920}},
    format_id:'format:ethos-short-form',scheduled_for:'2026-12-13T01:00:00.000Z',time_zone:'UTC',created_at:'2026-12-12T20:00:00.000Z',updated_at:'2026-12-12T21:00:00.000Z',
    approved_at:'2026-12-12T21:00:00.000Z',armed_at:'2026-12-12T21:00:00.000Z',...overrides};
}
const records=p=>[{id:p.post_id,type:'post',value:p},connection];
const keptPost=result=>result.keep?.find(row=>row.type==='post')?.value;

test('a draft preserves, shows and binds its explicit publishing route separately from the editorial format record',async()=>{
  const result=await draftAPost({caption:'Synthetic new route draft.',format:'reel',format_id:'format:ethos-short-form',destinations:[ACCOUNT],settings_by_platform:{instagram:{trial_params:{graduation_strategy:'MANUAL'}}},records:[connection]},CLOCK);
  const kept=keptPost(result);
  assert.equal(kept.format,'reel');assert.equal(result.post.format,'reel');assert.equal(result.post.approval_values.format,'reel');
  assert.equal(kept.format_id,'format:ethos-short-form');assert.equal(result.post.approval_values.format_id,'format:ethos-short-form');
  assert.equal(kept.approved_at,undefined);assert.equal(kept.armed_at,undefined);assert.equal(kept.status,'draft');
  observations.push({case:'explicit draft route',route:kept.format,editorial_format_id:kept.format_id,approval_route:result.post.approval_values.format});
});

test('redrafting preserves an explicit route, while changing the route clears approval through the existing draft owner',async()=>{
  const p=post({format:'story',status:'scheduled'}),before=JSON.stringify(p);
  const changedWords=await draftAPost({post_id:p.post_id,caption:'Changed fixture words.',records:records(p)},CLOCK);
  assert.equal(keptPost(changedWords).format,'story');assert.equal(keptPost(changedWords).format_id,p.format_id);
  const result=await draftAPost({post_id:p.post_id,format:'carousel',records:records(p)},CLOCK),kept=keptPost(result);
  assert.equal(kept.format,'carousel');assert.equal(kept.status,'draft');assert.equal(kept.approved_at,undefined);assert.equal(kept.armed_at,undefined);
  assert.equal(kept.scheduled_for,p.scheduled_for);assert.equal(kept.time_zone,p.time_zone);assert.deepEqual(kept.settings_by_platform,p.settings_by_platform);
  assert.notEqual(contentOf(p),contentOf(kept));assert.equal(JSON.stringify(p),before);
  const cleared=await draftAPost({post_id:p.post_id,format:null,records:records(p)},CLOCK);
  assert.equal(keptPost(cleared).format,undefined);assert.equal(keptPost(cleared).status,'draft');assert.equal(keptPost(cleared).approved_at,undefined);
  observations.push({case:'route-only change',before:p.format,after:kept.format,status:kept.status,scheduled_for:kept.scheduled_for,original_record_unchanged:JSON.stringify(p)===before});
});

test('missing and null routes retain the exact legacy serialized content and do not invalidate approved or scheduled posts',async()=>{
  for(const state of ['approved','scheduled'])for(const original of [undefined,null])for(const supplied of [undefined,null]){
    const p=post({status:state,...(original===undefined?{}:{format:original})});const before=JSON.stringify(p);
    assert.equal(contentOf(p),oldContentOf(p));assert.equal(contentOf({...p,format:null}),oldContentOf(p));
    const result=await draftAPost({post_id:p.post_id,...(supplied===undefined?{}:{format:supplied}),records:records(p)},CLOCK);
    assert.equal(result.keep,undefined);assert.equal(result.post.status,state);assert.equal(result.post.approved_at,p.approved_at);assert.equal(result.post.armed_at,p.armed_at);assert.equal(result.post.format,null);
    assert.equal(result.said,'Nothing changed in the post.');assert.equal(JSON.stringify(p),before);
  }
  observations.push({case:'legacy empty-route compatibility',combinations:8,old_content_serialization_identical:true,no_new_approval_or_arming:true});
});

test('repeating identical legacy media facts preserves approval while changed measured facts still redraft',async()=>{
  for(const state of ['approved','scheduled']){
    const p=post({status:state}),before=JSON.stringify(p);
    const same=await draftAPost({post_id:p.post_id,media_facts:structuredClone(p.media.facts),records:records(p)},CLOCK);
    assert.equal(same.keep,undefined);assert.equal(same.post.status,state);
    assert.equal(same.post.approved_at,p.approved_at);assert.equal(same.post.armed_at,p.armed_at);
    assert.equal(JSON.stringify(p),before);assert.equal(Object.hasOwn(same.post.media.facts,'aspect'),false);
    const changed=await draftAPost({post_id:p.post_id,media_facts:{...p.media.facts,width:720},records:records(p)},CLOCK);
    assert.equal(keptPost(changed).status,'draft');assert.equal(keptPost(changed).media.facts.width,720);
    assert.equal(keptPost(changed).approved_at,undefined);assert.equal(keptPost(changed).armed_at,undefined);
  }
});

test('old complete review snapshots still approve and queue only the generic route',async()=>{
  for(const route of [undefined,null]){
    const p=post({status:'draft',...(route===undefined?{}:{format:route})});delete p.approved_at;delete p.armed_at;
    const expected=oldApprovalValues(p);assert.equal(Object.hasOwn(expected,'format'),false);
    const approved=await approveAPost({post_id:p.post_id,expected_values:expected,records:records(p)},CLOCK);
    assert.equal(keptPost(approved).status,'approved');
    const queued=await publishAPostNow({post_id:p.post_id,expected_values:expected,records:records(keptPost(approved))},CLOCK);
    assert.equal(queued.status,'scheduled');assert.equal(keptPost(queued).scheduled_for,NOW.toISOString());
    const retried=await publishAPostNow({post_id:p.post_id,expected_values:expected,records:records(keptPost(queued))},CLOCK);
    assert.equal(retried.status,'scheduled');assert.equal(retried.keep,undefined);
  }
  observations.push({case:'legacy review/requeue compatibility',old_snapshot_fields:11,explicit_route_omitted:false,provider_calls:0});
});

test('a named route requires its exact review value and cannot reuse an old route-free snapshot',async()=>{
  const p=post({status:'draft',format:'story'});delete p.approved_at;delete p.armed_at;
  for(const expected of [oldApprovalValues(p),{...approvalValues(p),format:null},{...approvalValues(p),format:'carousel'}]){
    await assert.rejects(approveAPost({post_id:p.post_id,expected_values:expected,records:records(p)},CLOCK),/complete approval_values|post changed/);
  }
  const approved=await approveAPost({post_id:p.post_id,expected_values:approvalValues(p),records:records(p)},CLOCK);
  assert.equal(keptPost(approved).status,'approved');assert.equal(keptPost(approved).format,'story');
  const queued=post({status:'scheduled',format:'story',scheduled_for:'2026-12-12T22:00:00Z'});
  await assert.rejects(publishAPostNow({post_id:queued.post_id,expected_values:oldApprovalValues(queued),records:records(queued)},CLOCK),/complete approval_values/);
  const incomplete=oldApprovalValues(post());delete incomplete.caption;
  await assert.rejects(approveAPost({post_id:queued.post_id,expected_values:incomplete,records:records(post({status:'draft'}))},CLOCK),/complete approval_values/);
  observations.push({case:'named route approval binding',omitted_null_changed_routes_refused:true,exact_snapshot_accepted:true,route_free_retry_refused:true});
});

test('editorial format IDs never choose a mapped publishing route',async()=>{
  for(const editorial of ['format:ethos-short-form','reel','story','carousel']){
    const drafted=await draftAPost({caption:'Editorial format is separate.',format_id:editorial,destinations:[ACCOUNT],records:[connection]},CLOCK);
    assert.equal(keptPost(drafted).format_id,editorial);assert.equal(keptPost(drafted).format,undefined);assert.equal(drafted.post.format,null);
  }
  observations.push({case:'editorial IDs stay editorial',tested:['format:ethos-short-form','reel','story','carousel']});
});

function senderBoundary(){
  const counts={factory:0,publish:0,credential:0,media:0,relay:0,request:0,container:0};const captured=[];
  const options={...CLOCK,publishers:{instagram:()=>{counts.factory++;return {capture:request=>{counts.publish++;captured.push(request);return {outcomes:[{state:'published',post:{postId:'synthetic-generic-post'}}]};}};}},
    held:()=>{counts.credential++;return 'synthetic-not-a-real-credential';},fetchMedia:async()=>{counts.media++;assert.fail('Fixture route must not fetch local media.');},relayProxy:async()=>{counts.relay++;assert.fail('No relay in this fixture.');},
    send:async(url)=>{counts.request++;const path=new URL(url).pathname;if(path.endsWith('/media')||path.endsWith('/media_publish'))counts.container++;assert.match(path,/content_publishing_limit$/);return new Response(JSON.stringify({data:[{config:{quota_total:50,quota_duration:86400},quota_usage:0}]}),{status:200});}};
  return {counts,captured,options};
}

test('invalid explicit routes refuse drafting, readiness and sending before every provider boundary',async()=>{
  for(const route of ['', ' reel ', 'format:ethos-short-form', 'unknown', 1, true, {}, []]){
    await assert.rejects(draftAPost({caption:'Invalid route fixture.',format:route,records:[]},CLOCK),/format must name a publishing route/);
    const p=post({format:route,scheduled_for:'2026-12-12T22:00:00Z'}),rows=records(p),before=JSON.stringify(rows);
    const checked=await checkAPost({post_id:p.post_id,records:rows});assert.equal(checked.ready,false);assert.ok(checked.destinations[0].problems.some(item=>/format must name a publishing route/.test(item.said)));
    const b=senderBoundary();await assert.rejects(sendAPost({post_id:p.post_id,account_id:ACCOUNT,place:'instagram',media_url:'https://media.example.test/generic.mp4',records:rows},b.options),/format must name a publishing route/);
    assert.deepEqual(b.counts,{factory:0,publish:0,credential:0,media:0,relay:0,request:0,container:0});assert.equal(JSON.stringify(rows),before);
  }
  observations.push({case:'invalid routes held before provider boundary',tested_values:8,all_external_counters:0});
});

test('missing and null routes keep the actual generic sender path and original feed choice',async()=>{
  for(const route of [undefined,null]){
    const p=post({scheduled_for:'2026-12-12T22:00:00Z',...(route===undefined?{}:{format:route})}),rows=records(p),before=JSON.stringify(rows),b=senderBoundary();
    const result=await sendAPost({post_id:p.post_id,account_id:ACCOUNT,place:'instagram',media_url:'https://media.example.test/generic.mp4',records:rows},b.options);
    assert.equal(result.status,'posted');assert.equal(b.counts.publish,1);assert.equal(b.counts.container,0);assert.equal(b.captured[0].targets[0].options.share_to_feed,false);assert.equal(JSON.stringify(rows),before);
    observations.push({case:'generic sender compatibility',route:route??null,counters:b.counts,synthetic_sdk_publish:true,real_provider_calls:0});
  }
});

test('the original tool descriptor exposes the persisted route while preserving the editorial contract',()=>{
  const descriptor=JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json',import.meta.url)));
  const oldDraft=JSON.parse(readFileSync(new URL('./fixtures/draft-format-contract-before-change.json',import.meta.url)));
  const draft=descriptor.records.find(row=>row.payload.id==='tool:draft-a-post').payload;
  assert.deepEqual(draft.input_schema.properties.format.type,['string','null']);assert.equal(draft.record_model.kinds[0].guard_properties.format,'text');
  assert.deepEqual(draft.input_schema.properties.format_id,oldDraft.input_schema.properties.format_id);assert.equal(draft.record_model.kinds[0].guard_properties.format_id,'text');
  assert.match(draft.input_schema.properties.format.description,/separate from format_id/);
  observations.push({case:'original descriptor contract',publishing_route_type:['string','null'],editorial_schema_unchanged:true,keeper_guard_added:true});
});

