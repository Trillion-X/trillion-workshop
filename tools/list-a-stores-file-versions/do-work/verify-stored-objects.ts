// tools/list-a-stores-file-versions/do-work/verify-stored-objects.ts
//
// PURPOSE
//   A read-only projection of current object availability for a caller's expected key/length manifest.
//   ListObjectsV2 pages are read and compared here. Only counts, manifest indexes and numeric length
//   discrepancies leave this function; store names, prefixes, keys and provider cursors never do.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Only signed GET ListObjectsV2 requests are sent. No HEAD, write, removal or version listing.
//   2. The existing row's five held values and their existing host rights are used unchanged.
//      The engine's output filter is neither inspected nor weakened.
//   3. A missing index is reported only after an ordered page passes that expected key, or the
//      provider ends the listing. Unchecked indexes stay unchecked when a bound is reached.
//   4. Pagination tokens stay in this process. A later call resumes by an index into the same
//      caller-supplied sorted manifest, never by an encoded provider key or protected value.
//   5. Unknown errors, service bodies and untrusted response text never become output or logs.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { endpointOrigin, signRequest } from '../../read-objects-in-an-s3-store/do-work/read-objects.mjs';

export const MOST_EXPECTED = 20000;
export const MOST_MANIFEST_KEY_BYTES = 2 * 1024 * 1024;
export const MOST_PAGE_BYTES = 4 * 1024 * 1024;
export const MOST_PAGES = 64;
export const WALL_MS = 240000;

type Store = { keyId: string; secret: string; endpoint: string; bucket: string; region: string };
type Expected = { key: string; bytes: number };
type Verify = { expected: Expected[]; start_index?: number; max_pages?: number };
type Input = { store?: string; prefix: string; max_keys?: number; verify: Verify; key_marker?: string; version_id_marker?: string };
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type ObjectSize = { key: string; size: number };
type Options = { store: Store; fetchImpl?: Fetch; nowMs?: () => number };

export class InventoryRefused extends Error {
  constructor(code: string, message: string) { super(code + ': ' + message); this.name = 'InventoryRefused'; }
}

const invalidInput = () => new InventoryRefused('inventory_input', 'Give a nonempty prefix and a unique UTF-8-key-sorted expected manifest of keys and nonnegative safe-integer bytes; use valid page and index bounds.');
const invalidPage = () => new InventoryRefused('inventory_response', 'The store did not give a valid ordered ListObjectsV2 page. No complete availability proof was produced.');
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const validText = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && Buffer.byteLength(value, 'utf8') <= 1024 && Buffer.from(value, 'utf8').toString('utf8') === value;
const safeSize = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());

function checkedInput(input: Input) {
  const expected = input?.verify?.expected;
  const start = input?.verify?.start_index ?? 0;
  const pages = input?.verify?.max_pages ?? 16;
  const most = input?.max_keys ?? 1000;
  if (!validText(input?.prefix) || !Array.isArray(expected) || !expected.length || expected.length > MOST_EXPECTED
    || !Number.isSafeInteger(start) || start < 0 || start >= expected.length
    || !Number.isInteger(pages) || pages < 1 || pages > MOST_PAGES
    || !Number.isInteger(most) || most < 1 || most > 1000
    || input.key_marker !== undefined || input.version_id_marker !== undefined) throw invalidInput();
  let keyBytes = 0;
  let totalBytes = 0;
  for (let i = 0; i < expected.length; i++) {
    const one = expected[i];
    if (!one || !validText(one.key) || !one.key.startsWith(input.prefix) || !safeSize(one.bytes)
      || (i > 0 && compare(expected[i - 1].key, one.key) >= 0)) throw invalidInput();
    keyBytes += Buffer.byteLength(one.key, 'utf8');
    totalBytes += one.bytes;
    if (keyBytes > MOST_MANIFEST_KEY_BYTES || !Number.isSafeInteger(totalBytes)) throw invalidInput();
  }
  return { expected, start, pages, most };
}

function checkedOrigin(store: Store) {
  if (!store || typeof store.keyId !== 'string' || !store.keyId || typeof store.secret !== 'string' || !store.secret
    || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(store.bucket ?? '')
    || !/^[a-z0-9-]{1,40}$/.test(store.region ?? '')) {
    throw new InventoryRefused('inventory_store', 'The run needs the store key, bucket, endpoint and region in its existing held-value mounts.');
  }
  try { return endpointOrigin(store.endpoint); }
  catch { throw new InventoryRefused('inventory_store', 'The held store endpoint must be a valid HTTPS root.'); }
}

function xmlText(value: string) {
  return value.replace(/&([^;]+);/g, (_whole, entity: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (Object.hasOwn(named, entity)) return named[entity];
    const number = /^#x[0-9a-f]+$/i.test(entity) ? parseInt(entity.slice(2), 16)
      : /^#[0-9]+$/.test(entity) ? Number(entity.slice(1)) : -1;
    if (!Number.isInteger(number) || number < 0 || number > 0x10ffff || (number >= 0xd800 && number <= 0xdfff)) throw invalidPage();
    return String.fromCodePoint(number);
  });
}

function field(xml: string, name: string, required = true): string | null {
  const matches = [...xml.matchAll(new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>', 'g'))];
  if (matches.length === 0 && !required) return null;
  if (matches.length !== 1) throw invalidPage();
  return xmlText(matches[0][1]);
}

function parsePage(xml: string, prefix: string, after: string, most: number) {
  if (/<!DOCTYPE|<!ENTITY|<CommonPrefixes[ >]/i.test(xml)
    || !/^\s*(?:<\?xml[^?]*\?>\s*)?<ListBucketResult(?:\s[^>]*)?>[\s\S]*<\/ListBucketResult>\s*$/.test(xml)) throw invalidPage();
  const truncated = field(xml, 'IsTruncated');
  if (truncated !== 'true' && truncated !== 'false') throw invalidPage();
  if (field(xml, 'EncodingType') !== 'url') throw invalidPage();
  const blocks = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)];
  if (blocks.length !== (xml.match(/<Contents(?:\s|>)/g) || []).length
    || blocks.length !== (xml.match(/<\/Contents>/g) || []).length || blocks.length > most) throw invalidPage();
  const objects: ObjectSize[] = [];
  let previous = after;
  for (const [, block] of blocks) {
    let key: string;
    try { key = decodeURIComponent(field(block, 'Key')!); } catch { throw invalidPage(); }
    const sizeText = field(block, 'Size')!;
    const size = Number(sizeText);
    if (!validText(key) || !key.startsWith(prefix) || compare(key, previous) <= 0
      || !/^[0-9]+$/.test(sizeText) || !safeSize(size)) throw invalidPage();
    objects.push({ key, size });
    previous = key;
  }
  const count = field(xml, 'KeyCount', false);
  if (count !== null && (!/^[0-9]+$/.test(count) || Number(count) !== objects.length)) throw invalidPage();
  const token = field(xml, 'NextContinuationToken', false);
  if (truncated === 'true' && (!token || objects.length === 0)) throw invalidPage();
  return { objects, truncated: truncated === 'true', token };
}

async function pageText(response: Response) {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MOST_PAGE_BYTES || !response.body) {
    await response.body?.cancel();
    throw invalidPage();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const piece = await reader.read();
      if (piece.done) break;
      size += piece.value.byteLength;
      if (size > MOST_PAGE_BYTES) { await reader.cancel(); throw invalidPage(); }
      chunks.push(piece.value);
    }
  } catch (error) {
    if (error instanceof InventoryRefused) throw error;
    throw new InventoryRefused('inventory_request', 'The store response could not be read completely. Retry the unverified part of the manifest.');
  } finally { reader.releaseLock(); }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)); }
  catch { throw invalidPage(); }
}

async function checkStoredObjects(input: Input, {
  store, fetchImpl = fetch as Fetch, nowMs = Date.now,
}: Options) {
  const { expected, start, pages, most } = checkedInput(input);
  const origin = checkedOrigin(store);
  const started = nowMs();
  const missing: number[] = [];
  const mismatches: { index: number; expected_bytes: number; actual_bytes: number }[] = [];
  let index = start;
  let matched = 0;
  let matchedBytes = 0;
  let pagesRead = 0;
  let listed = 0;
  let stop: 'complete' | 'page_limit' | 'time_limit' = 'page_limit';
  let token: string | null = null;
  const seenTokens = new Set<string>();
  // A strict prefix of the next expected key is a lower UTF-8 key bound. This keeps a resumed
  // call close to its first unverified key without returning or accepting a provider cursor.
  const nearFirst = Array.from(expected[index].key).slice(0, -1).join('');
  const beforeFirst = start > 0 ? expected[start - 1].key : '';
  const firstAfter = compare(nearFirst, beforeFirst) > 0 ? nearFirst : beforeFirst;
  let lastKey = firstAfter;
  while (index < expected.length && pagesRead < pages) {
    const left = WALL_MS - (nowMs() - started);
    if (left < 1000) { stop = 'time_limit'; break; }
    const url = new URL('/' + encode(store.bucket), origin);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('encoding-type', 'url');
    url.searchParams.set('prefix', input.prefix);
    url.searchParams.set('max-keys', String(most));
    if (token) url.searchParams.set('continuation-token', token);
    else if (firstAfter) url.searchParams.set('start-after', firstAfter);
    let response: Response;
    try {
      const headers = signRequest({ method: 'GET', url: url.href, region: store.region, keyId: store.keyId, secret: store.secret, now: new Date(nowMs()) });
      response = await fetchImpl(url.href, { method: 'GET', headers: { ...headers, accept: 'application/xml' }, redirect: 'error', signal: AbortSignal.timeout(Math.min(30000, left)) });
    } catch {
      throw new InventoryRefused('inventory_request', 'The store request failed. Retry the unverified part of the manifest.');
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw new InventoryRefused('inventory_access', 'The store refused the held key. Check its existing access before retrying.');
      throw new InventoryRefused('inventory_status', 'The store did not accept the inventory request (HTTP ' + response.status + ').');
    }
    const page = parsePage(await pageText(response), input.prefix, lastKey, most);
    pagesRead++;
    listed += page.objects.length;
    for (const object of page.objects) {
      while (index < expected.length && compare(expected[index].key, object.key) < 0) missing.push(index++);
      if (index < expected.length && expected[index].key === object.key) {
        if (expected[index].bytes === object.size) { matched++; matchedBytes += object.size; }
        else mismatches.push({ index, expected_bytes: expected[index].bytes, actual_bytes: object.size });
        index++;
      }
    }
    if (!page.truncated) {
      while (index < expected.length) missing.push(index++);
      break;
    }
    if (index < expected.length) {
      if (!page.token || seenTokens.has(page.token)) throw invalidPage();
      seenTokens.add(page.token);
      token = page.token;
      lastKey = page.objects.at(-1)!.key;
    }
  }
  const complete = index === expected.length;
  if (complete) stop = 'complete';
  return {
    mode: 'expected_objects', manifest_objects: expected.length,
    checked_from: start, checked_to: index, checked_objects: index - start,
    matched_objects: matched, matched_bytes: matchedBytes,
    missing_objects: missing.length, missing_indexes: missing,
    length_mismatches: mismatches.length, mismatches,
    pages_read: pagesRead, listed_objects: listed,
    complete, stop, progress_made: index > start,
    next_index: complete ? null : index,
  };
}

// The CLI prints a thrown error's message. Keep every unexpected implementation/transport error
// behind this verification-only boundary as well: even cancellation can carry untrusted words.
export async function verifyStoredObjects(input: Input, options: Options) {
  try { return await checkStoredObjects(input, options); }
  catch (error) {
    if (error instanceof InventoryRefused) throw error;
    throw new InventoryRefused('inventory_internal', 'The inventory proof could not be completed. Retry the unverified part of the manifest.');
  }
}
