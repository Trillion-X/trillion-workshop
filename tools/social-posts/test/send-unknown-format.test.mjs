import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendAPost } from '../read-data/send-a-post.mjs';
import settings from '../read-data/posts.json' with { type: 'json' };

test('an unknown format publication remains blocked before any connection or provider is used', async () => {
  const account='test-account:unknown-publication';
  const post={
    post_id:'post:test-unknown-publication',status:'partial',caption:'Synthetic isolated test only',
    approved_at:'2026-01-01T00:00:00Z',armed_at:'2026-01-01T00:00:00Z',
    scheduled_for:'2026-01-01T00:00:00Z',destinations:[account],
    deliveries:{[account]:{status:settings.outcome_states.unknown,delivery_ref:{container_id:'test-container'},attempt:0}}
  };
  assert.equal(settings.outcome_states.unknown,'not known');
  assert.equal(settings.resend_states.includes('not known'),false);
  let providerCalls=0;
  const forbidden=async()=>{providerCalls++;throw new Error('A provider must not be contacted for an unknown outcome.');};
  const input={post_id:post.post_id,account_id:account,place:'instagram',armed_at:post.armed_at,records:[{id:post.post_id,type:'post',value:post}]};
  for(let attempt=0;attempt<2;attempt++) {
    const answer=await sendAPost(input,{send:forbidden,fetchMedia:forbidden,held:()=>{throw new Error('No held credential may be read.');}});
    assert.equal(answer.status,'partial');
    assert.equal(answer.post.destinations[0].status,'not known');
    assert.match(answer.said,/not known/);
    assert.equal(answer.keep,undefined);
  }
  assert.equal(providerCalls,0);
});
