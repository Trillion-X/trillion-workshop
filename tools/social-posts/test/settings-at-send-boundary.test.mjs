// Repository regression suite: imports the real installed social SDK through send-a-post.mjs.
// Only the relay/provider HTTP boundary is mocked. All accounts, receipts and file URLs are synthetic.
// No SDK substitute, module loader, provider credential or real network call is used here.
// Fixture pattern: tools/social-posts/test/send-a-post.test.mjs, relayed YouTube end-to-end case.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sendAPost } from '../read-data/send-a-post.mjs';
import { checkAPost, setAPostToGoAtItsTime } from '../read-data/posts.mjs';
import { approvalValues } from '../read-data/post-shape.mjs';

const ACCOUNT = 'service_connection:youtube:settings-boundary';
const CHANNEL = 'UC-made-up';
const SHARE = 'https://files.example.test/bucket/people/test/fixture.mp4?X-Amz-Signature=made-up';
const SESSION = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=settings-fixture';
const VIDEO = 'vid-made-up';

function fixture(chosen, { at = new Date(Date.now() - 60_000).toISOString(), canSend, status = 'scheduled' } = {}) {
  const approved = new Date(Date.now() - 120_000).toISOString();
  const post = {
    id: 'post:settings-boundary', type: 'post', value: {
      post_id: 'post:settings-boundary', status, caption: 'Isolated settings boundary fixture.',
      destinations: [ACCOUNT], approved_at: approved, armed_at: approved,
      created_at: approved, updated_at: approved, scheduled_for: at,
      media: { identity: 'made-up-settings-file', media_type: 'video/mp4', byte_length: 9 * 1024 * 1024 + 5 },
      settings_by_platform: { youtube: { title: 'Settings fixture', madeForKids: false, containsSyntheticMedia: false, ...chosen } },
    },
  };
  const connection = { id: 'connection:' + encodeURIComponent(ACCOUNT), type: 'connection', value: {
    connection_id: ACCOUNT, vendor: 'youtube',
    plain: { youtube_channel_id: CHANNEL, relay: 'relay:composio', relay_account_id: 'account-settings-fixture' },
    ...(canSend === undefined ? {} : { can_send: canSend }),
  } };
  return { post_id: post.id, account_id: ACCOUNT, place: 'youtube@composio', ...(status === 'scheduled' ? { armed_at: post.value.armed_at } : {}),
    media_url: SHARE, records: [post, connection] };
}

function relayBoundary() {
  const calls = [];
  const forbidden = () => assert.fail('No request, media fetch or credential read may bypass the synthetic relay.');
  let status;
  const relayProxy = async request => {
    calls.push(structuredClone(request));
    const url = new URL(request.endpoint);
    if (request.method === 'POST') {
      assert.equal(url.hostname, 'www.googleapis.com');
      assert.equal(url.pathname, '/upload/youtube/v3/videos');
      assert.equal(url.searchParams.get('uploadType'), 'resumable');
      status = structuredClone(request.body.status);
      return { status: 200, headers: { location: SESSION }, data: null };
    }
    assert.equal(request.endpoint, SESSION);
    assert.equal(request.method, 'PUT');
    assert.deepEqual(request.binary_body, { url: SHARE, content_type: 'video/mp4' });
    return { status: 200, headers: {}, data: { id: VIDEO,
      snippet: { channelId: CHANNEL, title: 'Settings fixture' },
      status: { uploadStatus: 'uploaded', privacyStatus: status.privacyStatus } } };
  };
  return { calls, context: { relayProxy, send: forbidden, fetchMedia: forbidden, held: forbidden } };
}

async function sendWithoutChangingInput(input, boundary, now = new Date()) {
  const before = JSON.stringify(input);
  const reviewed = approvalValues(input.records[0].value);
  try {
    return await sendAPost(input, { ...boundary.context, now: () => now });
  } finally {
    assert.equal(JSON.stringify(input), before, 'the caller-owned post and schedule are not rewritten');
    assert.deepEqual(approvalValues(input.records[0].value), reviewed, 'normalization does not replace the approved values');
  }
}

function observedUpload(boundary) {
  const starts = boundary.calls.filter(call => call.method === 'POST');
  assert.equal(starts.length, 1, 'one upload is begun through the real SDK');
  assert.equal(boundary.calls.filter(call => call.binary_body).length, 1, 'the relay is handed the synthetic share once');
  return starts[0].body;
}

test('legacy private and unlisted intent reaches the real YouTube wire status at the local due time', async () => {
  for (const visibility of ['private', 'unlisted']) {
    const boundary = relayBoundary();
    const input = fixture({ privacyStatus: visibility });
    const result = await sendWithoutChangingInput(input, boundary);
    const body = observedUpload(boundary);
    assert.equal(body.status.privacyStatus, visibility);
    assert.equal(Object.hasOwn(body.status, 'publishAt'), false, 'a due local post is an immediate upload');
    assert.equal(body.status.containsSyntheticMedia, false);
    assert.equal(result.keep[0].value.deliveries[ACCOUNT].delivery_ref.deliveryId, VIDEO);
  }
});

test('conflicting explicit privacy choices stop checking, scheduling and the sender before any relay call', async () => {
  const at = new Date(Date.now() + 60 * 60_000).toISOString();
  const input = fixture({ privacyStatus: 'private', visibility: 'public' }, { at, status: 'approved' });
  const checked = await checkAPost(input);
  assert.equal(checked.ready, false);
  const scheduled = await setAPostToGoAtItsTime(input);
  assert.equal(scheduled.keep, undefined);
  assert.equal(scheduled.status, 'approved');
  const boundary = relayBoundary();
  await assert.rejects(sendWithoutChangingInput(input, boundary), /disagree/);
  assert.equal(boundary.calls.length, 0);
});

test('future private and unlisted posts wait locally and preserve their approved visibility when due', async () => {
  for (const visibility of ['private', 'unlisted']) {
    const now = new Date();
    const at = new Date(now.getTime() + 60 * 60_000).toISOString();
    const input = fixture({ visibility }, { at });
    const boundary = relayBoundary();
    const waiting = await sendWithoutChangingInput(input, boundary, now);
    assert.equal(waiting.status, 'scheduled');
    assert.equal(waiting.keep, undefined);
    assert.equal(boundary.calls.length, 0);
    const result = await sendWithoutChangingInput(input, boundary, new Date(Date.parse(at) + 1_000));
    const body = observedUpload(boundary);
    assert.equal(body.status.privacyStatus, visibility);
    assert.equal(Object.hasOwn(body.status, 'publishAt'), false);
    assert.equal(input.records[0].value.scheduled_for, at);
    assert.equal(result.keep[0].value.deliveries[ACCOUNT].delivery_ref.deliveryId, VIDEO);
  }
});

test('an explicitly public future post keeps the real SDK provider scheduling wire contract', async () => {
  const now = new Date();
  const at = new Date(now.getTime() + 60 * 60_000).toISOString();
  const input = fixture({ visibility: 'public' }, { at });
  const boundary = relayBoundary();
  await sendWithoutChangingInput(input, boundary, now);
  const body = observedUpload(boundary);
  assert.equal(body.status.privacyStatus, 'private', 'YouTube keeps a provider-scheduled public post private until publishAt');
  assert.equal(body.status.publishAt, at);
});

test('an explicit posting hold refuses before the real SDK can use the account relay', async () => {
  const input = fixture({ visibility: 'private' }, { canSend: false });
  const boundary = relayBoundary();
  await assert.rejects(sendWithoutChangingInput(input, boundary), /Posting is disabled/);
  assert.equal(boundary.calls.length, 0);
});

test('invalid explicit privacy values fail readiness and sending before the relay is reached', async () => {
  for (const key of ['privacyStatus', 'visibility']) for (const value of [null, '', 'unknown']) {
    const input = fixture({ [key]: value });
    assert.equal((await checkAPost(input)).ready, false);
    const boundary = relayBoundary();
    await assert.rejects(sendWithoutChangingInput(input, boundary), /visibility must be one of/);
    assert.equal(boundary.calls.length, 0);
  }
});
