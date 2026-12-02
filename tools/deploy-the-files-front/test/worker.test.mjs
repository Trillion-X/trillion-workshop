// The Files front Worker's refusals and its pass-through, with a stand-in store (node --test).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { answer } from '../do-work/worker.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const env = { STORE_ORIGIN_SHA256: sha('https://s3.us-west-004.backblazeb2.com'), BUCKET_SHA256: sha('the-bucket'), MOST_RANGE_BYTES: '33554432' };
const presigned = (path = '/the-bucket/namespace/1f%3Aabc', expires = '60', host = 's3.us-west-004.backblazeb2.com') =>
  `https://${host}${path}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=K%2F20261202%2Fus-west-004%2Fs3%2Faws4_request&X-Amz-Date=20261202T200000Z&X-Amz-Expires=${expires}&X-Amz-SignedHeaders=host&X-Amz-Signature=ab12`;
const ask = (url, { range = 'bytes=0-15', method = 'GET' } = {}) =>
  new Request('https://files-front.example.workers.dev/', { method, headers: { ...(url ? { 'files-url': url } : {}), ...(range ? { range } : {}) } });

function store(status, body, headers = {}) {
  const asked = [];
  const fetchStore = async (url, init) => {
    asked.push({ url, init });
    return new Response(body, { status, headers });
  };
  return { asked, fetchStore };
}

test('a 16-byte range is fetched from the presigned URL with the range unsigned and its 206 streamed back', async () => {
  const bytes = new Uint8Array(16).map((_, at) => at);
  const { asked, fetchStore } = store(206, bytes, { 'content-range': 'bytes 0-15/1000', 'content-length': '16', 'content-type': 'video/mp4', 'x-bz-file-id': 'secretish', 'set-cookie': 'a=b' });
  const answered = await answer(ask(presigned()), env, fetchStore);
  assert.equal(answered.status, 206);
  assert.equal(answered.headers.get('content-range'), 'bytes 0-15/1000');
  assert.equal(answered.headers.get('content-length'), '16');
  assert.equal(answered.headers.get('x-bz-file-id'), null);
  assert.equal(answered.headers.get('set-cookie'), null);
  assert.deepEqual(new Uint8Array(await answered.arrayBuffer()), bytes);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].url, presigned());
  assert.deepEqual(asked[0].init, { method: 'GET', headers: { range: 'bytes=0-15' }, redirect: 'manual' });
});

test('the store\'s refusal of an expired or changed URL passes back as its 403 with its reason', async () => {
  const said = '<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>';
  const { fetchStore } = store(403, said, { 'content-type': 'application/xml' });
  const answered = await answer(ask(presigned()), env, fetchStore);
  assert.equal(answered.status, 403);
  assert.equal(await answered.text(), said);
});

test('another host, another bucket, a non-canonical URL or a URL that lives past a minute is refused before any fetch', async () => {
  for (const [url, why] of [
    [presigned(undefined, undefined, 'example.com'), 'not-the-store'],
    [presigned(undefined, undefined, 's3.us-east-005.backblazeb2.com'), 'not-the-store'],
    [presigned('/another-bucket/namespace/x'), 'not-in-the-bucket'],
    [presigned('/the-bucket/'), 'not-in-the-bucket'],
    [presigned('/the-bucket/a/../../other/x'), 'not-a-canonical-https-url'],
    [presigned().replace('https://s3.us-west-004.backblazeb2.com', 'https://s3.us-west-004.backblazeb2.com:8443'), 'not-a-canonical-https-url'],
    [presigned().replace('https://', 'http://'), 'not-a-canonical-https-url'],
    [presigned(undefined, '3600'), 'not-a-presigned-minute'],
    [presigned().replace('&X-Amz-Signature=ab12', ''), 'not-a-presigned-minute'],
  ]) {
    const { asked, fetchStore } = store(206, 'x');
    const answered = await answer(ask(url), env, fetchStore);
    assert.equal(answered.status, 403, url);
    assert.equal(answered.headers.get('files-front-refused'), why, url);
    assert.equal(asked.length, 0, url);
  }
});

test('no URL, no single bounded range, or another method is refused before any fetch', async () => {
  for (const [request, status] of [
    [ask(null), 400],
    [ask('not a url'), 400],
    [ask(presigned(), { range: null }), 400],
    [ask(presigned(), { range: 'bytes=0-' }), 400],
    [ask(presigned(), { range: 'bytes=0-1,4-5' }), 400],
    [ask(presigned(), { range: 'bytes=9-1' }), 400],
    [ask(presigned(), { range: 'bytes=0-33554432' }), 400],
    [ask(presigned(), { method: 'POST' }), 405],
  ]) {
    const { asked, fetchStore } = store(206, 'x');
    assert.equal((await answer(request, env, fetchStore)).status, status);
    assert.equal(asked.length, 0);
  }
});

test('a store answer that is not the asked range is cancelled unread', async () => {
  let pulled = 0;
  const body = new ReadableStream({ pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(1024)); } });
  const answered = await answer(ask(presigned()), env, async () => new Response(body, { status: 200 }));
  assert.equal(answered.status, 502);
  assert.ok(pulled <= 1, `pulled ${pulled}`);
});
