// The deploy's calls to Cloudflare, with a stand-in API (node --test).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deploy, pin } from '../do-work/deploy.mjs';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const input = { store_origin_sha256: 'a'.repeat(64), bucket_sha256: 'b'.repeat(64) };

function api(answers = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const path = url.replace('https://api.cloudflare.com/client/v4', '');
    const key = `${init.method} ${path}`;
    const result = key in answers ? answers[key] : { '/accounts?per_page=50': [{ id: ACCOUNT }], [`/accounts/${ACCOUNT}/workers/subdomain`]: { subdomain: 'someone' } }[path] ?? {};
    if (result instanceof Response) return result;
    return Response.json({ success: true, errors: [], result });
  };
  return { calls, fetchImpl };
}

test('the Worker is uploaded as a module pinned by hashes, its workers.dev address turned on and answered', async () => {
  const { calls, fetchImpl } = api();
  const done = await deploy({ input }, { token: 'TOKEN', fetchImpl, source: 'export default {}' });
  assert.deepEqual(done, { account_id: ACCOUNT, name: 'files-front', address: 'https://files-front.someone.workers.dev/', most_range_bytes: 33554432 });
  assert.deepEqual(calls.map(call => `${call.init.method} ${call.url.replace('https://api.cloudflare.com/client/v4', '')}`), [
    'GET /accounts?per_page=50',
    `PUT /accounts/${ACCOUNT}/workers/scripts/files-front`,
    `POST /accounts/${ACCOUNT}/workers/scripts/files-front/subdomain`,
    `GET /accounts/${ACCOUNT}/workers/subdomain`,
  ]);
  assert.ok(calls.every(call => call.init.headers.authorization === 'Bearer TOKEN' && call.init.redirect === 'error'));
  const form = calls[1].init.body;
  const metadata = JSON.parse(await form.get('metadata').text());
  assert.equal(metadata.main_module, 'worker.mjs');
  assert.deepEqual(metadata.bindings.map(binding => [binding.name, binding.text]), [
    ['STORE_ORIGIN_SHA256', input.store_origin_sha256], ['BUCKET_SHA256', input.bucket_sha256], ['MOST_RANGE_BYTES', '33554432'],
  ]);
  assert.equal(await form.get('worker.mjs').text(), 'export default {}');
  assert.deepEqual(JSON.parse(calls[2].init.body), { enabled: true, previews_enabled: false });
});

test('no token, a pin that is not a SHA-256, or many accounts with none named is refused before any upload', async () => {
  await assert.rejects(deploy({ input }, { token: '', fetchImpl: api().fetchImpl }), /No Cloudflare token/);
  await assert.rejects(deploy({ input: { ...input, bucket_sha256: 'the-bucket' } }, { token: 'T', fetchImpl: api().fetchImpl }), /64 lowercase hex/);
  const many = api({ 'GET /accounts?per_page=50': [{ id: ACCOUNT }, { id: 'f'.repeat(32) }] });
  await assert.rejects(deploy({ input }, { token: 'T', fetchImpl: many.fetchImpl }), /reaches 2 accounts/);
  assert.equal(many.calls.length, 1);
});

test('a refusal names the call and Cloudflare\'s codes, never the token or the account', async () => {
  const refused = api({ [`PUT /accounts/${ACCOUNT}/workers/scripts/files-front`]: Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error SECRET-TOKEN' }] }, { status: 403 }) });
  await assert.rejects(deploy({ input: { ...input, account_id: ACCOUNT } }, { token: 'SECRET-TOKEN', fetchImpl: refused.fetchImpl }), error => {
    assert.match(error.message, /Cloudflare refused PUT \/accounts\/\{account\}\/workers\/scripts\/files-front: HTTP 403 10000 Authentication error \[held\]/);
    assert.ok(!error.message.includes('SECRET-TOKEN') && !error.message.includes(ACCOUNT));
    return true;
  });
});

test('a pin is the SHA-256 of an endpoint\'s origin or of a name, read as held (a trailing newline dropped)', () => {
  const sha = text => createHash('sha256').update(text).digest('hex');
  assert.equal(pin('origin', 'https://s3.us-west-004.backblazeb2.com/\n'), sha('https://s3.us-west-004.backblazeb2.com'));
  assert.equal(pin('origin', 'https://s3.us-west-004.backblazeb2.com'), sha('https://s3.us-west-004.backblazeb2.com'));
  assert.equal(pin('name', 'the-bucket\n'), sha('the-bucket'));
  assert.throws(() => pin('value', 'x'), /pin origin \| pin name/);
});
