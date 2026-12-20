// tools/list-a-stores-file-versions/do-work/list-file-versions.ts
//
// PURPOSE
//   The container tool `tool:list-a-stores-file-versions` (what-this-tool-does-and-how-to-run-it.json): lists the file versions
//   under one prefix of an S3-compatible store the person keeps in their vault (Backblaze B2, Cloudflare R2, any store that speaks
//   S3 ListObjectVersions) as { name, file_id, size, uploaded_at }. On Backblaze B2 the S3 version id is the file's B2 file id,
//   the id a download by file id (b2_download_file_by_id) takes, which a release pins so a pinned download never moves when a key
//   is put again. tool:put-an-object-in-an-s3-store answers no file id, so a release had to read the vault by hand and call
//   Backblaze's own API (Dec 4 2026, Files 0.1.27 and 0.1.28); this tool is that step, opened the way the put and remove tools
//   open the store.
//
// NON-NEGOTIABLE INVARIANTS
//   1. It only reads: one signed GET of the bucket's versions, never a write or a removal.
//   2. The store is named by the input's `store`; its five vault values (`<store>-key-id`, `-secret`, `-endpoint`, `-bucket`,
//      `-region`) are mounted by the engine on descriptors 3 to 7 of this one process and never in its input. The request goes
//      to the store's own endpoint only (the read tool's `endpointOrigin`), signed by the read tool's `signRequest`.
//   3. No answer, error or log holds a key value, a signature, the endpoint or the bucket: the engine withholds a whole output
//      that holds a held value.
//   4. A delete marker is not a file version and is not listed.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { endpointOrigin, signRequest } from '../../read-objects-in-an-s3-store/do-work/read-objects.mjs';

export const MOST_VERSIONS = 1000;
const MOUNT = { keyId: 3, secret: 4, endpoint: 5, bucket: 6, region: 7 };
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_NAME = /^[a-z0-9-]{1,40}$/;
const encodeRfc3986 = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

export type HeldStore = { keyId: string; secret: string; endpoint: string; bucket: string; region: string };
export type Input = { store?: string; prefix?: string; max_keys?: number; key_marker?: string; version_id_marker?: string };
export type FileVersion = { name: string; file_id: string; size: number; uploaded_at: string };
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const xmlText = (xml: string, tag: string) => {
  const found = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return found ? found[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&') : undefined;
};

// The versions of one ListObjectVersions page, delete markers left out.
export function parseVersions(xml: string) {
  // A successful HTTP status is not proof that the response is a version listing.
  // Never treat an upstream HTML/error response or malformed page as an empty bucket.
  if (!/<ListVersionsResult(?:\s[^>]*)?>[\s\S]*<\/ListVersionsResult>\s*$/.test(xml)) {
    throw new Error('The store returned an invalid file-version listing.');
  }
  const truncatedText = xmlText(xml, 'IsTruncated');
  if (truncatedText !== 'true' && truncatedText !== 'false') {
    throw new Error('The store returned a file-version listing without a valid truncation flag.');
  }
  // A version tag that cannot be paired must not disappear from a recovery listing.
  const versionTags = [...xml.matchAll(/<\/?Version(?=[\s/>])[^>]*>/g)].map(match => match[0]);
  if (versionTags.length % 2 !== 0 || versionTags.some((tag, index) => tag !== (index % 2 === 0 ? '<Version>' : '</Version>'))) {
    throw new Error('The store returned an incomplete or invalid file version.');
  }
  const versions: FileVersion[] = [...xml.matchAll(/<Version>([\s\S]*?)<\/Version>/g)].map(([, block]) => {
    const name = xmlText(block, 'Key');
    const file_id = xmlText(block, 'VersionId');
    const sizeText = xmlText(block, 'Size');
    const uploaded_at = xmlText(block, 'LastModified');
    const size = Number(sizeText);
    if (!name || !file_id || !sizeText || !/^\d+$/.test(sizeText) || !Number.isSafeInteger(size) || !uploaded_at) {
      throw new Error('The store returned an incomplete or invalid file version.');
    }
    return { name, file_id, size, uploaded_at };
  });
  const next_key_marker = xmlText(xml, 'NextKeyMarker') ?? null;
  const next_version_id_marker = xmlText(xml, 'NextVersionIdMarker') ?? null;
  if (truncatedText === 'true' && !next_key_marker) {
    throw new Error('The store returned a truncated file-version listing without a next key marker.');
  }
  // This request never sends a delimiter, so a truncated page must identify both the key and its version.
  if (truncatedText === 'true' && !next_version_id_marker) {
    throw new Error('The store returned a truncated file-version listing without a next version marker.');
  }
  return {
    versions,
    truncated: truncatedText === 'true',
    next_key_marker,
    next_version_id_marker,
  };
}

export async function listFileVersions(input: Input, { store, fetchImpl = fetch as Fetch, now = new Date() }: { store: HeldStore; fetchImpl?: Fetch; now?: Date }) {
  if (typeof store?.keyId !== 'string' || store.keyId === '' || typeof store.secret !== 'string' || store.secret === '') {
    throw new Error(`No key for ${input.store ?? 'that store'} was handed to this run. Keep the store's key in the vault first.`);
  }
  if (!BUCKET_NAME.test(store.bucket ?? '')) throw new Error('The store has no valid bucket name in the vault.');
  if (!REGION_NAME.test(store.region ?? '')) throw new Error('The store has no valid region in the vault.');
  const origin = endpointOrigin(store.endpoint);
  if (typeof input.prefix !== 'string' || input.prefix === '') throw new Error('Name the prefix to list, such as live-namespace/0.1.28-pool-cap/.');
  const most = Math.min(Math.max(1, Number(input.max_keys) || MOST_VERSIONS), MOST_VERSIONS);
  const url = new URL(`/${encodeRfc3986(store.bucket)}`, origin);
  url.searchParams.set('versions', '');
  url.searchParams.set('prefix', input.prefix);
  url.searchParams.set('max-keys', String(most));
  if (input.key_marker) url.searchParams.set('key-marker', input.key_marker);
  if (input.version_id_marker) url.searchParams.set('version-id-marker', input.version_id_marker);
  const headers = signRequest({ method: 'GET', url: url.href, region: store.region, keyId: store.keyId, secret: store.secret, now });
  const answer = await fetchImpl(url.href, { method: 'GET', headers: { ...headers, accept: '*/*' }, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (answer.status === 401 || answer.status === 403) {
    throw new Error(`The store refused the held key (${answer.status}). Keep a current key for ${input.store ?? 'the store'} in the vault.`);
  }
  if (!answer.ok) throw new Error(`The store answered ${answer.status} to the listing. Try again later.`);
  return { store: input.store ?? null, prefix: input.prefix, ...parseVersions(await answer.text()) };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const read = (descriptor: number) => { try { return readFileSync(descriptor, 'utf8').trim(); } catch { return ''; } };
  try {
    const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
    const store = { keyId: read(MOUNT.keyId), secret: read(MOUNT.secret), endpoint: read(MOUNT.endpoint), bucket: read(MOUNT.bucket), region: read(MOUNT.region) };
    console.log(JSON.stringify(await listFileVersions(input, { store })));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
