import test from 'node:test';
import assert from 'node:assert/strict';
import { seeHowEachPostDid } from '../read-data/post-results.mjs';

// Synthetic records preserve the two delivery shapes in the existing post store.
const legacy = (id, account, mediaId) => ({
  id, type: 'post', value: {
    caption: 'A historical post', destinations: [account],
    deliveries: { [account]: {
      status: 'posted', media_id: mediaId, post_url: `https://place.example/${mediaId}`,
      sent_at: '2026-10-05T10:00:00Z',
    } },
  },
});
const colliding = {
  id: 'post:p', type: 'post', value: {
    post_id: 'p', status: 'posted', caption: 'A post in two places',
    deliveries: {
      a: { status: 'posted', platform_post_id: 'same-id', url: 'https://a.example/same-id' },
      b: { status: 'posted', platform_post_id: 'same-id', url: 'https://b.example/same-id' },
    },
  },
};

test('historical delivery fields retain their stored identity, URL and measured counts', async () => {
  const records = [legacy('post:legacy', 'a', 'old-id')];
  const result = await seeHowEachPostDid({
    records,
    observations: [{ post_id: 'post:legacy', account_id: 'a', metrics: { views: 17 }, observed_at: '2026-10-07T10:00:00Z' }],
  });
  assert.equal(result.places_published, 1);
  assert.equal(result.posts.length, 1);
  assert.deepEqual(result.posts[0], {
    post_id: 'post:legacy', account_id: 'a', title: 'A historical post',
    platform_post_id: 'old-id', url: 'https://place.example/old-id',
    metrics: { views: 17 }, observed_at: '2026-10-07T10:00:00Z',
    evidence: {
      publish_status_ref: 'post:post:legacy:a', remote_content_id: 'old-id',
      service_connection_ref: 'a', observation_id: 'observation:0',
      metric_observation_present: true, attributed_visit_records: 0, attributed_conversion_records: 0,
    },
  });
  assert.equal(records[0].value.post_id, undefined);
  assert.equal(records[0].value.deliveries.a.platform_post_id, undefined);
});

test('post_ids filters a stored post whose identity is the record id', async () => {
  const result = await seeHowEachPostDid({
    records: [legacy('post:one', 'a', 'old-one'), legacy('post:two', 'a', 'old-two')],
    post_ids: ['post:two'],
    visits: [{ visitor: 'v', signals: { utm_content: 'post:two' } }],
  });
  assert.equal(result.places_published, 1);
  assert.equal(result.posts.length, 1);
  assert.equal(result.posts[0].post_id, 'post:two');
  assert.equal(result.posts[0].observed_at, '2026-10-05T10:00:00Z');
  assert.deepEqual(result.posts[0].metrics, {});
  assert.deepEqual(result.posts[0].brought, { visits: 1 });
});

test('same provider ID on different accounts never changes the metrics owner', async () => {
  const result = await seeHowEachPostDid({ records: [colliding], observations: [
    { post_id: 'p', account_id: 'a', metrics: { views: 10 } },
    { post_id: 'p', account_id: 'b', metrics: { views: 20 } },
  ] });
  assert.deepEqual(result.posts.map(post => [post.account_id, post.metrics.views, post.url]), [
    ['a', 10, 'https://a.example/same-id'],
    ['b', 20, 'https://b.example/same-id'],
  ]);
});

test('an ambiguous provider ID without an account assigns no counts', async () => {
  const result = await seeHowEachPostDid({
    records: [colliding], observations: [{ platform_post_id: 'same-id', metrics: { views: 10 } }],
  });
  assert.equal(result.places_published, 2);
  assert.deepEqual(result.posts, []);
});

test('current delivery fields take precedence when historical aliases remain', async () => {
  const record = legacy('post:legacy', 'a', 'old-id');
  Object.assign(record.value.deliveries.a, { platform_post_id: 'current-id', url: 'https://place.example/current-id' });
  const result = await seeHowEachPostDid({
    records: [record], observations: [
      { platform_post_id: 'current-id', account_id: 'a', metrics: { views: 12 } },
      { platform_post_id: 'old-id', account_id: 'a', metrics: { views: 99 } },
    ],
  });
  assert.equal(result.posts.length, 1);
  assert.equal(result.posts[0].platform_post_id, 'current-id');
  assert.equal(result.posts[0].url, 'https://place.example/current-id');
  assert.deepEqual(result.posts[0].metrics, { views: 12 });
});
