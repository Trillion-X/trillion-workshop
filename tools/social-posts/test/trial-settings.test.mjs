import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSettingsOf, publishByFormat } from '../read-data/publish-by-format.mjs';

const observations=[];
function request(settings, overrides={}) {
  return {format:'reel',settings,options:{auth:{accountId:'trial-fixture-account',accessToken:'synthetic-not-a-real-credential'}},
    media:[{url:'https://media.example.test/fixture.mp4',kind:'video'}],caption:'Synthetic trial transport fixture.',sleep:async()=>{},...overrides};
}
function boundary({losePublish=false}={}) {
  const calls=[];
  const send=async (url,init={})=>{
    const u=new URL(url);const body=init.body?JSON.parse(init.body):null;
    calls.push({path:u.pathname,method:init.method,body});
    if(u.pathname.endsWith('/media_publish')&&losePublish)throw new Error('Synthetic connection lost after dispatch.');
    const data=u.pathname.endsWith('/media_publish')?{id:'synthetic-post'}:u.pathname.endsWith('/media')?{id:'synthetic-container'}:{status_code:'FINISHED'};
    return new Response(JSON.stringify(data),{status:200});
  };
  return {calls,send};
}

test('explicit manual and automatic strategies reach the exact container unchanged',async()=>{
  for(const strategy of ['MANUAL','SS_PERFORMANCE'])for(const share of [false,true]){
    const settings={trial_params:{graduation_strategy:strategy},share_to_feed:share};const before=JSON.stringify(settings);const b=boundary();
    const result=await publishByFormat({...request(settings),send:b.send});
    assert.equal(result.state,'published');const body=b.calls.find(x=>x.path.endsWith('/media')).body;
    assert.deepEqual(body.trial_params,{graduation_strategy:strategy});assert.equal(body.share_to_feed,share);assert.equal(body.media_type,'REELS');
    assert.equal(JSON.stringify(settings),before);assert.equal(b.calls.filter(x=>x.path.endsWith('/media_publish')).length,1);
    observations.push({case:'explicit strategy and feed choice',strategy,share_to_feed:share,observed:body,network_calls:0});
  }
});

test('missing, malformed and unknown graduation configurations refuse before any request or credential access',async()=>{
  const invalid=[undefined,null,true,{},'MANUAL',{graduation_strategy:null},{graduation_strategy:'manual'},{graduation_strategy:'unknown'},{graduation_strategy:'MANUAL',extra:true}];
  for(const value of invalid){
    let reads=0,calls=0;const options={get auth(){reads++;throw new Error('Credential options must remain unread.');}};
    const settings=value===undefined?{}:{trial_params:value};const result=await publishByFormat({...request(settings),options,send:async()=>{calls++;throw new Error('No send permitted.');}});
    assert.equal(result.state,'failed');assert.equal(result.code,'invalid_input');assert.equal(result.retryDisposition.kind,'never');assert.match(result.message,/graduation_strategy/);
    assert.equal(reads,0);assert.equal(calls,0);observations.push({case:'invalid strategy refused',value:value??null,credential_reads:reads,request_calls:calls});
  }
});

test('an explicit feed choice is validated instead of silently changed',async()=>{
  for(const share of [null,'false',1]){
    const b=boundary();const result=await publishByFormat({...request({trial_params:{graduation_strategy:'MANUAL'},share_to_feed:share}),send:b.send});
    assert.equal(result.code,'invalid_input');assert.match(result.message,/share_to_feed must be boolean/);assert.equal(b.calls.length,0);
  }
});

test('unsupported or absent mapped routes refuse trial settings rather than dropping them',async()=>{
  for(const format of ['story','carousel',undefined,'editorial-format-record']){
    const resolved=formatSettingsOf(format,{trial_params:{graduation_strategy:'MANUAL'}});
    assert.equal(resolved.problems.length,1);assert.deepEqual(resolved.body,{});
  }
  assert.deepEqual(formatSettingsOf(undefined,{}),{body:{},problems:[]});
});

test('a story without trial settings keeps the existing request shape',async()=>{
  const b=boundary();const result=await publishByFormat({...request({}, {format:'story',media:[{url:'https://media.example.test/fixture.jpg',kind:'image'}]}),send:b.send});
  assert.equal(result.state,'published');const body=b.calls.find(x=>x.path.endsWith('/media')).body;
  assert.equal(body.media_type,'STORIES');assert.equal(Object.hasOwn(body,'trial_params'),false);
});

test('a lost publication response retains the exact container and unknown outcome',async()=>{
  const b=boundary({losePublish:true});const result=await publishByFormat({...request({trial_params:{graduation_strategy:'MANUAL'}}),send:b.send});
  assert.equal(result.state,'unknown');assert.equal(result.delivery.container_id,'synthetic-container');assert.equal(b.calls.filter(x=>x.path.endsWith('/media_publish')).length,1);
  observations.push({case:'lost response remains unknown',result,request_count:b.calls.length,network_calls:0});
});

