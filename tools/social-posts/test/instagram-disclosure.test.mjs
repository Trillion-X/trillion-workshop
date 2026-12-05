import test from 'node:test';
import assert from 'node:assert/strict';
import places from '../read-data/post-places.json' with { type: 'json' };
import { injectingSend, relaySend, RELAYED, sendAPost } from '../read-data/send-a-post.mjs';

const rowFor = id => places.places.find(row => row.id === id);
const graph = () => {
  const sent = [];
  return { sent, send: async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    sent.push({ url: String(url), method: init.method, body });
    return new Response(JSON.stringify({ id: `fixture-${sent.length}`, status_code: 'FINISHED' }), { status: 200 });
  } };
};

test('both Instagram login rows disclose on a media container and preserve excluded child requests', async () => {
  for (const id of ['post-place:instagram', 'post-place:instagram-facebook']) {
    const disclosure = rowFor(id).synthetic_disclosure;
    assert.equal(disclosure.setting, 'is_ai_generated');
    assert.equal(disclosure.value, true);
    assert.equal(disclosure.the_sender_sets_it, true);
    const seen = { count: 0 }, calls = [];
    const send = injectingSend(async (url, init) => { calls.push({ url, init }); return new Response('{}'); }, disclosure.sent_in, true, seen);
    const url = 'https://graph.instagram.com/v25.0/fixture/media';
    const child = { method: 'POST', body: '{ "is_carousel_item": true, "image_url": "https://example.test/child.jpg" }' };
    await send(url, child);
    await send(url, { method: 'POST', body: '{"is_carousel_item":"true"}' });
    assert.strictEqual(calls[0].init, child);
    assert.equal(seen.count, 0);
    await send(url, { method: 'POST', body: '{"media_type":"CAROUSEL","children":"fixture-a,fixture-b"}' });
    await send(url, { method: 'POST', body: '{"media_type":"REELS","video_url":"https://example.test/reel.mp4"}' });
    await send(url + '_publish', { method: 'POST', body: '{"creation_id":"fixture"}' });
    await send(url, { method: 'GET' });
    assert.equal(seen.count, 2);
    assert.equal(JSON.parse(calls[2].init.body).is_ai_generated, true);
    assert.equal(JSON.parse(calls[3].init.body).is_ai_generated, true);
    assert.deepEqual(JSON.parse(calls[4].init.body), { creation_id: 'fixture' });
    assert.equal(calls[5].init.body, undefined);
  }
});

async function publish(format, disclose) {
  const account = 'service_connection:instagram:disclosure-fixture';
  const value = {
    post_id: 'post:disclosure-fixture', status: 'approved', approved_at: '2026-12-01T00:00:00Z',
    destinations: [account], caption: 'Fixture caption', format,
    media: { identity: 'fixture-video', media_type: 'video/mp4' },
    settings_by_platform: { instagram: disclose === undefined ? {} : { is_ai_generated: disclose } },
  };
  const records = [
    { id: value.post_id, type: 'post', value },
    { id: `connection:${encodeURIComponent(account)}`, type: 'connection', value: {
      connection_id: account, vendor: 'instagram', plain: { ig_user_id: 'fixture-account' }, held: ['access_token'],
    } },
  ];
  const stand = graph();
  const result = await sendAPost({ post_id: value.post_id, account_id: account, place: 'instagram', records,
    media_url: 'https://example.test/reel.mp4', media_urls: [
      { url: 'https://example.test/a.jpg', kind: 'image' }, { url: 'https://example.test/b.mp4', kind: 'video' },
    ] }, { send: stand.send, held: () => 'fixture-held-value', fetchMedia: () => assert.fail('No media fetch is needed.') });
  assert.equal(result.status, 'posted', result.said);
  return stand.sent;
}

test('the actual sender carries a requested label through the reel route and leaves an unrequested label absent', async () => {
  const disclosed = await publish('reel', true);
  const containers = disclosed.filter(call => new URL(call.url).pathname.endsWith('/media'));
  assert.equal(containers.length, 1);
  assert.equal(containers[0].body.is_ai_generated, true);
  assert.equal(containers[0].body.media_type, 'REELS');
  assert.ok(disclosed.filter(call => new URL(call.url).pathname.endsWith('/media_publish')).every(call => !Object.hasOwn(call.body, 'is_ai_generated')));
  const unchanged = await publish('reel', undefined);
  assert.ok(unchanged.every(call => !call.body || !Object.hasOwn(call.body, 'is_ai_generated')));
});

test('the actual carousel sender labels only the published parent after both child containers finish', async () => {
  const sent = await publish('carousel', true);
  const containers = sent.filter(call => new URL(call.url).pathname.endsWith('/media'));
  assert.equal(containers.length, 3);
  for (const child of containers.slice(0, 2)) {
    assert.equal(child.body.is_carousel_item, true);
    assert.equal(Object.hasOwn(child.body, 'is_ai_generated'), false);
  }
  assert.equal(containers[2].body.media_type, 'CAROUSEL');
  assert.equal(containers[2].body.is_ai_generated, true);
});

test('the account relay receives the disclosure on the real container body without receiving an account stand-in', async () => {
  const place = rowFor('post-place:instagram');
  const relay = places.relays.find(row => row.reaches.includes('instagram'));
  const calls = [];
  const proxied = relaySend({ relay, hosts: place.hosts, connection: { plain: { relay_account_id: 'fixture-account', relay_user_id: 'fixture-user' } },
    proxy: async (...args) => { calls.push(args); return { status: 200, data: { id: 'fixture' } }; },
    send: () => assert.fail('The request must stay on the existing relay road.') });
  const count = { count: 0 };
  const send = injectingSend(proxied, place.synthetic_disclosure.sent_in, true, count);
  await send(`https://graph.instagram.com/v25.0/fixture/media?access_token=${RELAYED}`, {
    method: 'POST', headers: { authorization: `Bearer ${RELAYED}` }, body: '{"media_type":"REELS"}',
  });
  assert.equal(count.count, 1);
  assert.deepEqual(calls[0][0].body, { media_type: 'REELS', is_ai_generated: true });
  assert.deepEqual(calls[0].slice(1), ['fixture-account', 'fixture-user']);
  assert.ok(!JSON.stringify(calls).includes(RELAYED));
});
