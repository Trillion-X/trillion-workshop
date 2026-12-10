// tools/social-posts: a place whose row says where its publishing limit is read (post-places.json publishing_limit) is asked
// before anything is sent. With no posts left in its window the destination waits with the reason and the post stays
// queued; with posts left, or when the read answers no count, the send goes on as before (the place still enforces its own
// limit). Dec 10 2026: the sender never read Instagram's content_publishing_limit (50 a day for a connected account).
import test from 'node:test';
import assert from 'node:assert/strict';
import { RELAYED, sendAPost } from '../read-data/send-a-post.mjs';

const ACCOUNT = 'service_connection:instagram:limit-fixture';
const HELD = 'fixture-held-value';
const limitAnswer = used => ({ data: [{ config: { quota_total: 50, quota_duration: 86400 }, quota_usage: used }] });

function graph(limit) {
  const sent = [];
  return { sent, send: async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    sent.push({ url: String(url), method: init.method, body });
    if (new URL(String(url)).pathname.endsWith('/content_publishing_limit')) return limit();
    return new Response(JSON.stringify({ id: `fixture-${sent.length}`, status_code: 'FINISHED' }), { status: 200 });
  } };
}

const records = plain => {
  const value = {
    post_id: 'post:limit-fixture', status: 'approved', approved_at: '2026-12-10T00:00:00Z', destinations: [ACCOUNT],
    caption: 'Fixture caption', format: 'reel', media: { identity: 'fixture-video', media_type: 'video/mp4' },
  };
  return [
    { id: value.post_id, type: 'post', value },
    { id: `connection:${encodeURIComponent(ACCOUNT)}`, type: 'connection', value: { connection_id: ACCOUNT, vendor: 'instagram', plain, held: ['access_token'] } },
  ];
};

const send = (stand, extra = {}) => sendAPost({ post_id: 'post:limit-fixture', account_id: ACCOUNT, place: extra.place ?? 'instagram',
  records: records(extra.plain ?? { ig_user_id: 'fixture-account' }), media_url: 'https://example.test/reel.mp4' },
{ send: stand.send, held: () => HELD, fetchMedia: () => assert.fail('No media fetch is needed.'), ...(extra.relayProxy ? { relayProxy: extra.relayProxy } : {}) });

const mine = result => result.post.destinations.find(item => item.account_id === ACCOUNT);

test('with no posts left in its window the destination waits with the reason, nothing is posted, and the post stays queued', async () => {
  const stand = graph(() => new Response(JSON.stringify(limitAnswer(50)), { status: 200 }));
  const result = await send(stand);
  assert.equal(stand.sent.length, 1, 'only the limit was read');
  const read = new URL(stand.sent[0].url);
  assert.equal(read.hostname, 'graph.instagram.com');
  assert.equal(read.pathname, '/v23.0/me/content_publishing_limit');
  assert.equal(read.searchParams.get('fields'), 'config,quota_usage');
  assert.equal(read.searchParams.get('access_token'), HELD, 'the held value goes only in the request to the place host');
  assert.equal(mine(result).status, 'waiting', result.said);
  assert.match(result.said, /used all 50 posts it takes in 24 hours/);
  assert.equal(result.status, 'scheduled', 'the post stays queued');
  assert.ok(!JSON.stringify(result).includes(HELD), 'the held value is in no record');
});

test('with posts left the reel is sent after the read', async () => {
  const stand = graph(() => new Response(JSON.stringify(limitAnswer(3)), { status: 200 }));
  const result = await send(stand);
  assert.equal(result.status, 'posted', result.said);
  assert.ok(new URL(stand.sent[0].url).pathname.endsWith('/content_publishing_limit'), 'the limit is read first');
  assert.ok(stand.sent.some(call => new URL(call.url).pathname.endsWith('/media')), 'the container was made');
});

test('a limit read that fails or answers no count does not hold the post: the place enforces its own limit', async () => {
  for (const reply of [() => new Response('{"error":{"message":"down"}}', { status: 500 }), () => new Response('{"data":[]}', { status: 200 }), () => new Response('not json', { status: 200 })]) {
    const stand = graph(reply);
    const result = await send(stand);
    assert.equal(result.status, 'posted', result.said);
  }
});

test('through the account relay the limit is read with the relay sign-in and no account stand-in leaves', async () => {
  const asked = [];
  const relayProxy = async (request, accountId, userId) => {
    asked.push({ request, accountId, userId });
    return { status: 200, data: limitAnswer(50) };
  };
  const result = await send({ send: () => assert.fail('A relayed send reaches only the relay.') }, {
    place: 'instagram@composio', relayProxy,
    plain: { ig_user_id: 'fixture-account', relay: 'relay:composio', relay_account_id: 'ca_fixture', relay_user_id: 'fixture-user' },
  });
  assert.equal(asked.length, 1, 'only the limit was read');
  const endpoint = new URL(asked[0].request.endpoint);
  assert.equal(endpoint.pathname, '/v23.0/me/content_publishing_limit');
  assert.equal(endpoint.searchParams.get('access_token'), null, 'the relay holds the sign-in');
  assert.deepEqual([asked[0].accountId, asked[0].userId], ['ca_fixture', 'fixture-user']);
  assert.ok(!JSON.stringify(asked).includes(RELAYED));
  assert.equal(mine(result).status, 'waiting', result.said);
});
