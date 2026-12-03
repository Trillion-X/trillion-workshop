import assert from 'node:assert/strict';
import test from 'node:test';
import { scanPublicVideoIds, youtubeIdOf } from '../do-work/scan.mjs';

const origin = 'https://example.com';
const privateId = 'secret_Vid0';
const trailerId = 'openTrailer';
const good = { origin, paths: ['/lesson'], protected_assets: [privateId, trailerId], public_assets: [trailerId] };
const answer = (body, type = 'text/html', options) => new Response(body, {
  ...options, headers: { 'content-type': type, ...options?.headers },
});

test('checks HTML, referenced JSON and same-site script chunks, reporting no private identifier', async () => {
  const seen = [];
  const proof = await scanPublicVideoIds({ ...good, citation_endpoint: '/target/cited-video' }, async href => {
    seen.push(href);
    const { pathname } = new URL(href);
    if (pathname === '/lesson') return answer(
      '<script src="/_next/static/chunk.js"></script><a data-passage="sample">Cite</a>' +
      '<script src="https://elsewhere.example/_next/static/no.js"></script>');
    if (pathname === '/_next/static/chunk.js') return answer('const acceptable = "' + trailerId + '"', 'text/javascript');
    return answer('{"video":"%73ecret_Vid0"}', 'application/json');
  });
  assert.equal(proof.passed, false);
  assert.deepEqual(proof.findings, [{ path: '/target/cited-video', status: 200, matches: 1 }]);
  assert.equal(seen.length, 3);
  assert.equal(JSON.stringify(proof).includes(privateId), false);
});

test('an explicit public trailer is allowed; an unread or unverified page never passes', async () => {
  assert.equal((await scanPublicVideoIds(good, async () => answer(trailerId))).passed, true);
  assert.equal((await scanPublicVideoIds(good, async () => answer('unavailable', 'text/plain', { status: 500 }))).passed, false);
  await assert.rejects(scanPublicVideoIds({ ...good, minimum_ids: 2 }, async () => answer('')), /Too few/);
  await assert.rejects(scanPublicVideoIds({ ...good, paths: ['//elsewhere.example/path'] }, async () => answer('')), /named origin/);
});

test('only YouTube addresses supply IDs and redirect loops yield unread evidence', async () => {
  assert.equal(youtubeIdOf('https://youtu.be/' + privateId), privateId);
  assert.equal(youtubeIdOf('https://example.com/watch?v=' + privateId), null);
  const proof = await scanPublicVideoIds(good, async href => answer('', 'text/plain', {
    status: 302, headers: { location: href.endsWith('/loop') ? '/lesson' : '/loop' },
  }));
  assert.equal(proof.passed, false);
  assert.deepEqual(proof.unread, [{ path: '/loop', why: 'redirect loop or limit' }]);
});
