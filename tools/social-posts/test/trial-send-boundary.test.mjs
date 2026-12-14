// Real sender, checker, approval projection and format request builder. The loader replaces only SDK/adaptor
// constructors unused by the mapped Graph route. It is a local integration test, not pinned-SDK or provider proof.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {register} from 'node:module';
register(new URL('./fixtures/trial-sdk-loader.mjs', import.meta.url));
const {sendAPost} = await import('../read-data/send-a-post.mjs');
import {checkAPost,setAPostToGoAtItsTime} from '../read-data/posts.mjs';
import {approvalValues} from '../read-data/post-shape.mjs';

const observations=[];
const ACCOUNT='instagram:synthetic-trial-boundary';
function fixture(strategy,{future=false,canSend=true,earlierStatus,share=false}={}){
  const now=new Date();const approved=new Date(now.getTime()-120000).toISOString();
  const post={post_id:'post:trial-boundary',status:future?'scheduled':'approved',format:'reel',caption:'Synthetic local configuration fixture.',destinations:[ACCOUNT],approved_at:approved,armed_at:approved,
    scheduled_for:new Date(now.getTime()+(future?3600000:-60000)).toISOString(),
    media:{identity:'synthetic-media',media_type:'video/mp4',byte_length:1000000,facts:{duration_seconds:15,width:1080,height:1920}},
    settings_by_platform:{instagram:{...(strategy===undefined?{}:{trial_params:{graduation_strategy:strategy}}),share_to_feed:share}},
    ...(earlierStatus?{deliveries:{[ACCOUNT]:{platform:'instagram',status:earlierStatus}}}:{})};
  return {post_id:post.post_id,account_id:ACCOUNT,place:'instagram',...(future?{armed_at:post.armed_at}:{}),media_url:'https://media.example.test/fixture.mp4',records:[
    {id:post.post_id,type:'post',value:post},
    {id:'connection:'+encodeURIComponent(ACCOUNT),type:'connection',value:{connection_id:ACCOUNT,vendor:'instagram',plain:{ig_user_id:'synthetic-account'},held:['access_token'],can_send:canSend}},
  ]};
}
function boundary(){
  const counts={factory:0,requests:0,credential_reads:0,media_reads:0,relay_calls:0};const calls=[];
  const options={publishers:{instagram:()=>{counts.factory++;return {capture:()=>assert.fail('Mapped trial route must not fall back to SDK publish.')}}},
    held:()=>{counts.credential_reads++;return 'synthetic-no-real-credential';},fetchMedia:async()=>{counts.media_reads++;assert.fail('Mapped format does not fetch media locally.');},relayProxy:async()=>{counts.relay_calls++;assert.fail('This fixture is direct Graph, not a relay.');},
    send:async(url,init={})=>{counts.requests++;const u=new URL(url);assert.equal(u.hostname,'graph.instagram.com');const body=init.body?JSON.parse(init.body):null;calls.push({path:u.pathname,method:init.method,body});
      const data=u.pathname.endsWith('/content_publishing_limit')?{data:[{config:{quota_total:50,quota_duration:86400},quota_usage:0}]}:
        u.pathname.endsWith('/media_publish')?{id:'synthetic-post'}:u.pathname.endsWith('/media')?{id:'synthetic-container'}:{status_code:'FINISHED'};
      return new Response(JSON.stringify(data),{status:200});}};
  return {counts,calls,options};
}
async function unchanged(input,work){const before=JSON.stringify(input),approval=approvalValues(input.records[0].value);try{return await work();}finally{assert.equal(JSON.stringify(input),before);assert.deepEqual(approvalValues(input.records[0].value),approval);}}

test('missing graduation is a shared check/schedule/send configuration hold before any external boundary',async()=>{
  const input=fixture(undefined,{future:true});input.records[0].value.status='approved';delete input.armed_at;
  const checked=await checkAPost(input);assert.equal(checked.ready,false);assert.ok(checked.destinations[0].problems.some(p=>/graduation_strategy/.test(p.said)));
  const scheduled=await setAPostToGoAtItsTime(input);assert.equal(scheduled.keep,undefined);assert.equal(scheduled.status,'approved');
  const b=boundary();await assert.rejects(unchanged(input,()=>sendAPost(input,b.options)),/graduation_strategy/);
  assert.deepEqual(b.counts,{factory:0,requests:0,credential_reads:0,media_reads:0,relay_calls:0});observations.push({case:'missing strategy',counts:b.counts,checked_ready:checked.ready});
});

test('the outer sender transports both explicit strategies and feed intent from the approved post',async()=>{
  for(const strategy of ['MANUAL','SS_PERFORMANCE']){
    const input=fixture(strategy);const checked=await checkAPost(input);assert.equal(checked.ready,true,checked.said);
    const b=boundary();const answer=await unchanged(input,()=>sendAPost(input,b.options));
    assert.equal(answer.status,'posted');const body=b.calls.find(x=>x.path.endsWith('/media')).body;
    assert.deepEqual(body.trial_params,{graduation_strategy:strategy});assert.equal(body.share_to_feed,false);
    assert.equal(b.calls.filter(x=>x.path.endsWith('/media_publish')).length,1);assert.equal(b.counts.relay_calls,0);assert.equal(b.counts.media_reads,0);
    observations.push({case:'approved settings transport',strategy,body,counts:b.counts,real_provider_network_calls:0});
  }
});

test('valid manual and automatic future posts keep their original local schedule',async()=>{
  for(const strategy of ['MANUAL','SS_PERFORMANCE']){
    const input=fixture(strategy,{future:true});const b=boundary();const answer=await unchanged(input,()=>sendAPost(input,b.options));
    assert.equal(answer.status,'scheduled');assert.equal(answer.keep,undefined);assert.match(answer.said,/time has not come/);assert.equal(b.counts.requests,0);assert.equal(b.counts.factory,0);
  }
});

test('explicit account holds and uncertain prior outcomes remain fenced',async()=>{
  const disabled=fixture('MANUAL',{canSend:false}),bd=boundary();await assert.rejects(unchanged(disabled,()=>sendAPost(disabled,bd.options)),/Posting is disabled/);assert.equal(bd.counts.factory,0);assert.equal(bd.counts.requests,0);
  const uncertain=fixture('SS_PERFORMANCE',{earlierStatus:'not known'}),bu=boundary();const answer=await unchanged(uncertain,()=>sendAPost(uncertain,bu.options));assert.equal(answer.keep,undefined);assert.equal(bu.counts.factory,0);assert.equal(bu.counts.requests,0);
});

test('trial intent alone does not select a graduation strategy',async()=>{
  const input=fixture(undefined);input.records[0].value.trial_reels=true;const b=boundary();assert.equal((await checkAPost(input)).ready,false);await assert.rejects(sendAPost(input,b.options),/graduation_strategy/);assert.equal(b.counts.requests,0);
});

