import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publishByFormat } from '../read-data/publish-by-format.mjs';

for (const graduationStrategy of ['MANUAL', 'SS_PERFORMANCE']) {
test(`an HTTP error after media_publish keeps the container for readback instead of automatic retry (${graduationStrategy})`,async()=>{
  let publishes=0;
  const reply=(status,data)=>({ok:status<400,status,text:async()=>JSON.stringify(data)});
  const send=async(url,init={})=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/media')) return reply(200,{id:'test-container'});
    if(path.endsWith('/media_publish')){publishes++;return reply(500,{error:{message:'The provider could not return the outcome.'}});}
    return reply(200,{status_code:'FINISHED'});
  };
  const result=await publishByFormat({format:'reel',settings:{trial_params:{graduation_strategy:graduationStrategy}},options:{auth:{accountId:'test-account',accessToken:'stand-in-token-not-real'}},media:[{url:'https://files.example.test/video.mp4',kind:'video'}],send,sleep:async()=>{}});
  assert.equal(result.state,'unknown');
  assert.equal(result.delivery.container_id,'test-container');
  assert.equal(publishes,1);
});
}
