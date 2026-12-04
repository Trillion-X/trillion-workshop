// A recording is queued for a smaller copy only when it will be read again, and the copy's bytes count against its caller's cap.
// A fake Files road (no account, network or media): every read answers a few bytes of a recording that is 1000 bytes long.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { drain, wantedOf } from '../do-work/make-proxies.mjs';
import { drainSpentBy, streamServer } from '../do-work/files-stream.mjs';
import { released } from '../tests/released-callers.mjs';

const one = name => '1f:' + name.repeat(64).slice(0, 64);
const lines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
function folderOf() {
  const folder = mkdtempSync(join(tmpdir(), 'queue-rule-'));
  released(['reader-a', 'reader-b', 'a', 'b', 'both', 'other', 'same-release'], { folder });
  return folder;
}

/** A stream on its own, over a fake road that has no copy of anything; `asks` counts the backfill starts. */
async function stream(folder, identities, options = {}) {
  const read = async (identity, offset, length) => ({ total: 1000, bytes: Buffer.alloc(Math.min(length, 1000 - offset)) });
  read.call = async () => ({ results: [] });
  const asks = [];
  const { server, route } = streamServer({ identities, read, caller: 'reader-a', proxy_folder: folder, backfill: () => asks.push(1), ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const ask = async (identity, query) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + route + identity + '?' + query, { headers: { range: 'bytes=0-9' } });
    await response.arrayBuffer();
    return response;
  };
  return { ask, asks, close: () => { server.closeAllConnections(); server.close(); } };
}

test('a measure read queues nothing; a second read by another stream queues it; an editor or framing road queues at once', async () => {
  const folder = folderOf();
  const [measured, framed] = [one('a'), one('b')];
  const first = await stream(folder, [measured, framed]);
  const served = await first.ask(measured, 'for=ties');
  assert.equal(served.headers.get('x-files-served'), 'original');
  await first.ask(measured, 'for=ties&again=1');
  assert.deepEqual(lines(join(folder, 'wanted.jsonl')), [], 'one stream, however often it asks, is one read');
  assert.equal(lines(join(folder, 'asked.jsonl')).length, 1);
  assert.equal(first.asks.length, 0);
  const second = await stream(folder, [measured, framed], { caller: 'reader-b', read_cap_bytes: 10_000_000 });
  await second.ask(measured, 'for=ties');
  const wanted = lines(join(folder, 'wanted.jsonl'));
  assert.deepEqual(wanted.map(row => [row.identity, row.caller, row.reader]), [[measured, 'reader-b', 'ties']], 'the second read queues it');
  assert.equal(wanted[0].read_cap_bytes, 10_000_000, 'the row carries the caller\'s cap');
  assert.equal(second.asks.length, 1);
  await second.ask(framed, 'for=framing');
  await first.ask(one('c'), 'for=editor&min_height=540').catch(() => {});
  assert.deepEqual(lines(join(folder, 'wanted.jsonl')).map(row => row.reader), ['ties', 'framing']);
  first.close();
  second.close();
});

test('the drain adds a copy\'s bytes to its caller\'s count and holds a recording whose copy would pass the caller\'s cap', async () => {
  const folder = folderOf();
  const [a1, a2, b1] = [one('1'), one('2'), one('3')];
  for (const [identity, caller, cap] of [[a1, 'a', 100], [a2, 'a', 100], [b1, 'b', undefined]]) {
    writeFileSync(join(folder, 'wanted.jsonl'), JSON.stringify({ identity, kind: '540p', caller, ...(cap === undefined ? {} : { read_cap_bytes: cap }) }) + '\n', { flag: 'a' });
  }
  const read = { call: async () => ({ byte_length: 80 }) };
  const make = async () => ({ value: { identity: one('9') }, read_bytes: 80 });
  const outcome = await drain({ folder, read, budget: 10_000, make });
  assert.deepEqual(lines(join(folder, 'done.jsonl')).map(row => row.identity), [a1, b1]);
  assert.deepEqual(outcome.held.map(row => row.identity), [a2]);
  assert.equal(drainSpentBy(folder, 'a'), 80);
  assert.equal(drainSpentBy(folder, 'b'), 80);
  assert.deepEqual(wantedOf(folder).map(row => row.identity), [a2], 'the held recording stays wanted');
});

test('what the drain read for a caller counts against that caller\'s cap in its stream', async () => {
  const folder = folderOf();
  const identity = one('d');
  writeFileSync(join(folder, 'spent-by-caller.json'), JSON.stringify({ 'reader-a': 9_999_995 }));
  const road = await stream(folder, [identity], { read_cap_bytes: 10_000_000 });
  const response = await road.ask(identity, '');
  assert.ok(response.status >= 400, 'the stream refuses the read: ' + response.status);
  road.close();
});

test('a direct range in flight and a later proxy drain share the same caller reserve', async () => {
  const folder = folderOf(), identity = one('e');
  const { promise: began, resolve: started } = Promise.withResolvers();
  const { promise: finish, resolve: continueRead } = Promise.withResolvers();
  const read = async () => {
    started();
    await finish;
    return { total: 1000, bytes: Buffer.alloc(10) };
  };
  const road = await stream(folder, [identity], { read, read_cap_bytes: 85 });
  const request = road.ask(identity, '');
  await began;
  try {
    writeFileSync(join(folder, 'wanted.jsonl'), JSON.stringify({ identity, kind: '540p', caller: 'reader-a', read_cap_bytes: 85 }) + '\n');
    const proxy = { call: async () => ({ byte_length: 80 }) };
    const make = async () => assert.fail('the original has consumed part of the release');
    const result = await drain({ folder, read: proxy, make });
    assert.deepEqual(result.held.map(one => one.identity), [identity]);
    assert.deepEqual(result.made, []);
  } finally {
    continueRead();
    await request;
    road.close();
  }
});

test('a proxy reservation holds foreground reads before the copy finishes, without starting a second drain', async () => {
  const folder = folderOf(), identity = one('f');
  const { promise: began, resolve: started } = Promise.withResolvers();
  const { promise: finish, resolve: continueCopy } = Promise.withResolvers();
  writeFileSync(join(folder, 'wanted.jsonl'), JSON.stringify({ identity, kind: '540p', caller: 'reader-a', read_cap_bytes: 85 }) + '\n');
  const read = { call: async () => ({ byte_length: 80 }) };
  const make = async ({ max_read_bytes }) => {
    assert.equal(max_read_bytes, 80);
    started();
    await finish;
    return { value: { identity: one('c') }, read_bytes: 75 };
  };
  const first = drain({ folder, read, make });
  await began;
  const road = await stream(folder, [identity], { read_cap_bytes: 85 });
  try {
    assert.deepEqual(await drain({ folder, read, make }), { running: process.pid });
    assert.equal((await road.ask(identity, '')).status, 403);
  } finally {
    continueCopy();
    await first;
    road.close();
  }
  assert.equal(drainSpentBy(folder, 'reader-a'), 75);
  const later = await stream(folder, [identity], { read_cap_bytes: 85 });
  try {
    assert.equal((await later.ask(identity, '')).status, 206);
  } finally {
    later.close();
  }
});

test('only one of two processes can reserve the same caller’s remaining bytes', async () => {
  const folder = folderOf();
  const module = new URL('../do-work/caller-read-budget.mjs', import.meta.url).href;
  const attempt = `import { reserveCallerRead } from ${JSON.stringify(module)};
console.log(Boolean(reserveCallerRead(process.argv[1], 'same-release', 60, { cap: 100, copy: process.argv[2] === 'copy' }))); `;
  const run = promisify(execFile);
  const outcomes = await Promise.all(['direct', 'copy'].map(kind =>
    run(process.execPath, ['--input-type=module', '--eval', attempt, folder, kind]).then(answer => answer.stdout.trim())));
  assert.deepEqual(outcomes.sort(), ['false', 'true']);
});

test('a copy can reserve its actual probe and retry overhead up to both limits', async () => {
  const folder = folderOf(), identity = one('b');
  writeFileSync(join(folder, 'wanted.jsonl'), JSON.stringify({ identity, kind: '540p', caller: 'both', read_cap_bytes: 90 }) + '\n');
  const read = { call: async () => ({ byte_length: 80 }) };
  const make = async ({ max_read_bytes, reserve_extra }) => {
    assert.equal(max_read_bytes, 80);
    assert.equal(reserve_extra(6), true);
    assert.equal(reserve_extra(4), false, 'daily limit');
    return { value: { identity: one('c') }, read_bytes: 86 };
  };
  await drain({ folder, read, make, budget: 89 });
  assert.equal(drainSpentBy(folder, 'both'), 86);
  const other = one('a');
  writeFileSync(join(folder, 'wanted.jsonl'), JSON.stringify({ identity: other, kind: '540p', caller: 'other', read_cap_bytes: 82 }) + '\n', { flag: 'a' });
  await drain({ folder, read, budget: 200, make: async ({ reserve_extra }) => {
    assert.equal(reserve_extra(3), false, 'caller limit');
    return { value: { identity: one('c') }, read_bytes: 80 };
  } });
});
