// tools/deploy-the-files-front/do-work/worker.mjs
//
// The Files front: a Cloudflare Worker that fetches one presigned byte-store URL with the caller's Range and streams the store's
// 206 back as it comes. Why: a store in the Bandwidth Alliance (Backblaze B2) does not bill bytes it sends to Cloudflare, so a
// Files range read sent through here costs no download fee (live-namespace src/account_files/front.rs is the reader's side).
//
// What it holds and refuses:
// - It holds no key. The reader presigns each GET (SigV4 query-string authentication, X-Amz-Expires 60 at most) with the vault's
//   day key and sends that URL in the `files-url` header; the range is its own unsigned header. A URL that is expired or
//   changed is the store's to refuse (403), and that answer is passed back.
// - It fetches only the one store and bucket it was deployed for. It holds their SHA-256 (STORE_ORIGIN_SHA256 of the
//   endpoint's origin, BUCKET_SHA256 of the bucket name), never the values: a URL whose origin or first path segment does not
//   hash to them is refused before any fetch, so it is no proxy for any other host or bucket. A URL that is not already in its
//   one canonical form (dot segments, a port, a user, a fragment) is refused, so what is checked is what is fetched.
// - Only GET, only one range `bytes=a-b` of at most MOST_RANGE_BYTES, never a redirect followed. A store answer that is not the
//   asked range (a 200 would be the whole object) is cancelled unread. Any other answer passes back with at most 16 KiB of its
//   body (the store's error Code and Message), never a header but its type.

const REFUSAL_BODY_BYTES = 16 * 1024;
const PASSED_HEADERS = ['content-range', 'content-length', 'content-type', 'etag', 'last-modified'];
const RANGE = /^bytes=(\d{1,15})-(\d{1,15})$/;

const refuse = (status, why) => new Response(JSON.stringify({ refused: why }), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'files-front-refused': why },
});

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The presigned store URL a request carries, or the refusal that answers it. */
export async function storeUrl(asked, env) {
  if (typeof asked !== 'string' || asked.length === 0 || asked.length > 4096) return { refusal: refuse(400, 'no-store-url') };
  let url;
  try { url = new URL(asked); } catch { return { refusal: refuse(400, 'no-store-url') }; }
  if (url.href !== asked || url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '' || url.hash !== '') {
    return { refusal: refuse(403, 'not-a-canonical-https-url') };
  }
  if (await sha256Hex(url.origin) !== env.STORE_ORIGIN_SHA256) return { refusal: refuse(403, 'not-the-store') };
  const [empty, bucket, ...key] = url.pathname.split('/');
  if (empty !== '' || !bucket || key.length === 0 || key.some(part => part === '') || await sha256Hex(bucket) !== env.BUCKET_SHA256) {
    return { refusal: refuse(403, 'not-in-the-bucket') };
  }
  const query = url.searchParams;
  const seconds = Number(query.get('X-Amz-Expires'));
  if (query.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256' || query.get('X-Amz-SignedHeaders') !== 'host' || !query.get('X-Amz-Signature')
    || !Number.isInteger(seconds) || seconds < 1 || seconds > 60) {
    return { refusal: refuse(403, 'not-a-presigned-minute') };
  }
  return { url };
}

/** The range a request asks, or the refusal that answers it. */
export function askedRange(range, env) {
  const match = RANGE.exec(range ?? '');
  const most = Number(env.MOST_RANGE_BYTES);
  if (!match) return { refusal: refuse(400, 'one-range-bytes-a-b') };
  const [first, last] = [Number(match[1]), Number(match[2])];
  if (last < first || last - first + 1 > most) return { refusal: refuse(400, 'range-past-its-bound') };
  return { range: match[0] };
}

/** At most `most` bytes of a body, the rest cancelled. */
async function boundedBody(body, most) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const pieces = [];
  let held = 0;
  while (held < most) {
    const { done, value } = await reader.read();
    if (done) break;
    pieces.push(value.subarray(0, most - held));
    held += Math.min(value.length, most - held);
  }
  await reader.cancel().catch(() => {});
  const out = new Uint8Array(held);
  let at = 0;
  for (const piece of pieces) { out.set(piece, at); at += piece.length; }
  return out;
}

/** One request: the store's ranged answer streamed back, or why not. */
export async function answer(request, env, fetchStore = fetch) {
  if (request.method !== 'GET') return refuse(405, 'get-only');
  const target = await storeUrl(request.headers.get('files-url'), env);
  if (target.refusal) return target.refusal;
  const asked = askedRange(request.headers.get('range'), env);
  if (asked.refusal) return asked.refusal;
  const stored = await fetchStore(target.url.href, { method: 'GET', headers: { range: asked.range }, redirect: 'manual' });
  if (stored.status === 206) {
    const headers = new Headers({ 'cache-control': 'no-store' });
    for (const name of PASSED_HEADERS) {
      const value = stored.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    // A body of the length the store declared, so the answer carries that Content-Length and streams as it comes.
    const length = Number(stored.headers.get('content-length'));
    const body = typeof FixedLengthStream === 'function' && Number.isSafeInteger(length) && stored.body
      ? stored.body.pipeThrough(new FixedLengthStream(length))
      : stored.body;
    return new Response(body, { status: 206, headers });
  }
  if (stored.status === 200) {
    await stored.body?.cancel().catch(() => {});
    return refuse(502, 'the-store-did-not-honour-the-range');
  }
  const said = await boundedBody(stored.body, REFUSAL_BODY_BYTES);
  const type = stored.headers.get('content-type');
  return new Response(said, { status: stored.status, headers: { 'cache-control': 'no-store', ...(type ? { 'content-type': type } : {}) } });
}

export default { fetch: (request, env) => answer(request, env) };
