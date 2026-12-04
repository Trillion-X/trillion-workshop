import test from 'node:test';
import assert from 'node:assert/strict';
import { draftAPost, approveAPost, publishAPostNow } from '../read-data/posts.mjs';
import { sendAPost, injectingSend } from '../read-data/send-a-post.mjs';
import { readyFor } from '../read-data/post-ready.mjs';
import places from '../read-data/post-places.json' with { type: 'json' };
import bootstrap from '../records/post-place-records.json' with { type: 'json' };
import settings from '../read-data/posts.json' with { type: 'json' };

const MEDIA = { identity: 'made-up-video', media_type: 'video/mp4', byte_length: 1000 };
const COVER = 'https://files.example.test/reviewed-cover.jpg';
const VIDEO = 'https://files.example.test/recorded-video.mp4';
const TRIAL = { graduation_strategy: 'SS_PERFORMANCE' };
const CHOSEN = { trial_params: TRIAL, cover_url: COVER };
const record = (vendor = 'instagram', relay = false) => {
  const account = `service_connection:${vendor}:sample`;
  return { id: `connection:${encodeURIComponent(account)}`, type: 'connection', value: {
    connection_id: account, vendor,
    plain: { ig_user_id: '1000000002', ...(relay ? { relay: 'relay:composio', relay_account_id: 'made-up-relay-account' } : {}) },
    held: relay ? [] : [vendor === 'instagram-facebook' ? 'page_access_token' : 'access_token'],
  } };
};
const keep = (records, answer) => [...records.filter(row => !answer.keep?.some(next => next.id === row.id)), ...(answer.keep ?? [])];
const response = () => new Response(JSON.stringify({ id: '17890000000000001', status_code: 'FINISHED' }), { status: 200, headers: { 'content-type': 'application/json' } });

async function prepared({ chosen = CHOSEN, vendor = 'instagram', relay = false, media = MEDIA } = {}) {
  const connection = record(vendor, relay);
  const account = connection.value.connection_id;
  let records = [connection];
  const draft = await draftAPost({ records, caption: 'A recorded lesson.', media, media_facts: { width: 1920, height: 1080, duration_seconds: 300 }, destinations: [account], settings_by_platform: { instagram: chosen } });
  records = keep(records, draft);
  assert.deepEqual(draft.post.approval_values.settings_by_platform, { instagram: chosen });
  assert.equal(records.find(row => row.type === 'post').value.format, undefined, 'the normal draft does not invent a legacy format');
  const approved = await approveAPost({ records, post_id: draft.post.post_id, expected_values: draft.post.approval_values });
  records = keep(records, approved);
  return { records, account, draft, approved, vendor, relay };
}

for (const route of [{ vendor: 'instagram', relay: false }, { vendor: 'instagram-facebook', relay: false }, { vendor: 'instagram', relay: true }]) {
  test(`draft, approval and ${route.vendor}${route.relay ? ' relay' : ' direct'} send retain the approved trial and cover`, async () => {
    const state = await prepared(route);
    const queued = await publishAPostNow({ records: state.records, post_id: state.draft.post.post_id, expected_values: state.approved.post.approval_values });
    const records = keep(state.records, queued);
    const sent = [];
    const options = {
      held: () => 'made-up-account-token',
      send: async (url, init) => { assert.equal(route.relay, false); sent.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null }); return response(); },
      relayProxy: async request => { assert.equal(route.relay, true); sent.push({ url: request.endpoint, method: request.method, body: request.body }); return { status: 200, data: { id: '17890000000000001', status_code: 'FINISHED' } }; },
      fetchMedia: () => assert.fail('the place fetches the approved file share'),
    };
    const input = { records, post_id: state.draft.post.post_id, account_id: state.account, place: `${route.vendor}${route.relay ? '@composio' : ''}`, media_url: VIDEO };
    const result = await sendAPost(input, options);
    assert.equal(result.status, 'posted', result.said);
    const created = sent.filter(item => item.method === 'POST' && new URL(item.url).pathname.endsWith('/media'));
    assert.equal(created.length, 1, 'the normal route creates no follow-up story');
    assert.equal(created[0].body.media_type, 'REELS');
    assert.deepEqual(created[0].body.trial_params, TRIAL);
    assert.equal(created[0].body.cover_url, COVER);
    const published = sent.filter(item => item.method === 'POST' && new URL(item.url).pathname.endsWith('/media_publish'));
    assert.equal(published.length, 1);
    assert.equal(published[0].body.trial_params, undefined);
    assert.equal(published[0].body.cover_url, undefined);
    const count = sent.length;
    const again = await sendAPost({ ...input, records: keep(records, result) }, options);
    assert.match(again.said, /already has/);
    assert.equal(sent.length, count, 'retry does not publish again');
  });
}

test('changing the reviewed trial strategy or cover returns the post to draft and rejects stale approval', async () => {
  for (const chosen of [{ ...CHOSEN, trial_params: { graduation_strategy: 'MANUAL' } }, { ...CHOSEN, cover_url: 'https://files.example.test/another-cover.jpg' }]) {
    const state = await prepared();
    const changed = await draftAPost({ records: state.records, post_id: state.draft.post.post_id, settings_by_platform: { instagram: chosen } });
    assert.equal(changed.post.status, 'draft');
    const records = keep(state.records, changed);
    await assert.rejects(approveAPost({ records, post_id: changed.post.post_id, expected_values: state.approved.post.approval_values }), /changed after it was reviewed/);
    await assert.rejects(sendAPost({ records, post_id: changed.post.post_id, account_id: state.account, place: 'instagram', media_url: VIDEO }, { send: () => assert.fail('a changed draft must send nothing') }), /Only an approved/);
  }
});

test('invalid trial objects, cover URLs and non-video media are refused before any request leaves', async () => {
  const cases = [
    ...[null, 'SS_PERFORMANCE', {}, [], { graduation_strategy: 'automatic' }, { graduation_strategy: 'MANUAL', surprise: true }].map(trial_params => ({ chosen: { trial_params } })),
    ...['http://files.example.test/cover.jpg', 'https://user:secret@files.example.test/cover.jpg', null].map(cover_url => ({ chosen: { cover_url } })),
    { chosen: CHOSEN, media: { ...MEDIA, media_type: 'image/jpeg' } },
  ];
  for (const candidate of cases) {
    const state = await prepared(candidate);
    assert.equal(state.draft.ready.ready, false, JSON.stringify(candidate));
    const result = await sendAPost({ records: state.records, post_id: state.draft.post.post_id, account_id: state.account, place: 'instagram', media_url: VIDEO }, { send: () => assert.fail('invalid approved settings must send nothing'), held: () => 'made-up-token' });
    assert.equal(result.status, 'failed', result.said);
  }
});

test('the exact first container must be a Reel; later story and publish requests never receive Reel-only values', async () => {
  const ig = places.places.find(item => item.id === 'post-place:instagram');
  for (const item of ig.added_settings.filter(item => ['trial_params', 'cover_url'].includes(item.setting))) {
    for (const media_type of ['STORIES', 'VIDEO', 'CAROUSEL', undefined]) {
      const send = injectingSend(() => assert.fail('wrong first container must not leave'), item.sent_in, CHOSEN[item.setting]);
      await assert.rejects(send('https://graph.instagram.com/v27.0/1000000002/media', { method: 'POST', body: JSON.stringify({ media_type }) }), /REELS/);
    }
    const seen = { count: 0 };
    const sent = [];
    const send = injectingSend(async (url, init) => sent.push(JSON.parse(init.body)), item.sent_in, CHOSEN[item.setting], seen);
    await send('https://graph.instagram.com/v27.0/1000000002/media', { method: 'POST', body: JSON.stringify({ media_type: 'REELS' }) });
    await send('https://graph.instagram.com/v27.0/1000000002/media_publish', { method: 'POST', body: JSON.stringify({ creation_id: 'made-up' }) });
    await send('https://graph.instagram.com/v27.0/1000000002/media', { method: 'POST', body: JSON.stringify({ media_type: 'STORIES' }) });
    assert.equal(seen.count, 1);
    assert.deepEqual(sent[0][item.setting], CHOSEN[item.setting]);
    assert.equal(sent[1][item.setting], undefined);
    assert.equal(sent[2][item.setting], undefined);
  }
});

test('both login variants and the account bootstrap describe the same approved settings', () => {
  const ig = places.places.find(item => item.id === 'post-place:instagram');
  for (const id of ['post-place:instagram', 'post-place:instagram-facebook']) {
    const place = places.places.find(item => item.id === id);
    const kept = bootstrap.records.find(item => item.payload.id === id).payload;
    assert.deepEqual(place.added_settings, ig.added_settings);
    assert.deepEqual(kept.added_settings, place.added_settings);
    assert.deepEqual(kept.format.settings, place.format.settings);
    const ordinary = readyFor({ place, account: { ready: true }, words: 'A photo.', chosen: {}, media: { found: true, media_type: 'image/jpeg', facts: { byte_length: 100 } }, settings });
    assert.equal(ordinary.ready, true, 'ordinary image posts do not acquire a trial setting');
  }
});

test('the native account draft and approval path uses the same Reel request settings', async () => {
  const { makeSocialPosts } = await import('../read-data/native-post-lifecycle.mjs');
  const { postPublishers, postSdk } = await import('../read-data/native-post-publishers.mjs');
  const { default: nativeSettings } = await import('#tools/workspace-screens/web/src/social-posts.json', { with: { type: 'json' } });
  for (const vendor of ['instagram', 'instagram-facebook']) {
    const connection = record(vendor).value;
    const held = new Map();
    const eeaf = {
      read: id => held.get(id)?.value ?? null,
      ids: type => [...held.values()].filter(row => row.type === type).map(row => row.id),
      write: rows => { for (const row of rows) held.set(row.id, row); },
    };
    const sent = [];
    const posts = makeSocialPosts({
      eeaf, settings: nativeSettings, places: bootstrap.records.map(row => row.payload),
      publishing: async () => ({ publishers: postPublishers, sdk: postSdk }),
      connections: async () => [connection],
      plainFields: async () => connection.plain,
      heldValue: async () => 'made-up-native-token',
      connectLink: async () => null,
      files: { locate: async () => MEDIA, publicAddress: async () => VIDEO },
      later: async () => assert.fail('the test publishes now'),
      serviceOrigin: () => 'https://account.example.test',
      send: async (url, init) => { sent.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null }); return response(); },
    });
    const draft = await posts.draft({ caption: 'A recorded lesson.', media: MEDIA.identity, destinations: [connection.connection_id], settings_by_platform: { instagram: CHOSEN } });
    assert.deepEqual(draft.post.approval_values.settings_by_platform, { instagram: CHOSEN });
    posts.approve({ post_id: draft.post.post_id, expected_values: draft.post.approval_values });
    const result = await posts.publish({ post_id: draft.post.post_id });
    assert.equal(result.status, 'posted', result.said);
    const created = sent.filter(item => item.method === 'POST' && new URL(item.url).pathname.endsWith('/media'));
    assert.equal(created.length, 1);
    assert.equal(created[0].body.media_type, 'REELS');
    assert.deepEqual(created[0].body.trial_params, TRIAL);
    assert.equal(created[0].body.cover_url, COVER);
    assert.equal(sent.find(item => item.url.endsWith('/media_publish')).body.cover_url, undefined);
  }
});
