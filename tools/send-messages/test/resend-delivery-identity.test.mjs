import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { send } = createRequire(import.meta.url)('../do-work/send-via-resend.cjs');
test('the existing sender carries the frozen key and receipt tag without exposing credentials in its result', async () => {
  const before = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => { requests.push({ url, ...options }); return { ok: true, text: async () => '{"id":"invented-email-id"}' }; };
  try {
    const result = await send({ recipients: ['invented@example.test'], subject: 'Test', text: 'Test', idempotencyKey: 'kept-mail-1', tags: [{ name: 'delivery', value: 'kept-mail-1' }] }, { RESEND_API_KEY: 'fake-key', EMAIL_FROM: 'sender@example.test' });
    assert.equal(requests[0].headers['idempotency-key'], 'kept-mail-1');
    assert.deepEqual(JSON.parse(requests[0].body).tags, [{ name: 'delivery', value: 'kept-mail-1' }]);
    assert.deepEqual(result, [{ recipient: 'invented@example.test', messageId: 'invented-email-id' }]);
    assert.ok(requests[0].signal);
  } finally { globalThis.fetch = before; }
});
