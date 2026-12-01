// tools/take-payments/test/stripe-key-named.test.mjs
//
// A Stripe row mounts the person's key on descriptor 4 only when the call names it (secret_name, account or seller_connection).
// A call that names none is refused at once and says what is missing; it never reads descriptor 4, which holds whatever the
// host left there and can wait forever (the completed-checkouts list hung to the engine's 120 s limit that way). A call that names a
// key is answered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listCompletedStripeCheckouts, listEndedStripeSubscriptions } from '../do-work/take-payments.mjs';

const runner = fileURLToPath(new URL('../../workflows/do-work/run-a-function.mjs', import.meta.url));
const module = fileURLToPath(new URL('../do-work/take-payments.mjs', import.meta.url));

const reply = body => ({ status: 200, text: async () => JSON.stringify(body) });

test('a call that names a key is answered, with the key read from descriptor 4 and sent as the bearer', async () => {
  const sent = [];
  const fetchImpl = async (url, options) => { sent.push({ url, authorization: options.headers.Authorization }); return reply({ data: [], has_more: false }); };
  const reads = [];
  const answer = await listCompletedStripeCheckouts(
    { created_after_unix: 1795154440, seller_connection: 'service_connection:stripe' },
    { readKey: fd => { reads.push(fd); return 'sk_test_stand_in'; }, fetch: fetchImpl },
  );
  assert.deepEqual(reads, [4]);
  assert.equal(answer.complete, true);
  assert.deepEqual(answer.checkouts, []);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].authorization, 'Bearer sk_test_stand_in');
});

test('a call that names no key is refused before any descriptor is read, and says what is missing', async () => {
  let read = false;
  for (const input of [{ created_after_unix: 1795154440 }, { created_after_unix: 1795154440, secret_name: '  ' }, { created_after_unix: 1795154440, account: 7 }]) {
    await assert.rejects(
      listCompletedStripeCheckouts(input, { fetch: async () => { read = true; return reply({}); } }),
      error => { assert.equal(error.status, 400); assert.match(error.message, /secret_name, account, seller_connection/); return true; },
    );
  }
  await assert.rejects(listEndedStripeSubscriptions({ ended_after_unix: 1795154440 }, {}), /No Stripe key was named/);
  assert.equal(read, false);
});

test('run the way the row runs it, with descriptor 4 left open and silent by the host, an unnamed key is refused within seconds', async () => {
  const started = Date.now();
  const child = spawn(process.execPath, [runner, module, 'listCompletedStripeCheckouts'], { stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stdin.end(JSON.stringify({ created_after_unix: 1795154440 }));
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.ok(Date.now() - started < 10_000, 'it answered at once, not at a deadline');
  assert.equal(code, 1);
  assert.match(JSON.parse(out.trim().split('\n').at(-1)).error, /No Stripe key was named/);
});
