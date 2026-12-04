// tools/cross-techniques-with-a-goal/test/model-timeouts.test.mjs
//
// Every model and embedding call has a time limit (meaning.mjs post): a door that accepts a connection and never answers fails
// that call fast (after one more try), a door that stalls once and then answers is covered by the second try, and a stuck door
// goes to the fallback chooser when one is given.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { embedder, writer } from '../do-work/meaning.mjs';

const serve = handler => new Promise(resolve => {
  const server = http.createServer(handler);
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => { for (const s of sockets) s.destroy(); server.close(); } }));
});

const call = { system: 's', user: 'u', schema: { type: 'object' }, name: 'x' };

test('a door that never answers fails the writer call at its limit, tried twice, not forever', async () => {
  let hits = 0;
  const door = await serve(() => { hits += 1; });
  const started = Date.now();
  await assert.rejects(writer({ url: door.url, model: 'm', timeout_ms: 150 })(call), /did not answer in 150 ms/);
  door.close();
  assert.equal(hits, 2);
  assert.ok(Date.now() - started < 2000);
});

test('a door that never answers fails the embedder call the same way', async () => {
  const door = await serve(() => {});
  await assert.rejects(embedder({ url: door.url, model: 'm', dims: 2, forms: { query: '{text}' }, timeout_ms: 150 }).texts(['a'], 'query'), /did not answer in 150 ms/);
  door.close();
});

test('a door that stalls once and then answers is covered by the second try', async () => {
  let hits = 0;
  const door = await serve((req, res) => {
    hits += 1;
    if (hits === 1) return;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
  });
  assert.deepEqual(await writer({ url: door.url, model: 'm', timeout_ms: 150 })(call), { ok: true });
  door.close();
});

test('a stuck door goes to the fallback chooser when one is given, and a bad answer does not', async () => {
  const door = await serve(() => {});
  const viaChooser = await writer({ url: door.url, model: 'm', timeout_ms: 100 }, async () => ({ chose: 'fallback' }))(call);
  assert.deepEqual(viaChooser, { chose: 'fallback' });
  door.close();
  const bad = await serve((req, res) => res.end(JSON.stringify({ choices: [{ message: { content: 'no json' } }] })));
  await assert.rejects(writer({ url: bad.url, model: 'm' }, async () => ({ chose: 'fallback' }))(call), /not JSON/);
  bad.close();
});
