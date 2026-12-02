// tools/use-your-tools-from-a-shell/test/command-resends-a-call-its-connection-lost.test.mjs
//
// A call sent once (MCP initialize, `whoami`) is sent again one time, after the first retry gap, when its connection ended before any answer, as
// a front door's reload does to a kept-alive connection a call is already on. A door that answers 503 or never answers is still
// asked only once, so `whoami` against a stopped engine does not wait through every retry gap.
import assert from 'node:assert/strict';
import test from 'node:test';
import settings from '../do-work/command.json' with { type: 'json' };
import { engineClient, speakFor } from '../do-work/command.mjs';

speakFor({ cli: 'example', site_name: 'Example' });

const credential = { kind: 'key', bearer: `nm_${'ab'.repeat(16)}`, where: 'test' };
const door = { name: 'test door', mcp: 'http://127.0.0.1:8788/mcp', local: false };
const lostConnection = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
const answer = body => new Response(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(body).id, result: { _meta: { account: { account_id: 'acct_1' } } } }), { status: 200, headers: { 'content-type': 'application/json' } });
const waits = [];
const noWait = async ms => { waits.push(ms); };

test('whoami is sent again, after one retry gap, when its connection ended before any answer', async () => {
  let sent = 0; waits.length = 0;
  const fetchImpl = async (_url, init) => { sent += 1; if (sent === 1) throw lostConnection(); return answer(init.body); };
  const who = await engineClient({ door, credential, fetchImpl, wait: noWait }).whoami();
  assert.equal(who.account, 'acct_1');
  assert.equal(sent, 2);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] <= settings.retry.first_seconds * 1000, 'one first gap, not the climbing gaps');
});

test('a connection lost twice in a row is said once, after one resend', async () => {
  let sent = 0;
  const fetchImpl = async () => { sent += 1; throw lostConnection(); };
  await assert.rejects(engineClient({ door, credential, fetchImpl, wait: noWait }).whoami(), error => error.status === 4 && /could not be reached/.test(error.message));
  assert.equal(sent, 2);
});

test('a door that answers 503 is still asked once', async () => {
  let sent = 0;
  const fetchImpl = async () => { sent += 1; return new Response('', { status: 503 }); };
  await assert.rejects(engineClient({ door, credential, fetchImpl, wait: noWait }).whoami());
  assert.equal(sent, 1);
});

test('a door that never answers is asked once', async () => {
  let sent = 0;
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => { sent += 1; init.signal.addEventListener('abort', () => reject(init.signal.reason)); });
  await assert.rejects(engineClient({ door, credential, fetchImpl, wait: noWait, timeoutSeconds: 0.05 }).whoami());
  assert.equal(sent, 1);
  assert.ok(settings.retry.count > 0);
});

test('a call the door refuses for its size is refused before it ran (status 2), in the door\'s own words, and is sent once', async () => {
  let sent = 0;
  const words = 'This request is larger than the door takes: at most 1114112 bytes in one request. Send the records in smaller writes.';
  const fetchImpl = async () => { sent += 1; return new Response(JSON.stringify({ error: words, cause: 'c1' }), { status: 413, headers: { 'content-type': 'application/json' } }); };
  const client = engineClient({ door, credential, fetchImpl, wait: noWait });
  await assert.rejects(client.rpc('tools/call', { name: 'do_one_thing_in_my_account', arguments: {} }, { idempotent: false }), error =>
    error.status === 2 && error.message.includes(words) && /before it ran/.test(error.message) && !/may have happened|could not be reached/.test(error.message));
  assert.equal(sent, 1);
});

test('a refusal for size names the hop that refused, its limit and the size sent, whichever hop it was', async () => {
  const refusedWith = async (body, statusText = 'Request Entity Too Large') => {
    const fetchImpl = async () => new Response(body === null ? null : JSON.stringify(body), { status: 413, statusText, headers: body === null ? {} : { 'content-type': 'application/json' } });
    const client = engineClient({ door, credential, fetchImpl, wait: noWait });
    return client.rpc('tools/call', { name: 'do_one_thing_in_my_account', arguments: {} }, { idempotent: false }).then(() => assert.fail('it was refused'), error => error);
  };
  const said = 'This request is larger than the engine door takes: at most 1114112 bytes in one request.';
  const engine = await refusedWith({ error: 'request_too_large', said, limit_bytes: 1114112, sent_bytes: 5242880, refused_by: 'the engine door at door.example.test', cause: 'c1' });
  assert.equal(engine.status, 2);
  assert.ok(engine.message.endsWith(`${said} (refused by the engine door at door.example.test; limit 1114112 bytes; sent 5242880 bytes)`), engine.message);
  const front = await refusedWith({ error: 'request_too_large', said: 'Larger than the front door takes.', limit: '4MB', upload_limit: '32MiB', sent_bytes: '5000000', refused_by: 'the front door at door.example.test' });
  assert.ok(front.message.endsWith('Larger than the front door takes. (refused by the front door at door.example.test; limit 4MB; sent 5000000 bytes)'), front.message);
  const unsaid = await refusedWith({ error: 'request_too_large', said, limit_bytes: 1114112, sent_bytes: null, refused_by: 'the engine door at door.example.test' });
  assert.match(unsaid.message, /sent a size it did not give\)$/);
  const bare = await refusedWith(null);
  assert.equal(bare.status, 2);
  assert.match(bare.message, /before it ran, so nothing happened: Request Entity Too Large$/, 'a hop with no words still says the status');
});
