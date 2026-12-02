// The Files stream (do-work/files-stream.mjs) over a made-up reader: bytes come back exact for any range, the blocks ahead are
// asked as a few long runs instead of one call a block, a run that breaks leaves its blocks to their own reads, and an identity
// of the wrong shape is refused. Run: node --test tools/live-namespace/tests/files_stream.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { roadOf, streamServer } from '../do-work/files-stream.mjs';

const identity = '1f:' + 'ab'.repeat(32);
const size = 37 * 1024 * 1024 + 12345;
const source = Buffer.alloc(size);
for (let i = 0; i + 4 <= size; i += 4) source.writeUInt32LE(i >>> 0, i);

function reader({ breakRunsAt = null, pause = 5 } = {}) {
  const calls = [];
  calls.most = 0;
  let live = 0;
  const read = async (id, offset, length, limit, onPart) => {
    calls.push({ offset, length, streamed: Boolean(onPart) });
    calls.most = Math.max(calls.most, ++live);
    try { return await reading(id, offset, length, onPart); } finally { live--; }
  };
  const reading = async (id, offset, length, onPart) => {
    if (id !== identity || offset + length > size) throw Object.assign(new Error('refused'), { permanent: true });
    await new Promise(resolve => setTimeout(resolve, pause));
    const bytes = source.subarray(offset, offset + length);
    if (!onPart) return { total: size, bytes: Buffer.from(bytes) };
    for (let at = 0; at < bytes.length; at += 300_000) {
      if (breakRunsAt !== null && length > 2 * 1024 * 1024 && at >= breakRunsAt) throw new Error('the range broke');
      onPart(size, bytes.subarray(at, Math.min(bytes.length, at + 300_000)));
    }
    return { total: size, bytes: null };
  };
  return { read, calls };
}

async function serving(read, run) {
  const { server, route } = streamServer({ identities: [identity], read, waitSeconds: 5 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route;
  try { await run(base); } finally { server.closeAllConnections(); server.close(); }
}

async function get(url, range) {
  const response = await fetch(url, range ? { headers: { range } } : {});
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()), headers: response.headers };
}

test('every range comes back byte for byte, from the start, the middle and the end', async () => {
  const { read } = reader();
  await serving(read, async base => {
    for (const [first, end] of [[0, 1023], [20_000_001, 20_000_001 + 5_000_000], [size - 7, size - 1], [3 * 1024 * 1024 - 1, 3 * 1024 * 1024]]) {
      const got = await get(base + identity, `bytes=${first}-${end}`);
      assert.equal(got.status, 206);
      assert.equal(got.headers.get('content-range'), `bytes ${first}-${end}/${size}`);
      assert.ok(got.bytes.equals(source.subarray(first, end + 1)), `bytes ${first}-${end}`);
    }
    const whole = await get(base + identity);
    assert.equal(whole.status, 200);
    assert.ok(whole.bytes.equals(source));
  });
});

test('a long read is asked as a few runs, not one call a block, and no size call comes first', async () => {
  const { read, calls } = reader();
  await serving(read, async base => {
    const got = await get(base + identity, `bytes=0-${32 * 1024 * 1024 - 1}`);
    assert.ok(got.bytes.equals(source.subarray(0, 32 * 1024 * 1024)));
  });
  assert.equal(calls[0].offset, 0);
  assert.equal(calls[0].length, 2 * 1024 * 1024, 'the first call is the first block, which also gives the size');
  assert.ok(calls.every(call => call.length > 1), 'no one-byte size call');
  assert.ok(calls.length <= 4, `32 MiB took ${calls.length} calls`);
});

test('a window moving one block at a time still asks whole runs, never one block a call', async () => {
  const { read, calls } = reader();
  await serving(read, async base => {
    const first = 3 * 1024 * 1024 + 17, end = first + 30 * 1024 * 1024;
    const got = await get(base + identity, `bytes=${first}-${end}`);
    assert.ok(got.bytes.equals(source.subarray(first, end + 1)));
  });
  const singles = calls.filter(call => call.streamed && call.length === 2 * 1024 * 1024);
  assert.ok(singles.length <= 1, JSON.stringify(calls));
  assert.ok(calls.length <= 6, `30 MiB took ${calls.length} calls`);
});

test('a long read keeps more than one long call going at once', async () => {
  const { read, calls } = reader({ pause: 40 });
  await serving(read, async base => {
    const got = await get(base + identity, `bytes=0-${size - 1}`);
    assert.ok(got.bytes.equals(source));
  });
  assert.ok(calls.most >= 2, `at most ${calls.most} call(s) at once`);
  assert.ok(calls.filter(call => call.length === 32 * 1024 * 1024).length >= 1, 'runs are 32 MiB, the most one Files read gives');
});

test('a run that breaks part way keeps the blocks it delivered, and the bytes are still exact', async () => {
  const { read, calls } = reader({ breakRunsAt: 3 * 1024 * 1024 });
  await serving(read, async base => {
    const got = await get(base + identity, `bytes=1000-${20 * 1024 * 1024}`);
    assert.equal(got.status, 206);
    assert.ok(got.bytes.equals(source.subarray(1000, 20 * 1024 * 1024 + 1)));
  });
  // Each run that broke handed its delivered blocks over; the blocks it had not delivered were asked again from there.
  for (const call of calls.slice(1)) assert.ok(call.offset % (2 * 1024 * 1024) === 0, 'runs start on a block');
  assert.ok(calls.length <= 12, `a broken range took ${calls.length} calls`);
});

test('a first request in the middle asks its own block and the size together', async () => {
  const { read, calls } = reader({ pause: 50 });
  await serving(read, async base => {
    const middle = 30 * 1024 * 1024 + 5;
    const got = await get(base + identity, `bytes=${middle}-${middle + 99}`);
    assert.ok(got.bytes.equals(source.subarray(middle, middle + 100)));
  });
  assert.deepEqual(calls.slice(0, 2).map(call => call.offset).sort((a, b) => a - b), [0, 30 * 1024 * 1024]);
});

test('an identity of the wrong shape is refused and one not served is not found', async () => {
  const { read, calls } = reader();
  await serving(read, async base => {
    assert.equal((await get(base + '1f:nothex')).status, 400);
    assert.equal((await get(base + '1f:' + '0'.repeat(64))).status, 404);
    assert.equal((await get(base + '../etc/passwd')).status, 404);
  });
  assert.equal(calls.length, 0);
  assert.throws(() => streamServer({ identities: ['/Recordings/a.mp4'], read }), /must match/);
});

test('the direct road is chosen only when the program and a vault reader are here, and FILES_ROAD chooses', () => {
  const here = process.execPath;
  assert.equal(roadOf({ FILES_PROGRAM: here, FILES_VAULT_READER: here }).road, 'direct');
  assert.equal(roadOf({ FILES_PROGRAM: here }).road, 'engine', 'no vault reader named');
  assert.equal(roadOf({ FILES_PROGRAM: '/no/such/program', FILES_VAULT_READER: here }).road, 'engine', 'no program here');
  assert.equal(roadOf({ FILES_PROGRAM: here, FILES_VAULT_READER: here, FILES_ROAD: 'engine' }).road, 'engine');
  assert.match(roadOf({ HOME: '/h', XDG_STATE_HOME: '/s' }).state, /^\/s\/live-namespace\/reads$/);
});
