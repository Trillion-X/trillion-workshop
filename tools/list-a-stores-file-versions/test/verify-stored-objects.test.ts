// Synthetic store only. No real account, object key, credential or protected output is read.
// These checks exercise current-object availability, bounded continuation by caller indexes,
// refusals, the executable entrypoint, and omission of mounted values that also occur in keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { listFileVersions } from '../do-work/list-file-versions.ts';
import { MOST_PAGE_BYTES, verifyStoredObjects, WALL_MS } from '../do-work/verify-stored-objects.ts';

const STORE = {
  keyId: 'SYNTHETIC-KEY-ID',
  secret: 'SYNTHETIC-SECRET-VALUE',
  endpoint: 'https://objects.example.test',
  bucket: 'made-up-bucket',
  region: 'example-region-1',
};
const PREFIX = STORE.bucket + '/chunks/';
type ObjectSize = { key: string; size: number };
const cmp = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const escapeXml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const objects = (values: [string, number][]) => values.map(([key, size]) => ({ key: PREFIX + key, size }));
const expected = (values: [string, number][]) => values.map(([key, bytes]) => ({ key: PREFIX + key, bytes }));
const request = (values: [string, number][], options: object = {}) => ({
  store: 'example-store', prefix: PREFIX, verify: { expected: expected(values), ...options },
});

function xmlPage(rows: ObjectSize[], truncated = false, token = '') {
  return '<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
    + '<EncodingType>url</EncodingType><KeyCount>' + rows.length + '</KeyCount><IsTruncated>' + truncated + '</IsTruncated>'
    + (token ? '<NextContinuationToken>' + escapeXml(token) + '</NextContinuationToken>' : '')
    + rows.map(row => '<Contents><Key>' + encodeURIComponent(row.key) + '</Key><Size>' + row.size + '</Size></Contents>').join('')
    + '</ListBucketResult>';
}

function fakeStore(rows: ObjectSize[]) {
  const all = [...rows].sort((a, b) => cmp(a.key, b.key));
  const sent: { url: URL; init: RequestInit }[] = [];
  const cursors = new Map<string, string>();
  const fetchImpl = async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    sent.push({ url, init });
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(url.origin, STORE.endpoint);
    assert.equal(url.pathname, '/' + STORE.bucket);
    assert.equal(url.searchParams.get('list-type'), '2');
    assert.equal(url.searchParams.get('encoding-type'), 'url');
    assert.equal(url.searchParams.has('versions'), false);
    assert.equal(url.searchParams.has('delimiter'), false);
    assert.match((init.headers as Record<string, string>).authorization, /Credential=SYNTHETIC-KEY-ID\/[0-9]+\/example-region-1\/s3\/aws4_request/);
    const token = url.searchParams.get('continuation-token');
    const after = token ? cursors.get(token)! : url.searchParams.get('start-after') ?? '';
    assert.ok(after !== undefined, 'the supplied cursor belongs to this synthetic listing');
    const remaining = all.filter(row => row.key.startsWith(url.searchParams.get('prefix')!) && cmp(row.key, after) > 0);
    const count = Number(url.searchParams.get('max-keys'));
    const page = remaining.slice(0, count);
    const truncated = remaining.length > count;
    const next = truncated ? 'opaque-' + STORE.bucket + '-cursor-' + sent.length : '';
    if (next) cursors.set(next, page.at(-1)!.key);
    return new Response(xmlPage(page, truncated, next));
  };
  return { fetchImpl, sent };
}

test('current object pages prove matches, missing indexes and length mismatches without HEAD or version reads', async () => {
  const source = fakeStore(objects([['a', 1], ['b', 2], ['c', 30], ['d', 4]]));
  const result = await verifyStoredObjects({ ...request([['a', 1], ['b', 99], ['bb', 0], ['c', 30], ['z', 9]]), max_keys: 2 }, { store: STORE, fetchImpl: source.fetchImpl });
  assert.deepEqual(result, {
    mode: 'expected_objects', manifest_objects: 5, checked_from: 0, checked_to: 5, checked_objects: 5,
    matched_objects: 2, matched_bytes: 31, missing_objects: 2, missing_indexes: [2, 4],
    length_mismatches: 1, mismatches: [{ index: 1, expected_bytes: 99, actual_bytes: 2 }],
    pages_read: 2, listed_objects: 4, complete: true, stop: 'complete', progress_made: true, next_index: null,
  });
  assert.equal(source.sent.length, 2);
  assert.equal(source.sent[1].url.searchParams.has('continuation-token'), true);
});

test('an ended empty current listing cannot mistake an older version for an available object', async () => {
  const source = fakeStore([]);
  const result = await verifyStoredObjects(request([['a', 1], ['b', 2]]), { store: STORE, fetchImpl: source.fetchImpl });
  assert.deepEqual(result.missing_indexes, [0, 1]);
  assert.equal(result.matched_objects, 0);
  assert.equal(result.complete, true);
  assert.equal(source.sent[0].url.searchParams.has('versions'), false);
});

test('the page bound leaves later indexes unchecked and continuation uses only the same manifest and next_index', async () => {
  const source = fakeStore(objects([['a', 1], ['b', 2], ['c', 3], ['d', 4]]));
  const given = { ...request([['a', 1], ['b', 2], ['c', 3], ['d', 4]], { max_pages: 1 }), max_keys: 2 };
  const first = await verifyStoredObjects(given, { store: STORE, fetchImpl: source.fetchImpl });
  assert.equal(first.complete, false);
  assert.equal(first.stop, 'page_limit');
  assert.equal(first.checked_to, 2);
  assert.equal(first.next_index, 2);
  assert.deepEqual(first.missing_indexes, []);
  const rest = await verifyStoredObjects({ ...given, verify: { ...given.verify, start_index: first.next_index! } }, { store: STORE, fetchImpl: source.fetchImpl });
  assert.equal(rest.checked_from, 2);
  assert.equal(rest.checked_to, 4);
  assert.equal(rest.matched_objects, 2);
  assert.equal(rest.complete, true);
  assert.equal(source.sent[1].url.searchParams.has('continuation-token'), false);
  assert.equal(source.sent[1].url.searchParams.get('start-after'), PREFIX + 'b');
});

test('a mounted bucket word in keys/prefix/cursors reproduces the old projection collision; the proof projection exposes none', async () => {
  const legacy = await listFileVersions({ store: 'example-store', prefix: PREFIX }, {
    store: STORE,
    fetchImpl: async () => new Response('<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>'
      + PREFIX + 'a</Key><VersionId>synthetic-version</VersionId><Size>1</Size><LastModified>2026-12-01T00:00:00Z</LastModified></Version></ListVersionsResult>'),
  });
  const values = Object.values(STORE);
  const throughExistingFilter = (text: string) => values.some(value => text.includes(value))
    ? '[withheld: the output contained a secret]' : text;
  const oldOutput = throughExistingFilter(JSON.stringify(legacy));
  assert.equal(oldOutput, '[withheld: the output contained a secret]');
  assert.throws(() => JSON.parse(oldOutput));
  const source = fakeStore(objects([['a', 1], ['b', 2]]));
  const result = await verifyStoredObjects({ ...request([['a', 1], ['b', 2]]), max_keys: 1 }, { store: STORE, fetchImpl: source.fetchImpl });
  const output = JSON.stringify(result);
  assert.equal(throughExistingFilter(output), output);
  assert.deepEqual(JSON.parse(output), result);
  for (const protectedText of [...values, PREFIX, PREFIX + 'a', 'example-store', 'opaque-']) assert.equal(output.includes(protectedText), false);
  assert.equal(result.matched_objects, 2);
});

test('UTF-8 key ordering, URL encoded XML keys and zero-byte objects are checked exactly', async () => {
  const values: [string, number][] = [['a & b', 0], ['z', 1], ['é', 2], ['😀', 3]];
  const source = fakeStore(objects(values));
  const result = await verifyStoredObjects(request(values), { store: STORE, fetchImpl: source.fetchImpl });
  assert.equal(result.matched_objects, 4);
  assert.equal(result.matched_bytes, 6);
});

test('invalid, duplicate, unsorted, out-of-prefix and unsafe-length manifests send no request and echo no key', async () => {
  let sent = 0;
  const fetchImpl = async () => { sent++; return new Response(xmlPage([])); };
  const invalid = [
    { ...request([['a', 1]]), prefix: '' },
    request([]), request([['a', 1], ['a', 1]]), request([['b', 1], ['a', 1]]),
    request([['a', -1]]), request([['a', Number.MAX_SAFE_INTEGER + 1]]),
    request([['a', 1]], { start_index: 1 }), request([['a', 1]], { max_pages: 65 }),
    { ...request([['a', 1]]), max_keys: 0 },
    { ...request([['a', 1]]), key_marker: 'do-not-echo-this-marker' },
    { ...request([['a', 1]]), verify: { expected: [{ key: 'different-prefix/private-key', bytes: 1 }] } },
  ];
  for (const input of invalid) await assert.rejects(verifyStoredObjects(input, { store: STORE, fetchImpl }), error => {
    assert.match(String(error), /inventory_input/);
    assert.equal(String(error).includes('private-key'), false);
    assert.equal(String(error).includes('do-not-echo'), false);
    return true;
  });
  assert.equal(sent, 0);
});

test('bad held-store configuration sends nothing and does not echo mounted values', async () => {
  let sent = 0;
  const fetchImpl = async () => { sent++; return new Response(xmlPage([])); };
  for (const changed of [{ keyId: '' }, { secret: '' }, { bucket: 'invalid_bucket' }, { region: '' }, { endpoint: 'http://private.example.test/sensitive-path' }]) {
    await assert.rejects(verifyStoredObjects(request([['a', 1]]), { store: { ...STORE, ...changed }, fetchImpl }), error => {
      assert.match(String(error), /inventory_store/);
      assert.equal(String(error).includes('sensitive-path'), false);
      return true;
    });
  }
  assert.equal(sent, 0);
});

test('refusals and network failures do not reveal raw response bodies, URLs or errors', async () => {
  const raw = 'do-not-echo-' + STORE.secret + '-' + STORE.endpoint;
  for (const status of [403, 404, 503]) {
    await assert.rejects(verifyStoredObjects(request([['a', 1]]), { store: STORE, fetchImpl: async () => new Response(raw, { status }) }), error => {
      assert.match(String(error), /inventory_access|inventory_status/);
      assert.equal(String(error).includes(raw), false);
      return true;
    });
  }
  await assert.rejects(verifyStoredObjects(request([['a', 1]]), { store: STORE, fetchImpl: async () => { throw new Error(raw); } }), error => {
    assert.match(String(error), /inventory_request/);
    assert.equal(String(error).includes(STORE.secret), false);
    assert.equal(String(error).includes(STORE.endpoint), false);
    return true;
  });
});

test('malformed, unsorted, out-of-prefix or unencoded provider pages cannot produce missing-object proof', async () => {
  const bodies = [
    '<Error><Message>private provider message</Message></Error>',
    xmlPage(objects([['b', 1], ['a', 1]])),
    xmlPage([{ key: 'another-prefix/a', size: 1 }]),
    xmlPage(objects([['a', 1]])).replace('<Size>1</Size>', '<Size>not-a-size</Size>'),
    xmlPage([]).replace('<EncodingType>url</EncodingType>', ''),
    xmlPage([]).replace('<IsTruncated>false</IsTruncated>', ''),
    xmlPage([], true, 'cursor'),
    xmlPage([]).replace('</ListBucketResult>', '<Contents invalid="yes"></Contents></ListBucketResult>'),
  ];
  for (const body of bodies) await assert.rejects(verifyStoredObjects(request([['a', 1], ['z', 2]]), { store: STORE, fetchImpl: async () => new Response(body) }), /inventory_response/);
});

test('an unexpected body-cancellation error is replaced with fixed words at the verification boundary', async () => {
  const raw = 'untrusted-cancellation-' + STORE.secret + '-' + STORE.endpoint;
  const body = new ReadableStream({ cancel() { throw new Error(raw); } });
  await assert.rejects(verifyStoredObjects(request([['a', 1]]), {
    store: STORE, fetchImpl: async () => new Response(body, { status: 403 }),
  }), error => {
    assert.match(String(error), /inventory_internal/);
    assert.equal(String(error).includes(raw), false);
    assert.equal(String(error).includes(STORE.secret), false);
    assert.equal(String(error).includes(STORE.endpoint), false);
    return true;
  });
});

test('a repeated provider cursor is refused without returning it', async () => {
  let page = 0;
  const cursor = 'private-repeating-provider-cursor';
  await assert.rejects(verifyStoredObjects(request([['a', 1], ['z', 2]]), {
    store: STORE, fetchImpl: async () => new Response(xmlPage(objects([[page++ ? 'c' : 'b', 3]]), true, cursor)),
  }), error => {
    assert.match(String(error), /inventory_response/);
    assert.equal(String(error).includes(cursor), false);
    return true;
  });
});

test('the body bound and invalid UTF-8 are refused before any availability result', async () => {
  const bodies = [
    new Response('x', { headers: { 'content-length': String(MOST_PAGE_BYTES + 1) } }),
    new Response(new Uint8Array(MOST_PAGE_BYTES + 1)),
    new Response(new Uint8Array([0xff, 0xfe])),
  ];
  for (const response of bodies) await assert.rejects(verifyStoredObjects(request([['a', 1]]), { store: STORE, fetchImpl: async () => response }), /inventory_response/);
});

test('the wall bound returns an unchecked range without making a request', async () => {
  let tick = 0;
  let sent = 0;
  const result = await verifyStoredObjects(request([['a', 1]]), {
    store: STORE, nowMs: () => tick++ ? WALL_MS : 0,
    fetchImpl: async () => { sent++; return new Response(xmlPage([])); },
  });
  assert.equal(result.stop, 'time_limit');
  assert.equal(result.complete, false);
  assert.equal(result.checked_objects, 0);
  assert.deepEqual(result.missing_indexes, []);
  assert.equal(result.next_index, 0);
  assert.equal(sent, 0);
});

test('the actual stdin/FD executable dispatch prints the bounded verification object', () => {
  const folder = mkdtempSync(join(tmpdir(), 'inventory-projection-'));
  const opened: number[] = [];
  try {
    const preload = join(folder, 'fake-fetch.mjs');
    writeFileSync(preload, 'globalThis.fetch = async (_url, init) => { if (init.method !== "GET") throw new Error("wrong method"); return new Response(' + JSON.stringify(xmlPage(objects([['a', 7]]))) + '); };\n');
    for (const [index, value] of Object.values(STORE).entries()) {
      const path = join(folder, 'made-up-held-' + index);
      writeFileSync(path, value);
      opened.push(openSync(path, 'r'));
    }
    const script = fileURLToPath(new URL('../do-work/list-file-versions.ts', import.meta.url));
    const ran = spawnSync(process.execPath, ['--import', preload, script], {
      input: JSON.stringify(request([['a', 7]])), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe', ...opened],
    });
    assert.equal(ran.status, 0, String(ran.stderr));
    const result = JSON.parse(ran.stdout.trim());
    assert.equal(result.mode, 'expected_objects');
    assert.equal(result.matched_objects, 1);
    assert.equal(result.complete, true);
    for (const value of Object.values(STORE)) assert.equal(ran.stdout.includes(value), false);
    const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
    const row = card.records.find((item: { payload: { id: string } }) => item.payload.id === 'tool:list-a-stores-file-versions').payload;
    assert.ok(row.input_schema.properties.verify, 'the public row accepts this projection');
    const shape = row.output_schema.oneOf.find((schema: { properties: { mode?: { const: string } } }) => schema.properties.mode?.const === 'expected_objects');
    for (const key of shape.required) assert.ok(key in result, 'the executable supplies the declared field ' + key);
  } finally {
    for (const fd of opened) closeSync(fd);
    rmSync(folder, { recursive: true, force: true });
  }
});
