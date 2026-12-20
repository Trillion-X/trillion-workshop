// tools/list-a-stores-file-versions/test/list-file-versions.test.ts
//
// Synthetic only: a made-up endpoint, bucket and key, and a fake store that answers a signed ListObjectVersions GET path-style.
// It shows the request this tool makes (its address, query and signed region), what each version answers, that a delete marker
// is left out, paging, a refused key and that a store with no key, bucket or https root sends nothing. That a live store
// answers it needs the person's store key in the vault and the tool run through the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listFileVersions, type HeldStore } from '../do-work/list-file-versions.ts';

const STORE: HeldStore = {
  keyId: 'EXAMPLEKEYID',
  secret: 'EXAMPLESECRETVALUE',
  endpoint: 'https://s3.example-region-1.store.example.test',
  bucket: 'example-downloads',
  region: 'example-region-1',
};
const VERSIONS = [
  { key: 'app/1.0/app.tar.gz', id: '4_zexample_f1_d1', size: 100, at: '2026-12-04T06:21:46.000Z' },
  { key: 'app/1.0/app.tar.gz.b3', id: '4_zexample_f2_d2', size: 65, at: '2026-12-04T06:22:22.000Z' },
  { key: 'app/1.0/notes & more.txt', id: '4_zexample_f3_d3', size: 7, at: '2026-12-04T06:23:00.000Z' },
];

// A store of versions that answers what S3 ListObjectVersions answers, and keeps every request it was sent.
function fakeStore({ refuse = 0 } = {}) {
  const sent: { method: string; url: string; authorization: string }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    sent.push({ method: String(init.method), url, authorization: headers.authorization });
    assert.equal(init.redirect, 'error');
    if (refuse) return new Response(null, { status: refuse });
    const target = new URL(url);
    assert.equal(target.pathname, `/${STORE.bucket}`);
    assert.equal(target.searchParams.has('versions'), true);
    const prefix = target.searchParams.get('prefix') ?? '';
    const most = Number(target.searchParams.get('max-keys'));
    const after = target.searchParams.get('key-marker') ?? '';
    const all = VERSIONS.filter(one => one.key.startsWith(prefix) && one.key > after);
    const page = all.slice(0, most);
    const blocks = page.map(one => `<Version><Key>${one.key.replace(/&/g, '&amp;')}</Key><VersionId>${one.id}</VersionId><IsLatest>true</IsLatest><LastModified>${one.at}</LastModified><ETag>"x"</ETag><Size>${one.size}</Size></Version>`).join('');
    const marker = '<DeleteMarker><Key>app/1.0/gone.txt</Key><VersionId>4_zexample_marker</VersionId><IsLatest>true</IsLatest><LastModified>2026-12-04T06:24:00.000Z</LastModified></DeleteMarker>';
    const more = all.length > most;
    const next = more ? `<NextKeyMarker>${page.at(-1)!.key}</NextKeyMarker><NextVersionIdMarker>${page.at(-1)!.id}</NextVersionIdMarker>` : '';
    return new Response(`<?xml version="1.0"?><ListVersionsResult><IsTruncated>${more}</IsTruncated>${next}${blocks}${marker}</ListVersionsResult>`, { status: 200 });
  };
  return { sent, fetchImpl };
}

test('the versions under a prefix come back as name, file id, size and upload time, and a delete marker is left out', async () => {
  const store = fakeStore();
  const answer = await listFileVersions({ store: 'downloads-store', prefix: 'app/1.0/' }, { store: STORE, fetchImpl: store.fetchImpl, now: new Date('2026-12-04T08:00:00Z') });
  assert.deepEqual(answer, {
    store: 'downloads-store',
    prefix: 'app/1.0/',
    versions: [
      { name: 'app/1.0/app.tar.gz', file_id: '4_zexample_f1_d1', size: 100, uploaded_at: '2026-12-04T06:21:46.000Z' },
      { name: 'app/1.0/app.tar.gz.b3', file_id: '4_zexample_f2_d2', size: 65, uploaded_at: '2026-12-04T06:22:22.000Z' },
      { name: 'app/1.0/notes & more.txt', file_id: '4_zexample_f3_d3', size: 7, uploaded_at: '2026-12-04T06:23:00.000Z' },
    ],
    truncated: false,
    next_key_marker: null,
    next_version_id_marker: null,
  });
  assert.equal(store.sent.length, 1);
  assert.equal(store.sent[0].method, 'GET');
  assert.ok(store.sent[0].url.startsWith(`${STORE.endpoint}/${STORE.bucket}?`), store.sent[0].url);
  assert.match(store.sent[0].authorization, /Credential=EXAMPLEKEYID\/20261204\/example-region-1\/s3\/aws4_request/);
  assert.ok(!JSON.stringify(answer).includes(STORE.secret) && !JSON.stringify(answer).includes(STORE.endpoint) && !JSON.stringify(answer).includes(STORE.bucket));
});

test('a page that is cut says where the next one starts, and asking from there answers the rest', async () => {
  const store = fakeStore();
  const first = await listFileVersions({ store: 'downloads-store', prefix: 'app/1.0/', max_keys: 2 }, { store: STORE, fetchImpl: store.fetchImpl });
  assert.equal(first.versions.length, 2);
  assert.equal(first.truncated, true);
  assert.equal(first.next_key_marker, 'app/1.0/app.tar.gz.b3');
  const rest = await listFileVersions({ store: 'downloads-store', prefix: 'app/1.0/', max_keys: 2, key_marker: first.next_key_marker!, version_id_marker: first.next_version_id_marker! }, { store: STORE, fetchImpl: store.fetchImpl });
  assert.deepEqual(rest.versions.map(one => one.name), ['app/1.0/notes & more.txt']);
  assert.equal(rest.truncated, false);
});

test('a refused key stops with words that say the vault key is not current, and a failing store says its status', async () => {
  await assert.rejects(listFileVersions({ store: 'downloads-store', prefix: 'app/' }, { store: STORE, fetchImpl: fakeStore({ refuse: 403 }).fetchImpl }), /refused the held key \(403\).*downloads-store/);
  await assert.rejects(listFileVersions({ store: 'downloads-store', prefix: 'app/' }, { store: STORE, fetchImpl: fakeStore({ refuse: 503 }).fetchImpl }), /answered 503/);
});

test('no prefix, no key, a bad bucket or region or an endpoint that is not an https root sends nothing', async () => {
  const store = fakeStore();
  const run = (input: object, held: Partial<HeldStore>) => listFileVersions(input, { store: { ...STORE, ...held }, fetchImpl: store.fetchImpl });
  await assert.rejects(run({ store: 'x' }, {}), /Name the prefix/);
  await assert.rejects(run({ store: 'x', prefix: 'a/' }, { keyId: '' }), /No key for x/);
  await assert.rejects(run({ store: 'x', prefix: 'a/' }, { secret: '' }), /No key for x/);
  await assert.rejects(run({ store: 'x', prefix: 'a/' }, { bucket: 'A_B' }), /no valid bucket/);
  await assert.rejects(run({ store: 'x', prefix: 'a/' }, { region: '' }), /no valid region/);
  await assert.rejects(run({ store: 'x', prefix: 'a/' }, { endpoint: 'http://s3.example.test' }), /https address/);
  assert.equal(store.sent.length, 0);
});

test('a legitimate empty page is distinguishable from an invalid upstream response', async () => {
  const input = { store: 'downloads-store', prefix: 'app/' };
  const run = (xml: string) => listFileVersions(input, { store: STORE, fetchImpl: async () => new Response(xml, { status: 200 }) });
  const empty = await run('<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListVersionsResult>');
  assert.deepEqual(empty.versions, []);
  assert.equal(empty.truncated, false);
  await assert.rejects(run('<html>upstream unavailable</html>'), /invalid file-version listing/);
  await assert.rejects(run('<ListVersionsResult></ListVersionsResult>'), /valid truncation flag/);
  await assert.rejects(run('<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>a</Key><Size>not-a-size</Size></Version></ListVersionsResult>'), /invalid file version/);
  await assert.rejects(run('<ListVersionsResult><IsTruncated>true</IsTruncated></ListVersionsResult>'), /without a next key marker/);
  const zero = await run('<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>a</Key><VersionId>v1</VersionId><Size>0</Size><LastModified>2026-12-07T00:00:00Z</LastModified></Version></ListVersionsResult>');
  assert.equal(zero.versions[0].size, 0);
});

test('incomplete version tags and missing version pagination markers never look like a successful listing', async () => {
  const run = (body: string, truncated = false) => listFileVersions({ store: 'downloads-store', prefix: 'app/' }, {
    store: STORE,
    fetchImpl: async () => new Response(`<ListVersionsResult><IsTruncated>${truncated}</IsTruncated>${body}</ListVersionsResult>`),
  });
  await assert.rejects(run('<Version><Key>app/a</Key>'), /invalid file version/);
  await assert.rejects(run('<Version/>'), /invalid file version/);
  await assert.rejects(run('<Version><Version><Key>app/a</Key></Version></Version>'), /invalid file version/);
  await assert.rejects(run('<NextKeyMarker>app/a</NextKeyMarker>', true), /without a next version marker/);
  await assert.rejects(run('<NextKeyMarker>app/a</NextKeyMarker><NextVersionIdMarker/>', true), /without a next version marker/);
});

test('two versions of one key across pages preserve the version marker in the second request', async () => {
  const sent: URL[] = [];
  const fetchImpl = async (url: string) => {
    const target = new URL(url);
    sent.push(target);
    const second = sent.length === 2;
    const id = second ? 'older' : 'newer';
    const marker = second ? '' : '<NextKeyMarker>app/a&amp;b</NextKeyMarker><NextVersionIdMarker>newer</NextVersionIdMarker>';
    return new Response(`<ListVersionsResult><IsTruncated>${!second}</IsTruncated>${marker}<Version><Key>app/a&amp;b</Key><VersionId>${id}</VersionId><Size>0</Size><LastModified>2026-12-07T00:00:00Z</LastModified></Version></ListVersionsResult>`);
  };
  const first = await listFileVersions({ store: 'downloads-store', prefix: 'app/', max_keys: 1 }, { store: STORE, fetchImpl });
  assert.equal(first.truncated, true);
  const second = await listFileVersions({ store: 'downloads-store', prefix: 'app/', max_keys: 1, key_marker: first.next_key_marker!, version_id_marker: first.next_version_id_marker! }, { store: STORE, fetchImpl });
  assert.equal(sent[1].searchParams.get('key-marker'), 'app/a&b');
  assert.equal(sent[1].searchParams.get('version-id-marker'), 'newer');
  assert.deepEqual([...first.versions, ...second.versions].map(one => [one.name, one.file_id]), [['app/a&b', 'newer'], ['app/a&b', 'older']]);
  assert.equal(second.truncated, false);
});
