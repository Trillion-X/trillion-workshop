import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from 'node:http';
import { streamServer, capabilityReader } from '../do-work/files-stream.mjs';
import { released } from '../tests/released-callers.mjs';

const first = '1f:' + 'ab'.repeat(32);
const later = '1f:' + 'cd'.repeat(32);

test('a stream that is open serves a recording named after it started, and refuses one nobody named', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'stream-admit-'));
  released(['test'], { folder });
  const bytes = Buffer.from('some bytes of a recording');
  const read = async (identity, offset, length) => ({ total: bytes.length, bytes: bytes.subarray(offset, Math.min(bytes.length, offset + length)) });
  const { server, route, admit } = streamServer({ identities: [first], read, caller: 'test', proxy_folder: folder, backfill: () => {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const at = identity => `http://127.0.0.1:${server.address().port}${route}${identity}`;
  try {
    assert.equal((await fetch(at(first), { headers: { range: 'bytes=0-3' } })).status, 206);
    assert.notEqual((await fetch(at(later), { headers: { range: 'bytes=0-3' } })).status, 206, 'not named yet');
    admit([later, first]);
    const served = await fetch(at(later), { headers: { range: 'bytes=0-3' } });
    assert.equal(served.status, 206);
    assert.equal(Buffer.from(await served.arrayBuffer()).toString(), 'some');
    assert.throws(() => admit(['not an identity']), /A Files identity must match/);
  } finally { server.closeAllConnections(); server.close(); }
});

test('scoped raw ranges use the admitted name but verify the pinned identity', async () => {
  const bytes = Buffer.alloc(80 * 1024, 0x51);
  const name = '/permitted/clip.mp4';
  const calls = [];
  let replyIdentity = first;
  let denied = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks)).params.arguments.input.call;
    calls.push({ call, authorization: req.headers.authorization });
    if (denied) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: { structuredContent: { code: 'not_granted' } } }));
      return;
    }
    const { offset, length } = call.arguments;
    res.writeHead(200, { 'content-type': 'application/octet-stream',
      'x-content-identity': replyIdentity, 'x-offset': String(offset),
      'x-total-bytes': String(bytes.length) });
    res.end(bytes.subarray(offset, offset + length));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const route = { url: 'http://127.0.0.1:' + server.address().port,
      capability: 'test-only', files_resource: 'tool:your-files' };
    const read = capabilityReader(route, { sourceName: name, pinnedIdentity: first });
    const result = await read(first, 0, bytes.length, 2);
    assert.deepEqual(result.bytes, bytes);
    assert.equal(result.total, bytes.length);
    assert.deepEqual(calls[0], { authorization: 'Bearer test-only', call: {
      name: 'read_file_span', arguments: { name_or_identity: name, offset: 0, length: bytes.length, raw: true } } });
    assert.equal(calls.length, 1);
    await assert.rejects(read(later, 0, 1, 2), /pinned identity/);
    assert.equal(calls.length, 1);
    replyIdentity = later;
    await assert.rejects(read(first, 0, 1, 2), /unverified identity/);
    assert.equal(calls.length, 2);
    denied = true;
    await assert.rejects(read(first, 0, 1, 2), /not_granted/);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(({ call }) => call.arguments.name_or_identity === name));
    for (const invalid of ['/', 'relative', '/a/../b', '/a//b', '/a\\b']) {
      assert.throws(() => capabilityReader(route, { sourceName: invalid, pinnedIdentity: first }), /canonical Files name/);
    }
    assert.throws(() => capabilityReader(route, { sourceName: name }), /pinned immutable identity/);
    denied = false;
    replyIdentity = first;
    assert.deepEqual((await capabilityReader(route)(first, 0, 1, 2)).bytes, bytes.subarray(0, 1));
    assert.equal(calls[3].call.arguments.name_or_identity, first);
  } finally { server.closeAllConnections(); server.close(); }
});
