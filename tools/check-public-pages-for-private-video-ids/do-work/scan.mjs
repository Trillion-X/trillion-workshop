import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { nodePublicFetch } from '../../http-client/do-work/node-public-fetch.mjs';
import { publicAddress } from '../../refuse-requests-to-private-addresses/public-address.mjs';

const idPattern = /^[A-Za-z0-9_-]{11}$/;
const maxAddresses = 350;

export function youtubeIdOf(address) {
  const value = String(address ?? '').trim();
  if (idPattern.test(value)) return value;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\./, '');
    const pathId = url.pathname.match(/^\/(?:embed|shorts|live)\/([^/]+)/)?.[1];
    const id = host === 'youtu.be' ? url.pathname.split('/')[1]
      : /(^|\.)youtube(-nocookie)?\.com$/.test(host) ? url.searchParams.get('v') ?? pathId : null;
    return id && idPattern.test(id) ? id : null;
  } catch {
    return null;
  }
}

function decoded(text) {
  return text.replace(/\\u00([\da-f]{2})|%([\da-f]{2})/gi, (_, escaped, percent) =>
    String.fromCharCode(Number.parseInt(escaped ?? percent, 16)));
}

function targetsIn(text) {
  return [...text.matchAll(/(?:href|src)=["']([^"'\s]+)["']|<loc>([^<]+)<\/loc>|["'(](\/target\/[^"'\\\s)<]+)|\((\/[^)\s]+|https?:\/\/[^)\s]+)\)/g)]
    .map(match => match.slice(1).find(Boolean).replace(/&amp;|\\u0026/g, '&'))
    .filter(target => !target.includes('${'));
}

const passagesIn = text => [
  ...[...text.matchAll(/data-passage="([^"]+)"/g)].map(match => match[1]),
  ...[...text.matchAll(/\\?"passage\\?"\s*:\s*\\?"([^"\\]+)/g)].map(match => match[1]),
];

/**
 * Read public HTML, text, script and JSON responses with no sign-in. A finding gives the
 * route and number of matches. The protected IDs and HTTP response bodies stay in this run.
 */
export async function scanPublicVideoIds({
  origin, paths, protected_assets, public_assets = [], minimum_ids = 1,
  reference_prefixes = ['/target/', '/_next/static/'], citation_endpoint,
}, fetchPage = nodePublicFetch({ maxBytes: 8 * 1024 * 1024, timeoutMs: 12000 })) {
  const start = new URL(publicAddress(origin));
  if (start.pathname !== '/' || start.search || start.hash) throw new Error('Give the site origin without a path or query.');
  if (!Array.isArray(paths) || !paths.length) throw new Error('Give the public page paths to review.');

  const allowed = new Set(public_assets.map(youtubeIdOf).filter(Boolean));
  const protectedIds = [...new Set(protected_assets.map(youtubeIdOf).filter(id => id && !allowed.has(id)))];
  if (protectedIds.length < minimum_ids) throw new Error('Too few protected video IDs were read to review the page.');

  const queue = new Map();
  const inspected = new Set();
  const findings = [];
  const unread = [];
  function enqueue(path, base, required = false, redirects = []) {
    let url;
    try { url = new URL(path, base); } catch { return; }
    if (url.origin !== start.origin || url.username || url.password) return;
    url.hash = '';
    if (inspected.has(url.href) || queue.has(url.href)) return;
    if (queue.size + inspected.size >= maxAddresses) {
      if (!unread.some(item => item.why === 'address limit')) unread.push({ path: '/', why: 'address limit' });
      return;
    }
    queue.set(url.href, { url, required, redirects });
  }
  for (const path of paths) {
    if (typeof path !== 'string' || !path.startsWith('/') || new URL(path, start).origin !== start.origin) {
      throw new Error('Review paths must be on the named origin.');
    }
    enqueue(path, start, true);
  }

  async function inspect({ url, required, redirects }) {
    try {
      const response = await fetchPage(url.href, { redirect: 'manual', headers: { 'user-agent': 'public-page-privacy-review' } });
      const type = response.headers.get('content-type') ?? '';
      const headers = [...response.headers.values()].join('\n');
      const likelyText = !/^(image|video|audio|font)\/|application\/octet-stream/i.test(type);
      const body = likelyText ? await response.text() : '';
      const content = decoded(decoded(headers + '\n' + body));
      const matches = protectedIds.filter(id => content.includes(id)).length;
      if (matches) findings.push({ path: url.pathname, status: response.status, matches });
      const redirect = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && redirect && new URL(redirect, url).origin === start.origin) {
        const destination = new URL(redirect, url);
        destination.hash = '';
        if (destination.href === url.href || redirects.includes(destination.href) || redirects.length >= 8) {
          unread.push({ path: url.pathname, why: 'redirect loop or limit' });
        } else {
          enqueue(destination, url, required, [...redirects, url.href]);
        }
      } else if (!response.ok && (required || ![401, 403, 405].includes(response.status))) {
        unread.push({ path: url.pathname, why: 'HTTP ' + response.status });
      }
      if (!response.ok) return;

      const isIndex = /xml|text\/plain/i.test(type);
      for (const target of targetsIn(body)) {
        const next = new URL(target, url);
        if (next.pathname === citation_endpoint && !next.searchParams.has('passage')) continue;
        if (isIndex || reference_prefixes.some(prefix => next.pathname.startsWith(prefix))) enqueue(next, url);
      }
      if (citation_endpoint) for (const passage of passagesIn(body)) {
        const endpoint = new URL(citation_endpoint, start);
        endpoint.searchParams.set('passage', passage);
        enqueue(endpoint, url);
      }
      if (/json/i.test(type)) {
        const still = JSON.parse(body).still;
        if (typeof still === 'string') enqueue(still, url);
      }
    } catch {
      unread.push({ path: url.pathname, why: 'request or response could not be read' });
    }
  }
  while (queue.size) {
    const batch = [...queue.entries()].slice(0, 8).map(([href, entry]) => {
      queue.delete(href);
      inspected.add(href);
      return entry;
    });
    await Promise.all(batch.map(inspect));
  }

  return {
    passed: findings.length === 0 && unread.length === 0,
    addresses: inspected.size,
    protected_count: protectedIds.length,
    findings,
    unread,
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const answer = await scanPublicVideoIds(JSON.parse(readFileSync(0, 'utf8')));
    process.stdout.write(JSON.stringify(answer) + '\n');
  } catch (error) {
    process.stderr.write(String(error.message).split('\n')[0] + '\n');
    process.exitCode = 1;
  }
}
