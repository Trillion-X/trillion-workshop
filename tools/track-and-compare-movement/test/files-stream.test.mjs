import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { streamServer } from '../do-work/files-stream.mjs';

const identity = '1f:' + 'a'.repeat(64);
const chunk = 2 * 1024 * 1024;

async function opened(t, read) {
  const { server, route } = streamServer({ identities: [identity], read });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port + route;
}

test('serves only the requested range and reuses each verified block', async t => {
  const calls = [], size = chunk * 4 + 19;
  const root = await opened(t, async (id, offset, length) => {
    calls.push([id, offset, length]);
    assert.ok(offset + length <= size, 'The real range reader refuses a read past EOF');
    return { total: size, bytes: Buffer.alloc(length, offset === 0 ? 1 : 2) };
  });
  const suffix = await fetch(root + identity, { headers: { range: 'bytes=-12' } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes ' + (size - 12) + '-' + (size - 1) + '/' + size);
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), Buffer.alloc(12, 2));
  await Promise.all([1, 9].map(async offset => {
    const first = await fetch(root + identity, { headers: { range: 'bytes=' + offset + '-' + offset } });
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), Buffer.from([1]));
  }));
  assert.deepEqual(calls, [[identity, 0, 1], [identity, chunk * 4, 19], [identity, 0, chunk]]);
  const status = await (await fetch(root + 'status')).json();
  assert.deepEqual(status, { recordings: 1, failed: 0, source_bytes: size, read_bytes: chunk + 20 });
  const head = await fetch(root + identity, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), String(size));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal((await fetch(root + identity, { headers: { range: 'bytes=100000000-100000001' } })).status, 416);
  assert.equal((await fetch(root + identity, { headers: { range: 'bytes=3-2' } })).status, 416);
  assert.equal((await fetch(root + identity, { headers: { origin: 'https://elsewhere.example' } })).status, 404);
});

test('exhausted range aborts the response and records a retryable source failure', async t => {
  const root = await opened(t, async (id, offset, length) => {
    if (offset !== 0) throw new Error('Files range retries exhausted');
    return { total: chunk + 10, bytes: Buffer.alloc(length) };
  });
  const response = await fetch(root + identity);
  await assert.rejects(response.arrayBuffer());
  const status = await (await fetch(root + 'status/' + identity)).json();
  assert.equal(status.error, 'Files range retries exhausted');
  assert.equal(status.failures, 1);
});

test('a failed range is counted and a later read of the same recording is served afresh', async t => {
  let fail = true;
  const root = await opened(t, async (id, offset, length) => {
    if (fail) { fail = false; throw new Error('Files range retries exhausted (read timed out)'); }
    return { total: 40, bytes: Buffer.alloc(length, 3) };
  });
  await assert.rejects((await fetch(root + identity)).arrayBuffer().then(() => { throw new Error('502'); }));
  const again = await fetch(root + identity);
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), Buffer.alloc(40, 3));
  const status = await (await fetch(root + 'status/' + identity)).json();
  assert.equal(status.failures, 1);
});

test('reads a recording smaller than a block without asking past its end', async t => {
  const root = await opened(t, async (id, offset, length) => {
    assert.ok(offset + length <= 31);
    return { total: 31, bytes: Buffer.alloc(length, 7) };
  });
  const response = await fetch(root + identity);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.alloc(31, 7));
});
