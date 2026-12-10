import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { streamServer } from '../do-work/files-stream.mjs';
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
