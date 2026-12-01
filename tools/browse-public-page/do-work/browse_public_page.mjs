import { realpathSync } from 'node:fs';
// Read one public page. What the page says (title, text, links and its own card) is read by the one page reader,
// ./page-facts.mjs. Where the request may go is not decided here: the engine runs this tool with may_reach, so
// Node's own fetch reaches only the engine's public-only proxy (NODE_USE_ENV_PROXY), which judges every address, every
// redirect and every address a name resolves to.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkedUrl, extractPage } from './page-facts.mjs';
import { walkArchive } from './walk-archive.mjs';
import { readTopComments } from '../../research-a-creator-or-topic/do-work/harvest-channels.mjs';

const MAX_BYTES = 2_000_000;
const WAIT_MS = 12_000;
const WINDOW_SIDE = 300;
const WORD_READERS = JSON.parse(readFileSync(new URL('./word-readers.json', import.meta.url), 'utf8'));
const TOO_LARGE = 'The page is larger than the 2 MB limit.';
const PAGE_MEDIA = ['text/html', 'application/xhtml+xml', 'text/plain'];
// A walk also reads sitemaps.
const WALK_MEDIA = [...PAGE_MEDIA, 'application/xml', 'text/xml'];

// One answer, its redirect not followed (readPublicPage judges and follows it), at most MAX_BYTES of body.
async function fetchOnce(url) {
  let response;
  try {
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(WAIT_MS),
      headers: { accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/xml;q=0.8,text/xml;q=0.8', 'user-agent': 'PublicPageReader/1.0' } });
  } catch { throw new Error('The public page could not be read.'); }
  const headers = Object.fromEntries(response.headers);
  if (Number(headers['content-length']) > MAX_BYTES) { await response.body?.cancel(); throw new Error(TOO_LARGE); }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw new Error(TOO_LARGE);
      chunks.push(chunk);
    }
  } catch (error) { throw error.message === TOO_LARGE ? error : new Error('The public page could not be read.'); }
  return { status: response.status, headers, body: Buffer.concat(chunks) };
}

// One checked page's bytes, decoded: { url, final_url, status, media, body }. A refusal carries the page's HTTP status as `status`.
export async function readBody(input, fetchPage = fetchOnce, accepted = PAGE_MEDIA) {
  let current = checkedUrl(input);
  for (let redirects = 0; redirects <= 5; redirects++) {
    const response = await fetchPage(current);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.headers.location) throw new Error('The page returned a redirect without a destination.');
      if (redirects === 5) throw new Error('The page redirected too many times.');
      const next = checkedUrl(new URL(response.headers.location, current).href);
      if (current.protocol === 'https:' && next.protocol === 'http:') throw new Error('HTTPS pages cannot redirect to an unencrypted HTTP page.');
      current = next;
      continue;
    }
    if (response.status < 200 || response.status >= 300) throw Object.assign(new Error(`The page returned HTTP ${response.status}.`), { status: response.status });
    const contentType = response.headers['content-type'] ?? 'text/html';
    const media = contentType.split(';')[0].trim().toLowerCase();
    if (!accepted.includes(media)) throw new Error('The address did not return an HTML or plain-text page.');
    if (response.body.length > MAX_BYTES) throw new Error(TOO_LARGE);
    const charset = /charset\s*=\s*["']?([a-z0-9._-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
    let decoder;
    try { decoder = new TextDecoder(charset, { fatal: false }); } catch { decoder = new TextDecoder(); }
    return { url: input, final_url: current.href, status: response.status, media, body: decoder.decode(response.body) };
  }
  throw new Error('The page redirected too many times.');
}

const factsOf = page => ({ url: page.url, final_url: page.final_url, status: page.status, ...extractPage(page.body, new URL(page.final_url), page.media === 'text/plain') });

export async function readPublicPage(input, fetchPage = fetchOnce) {
  return factsOf(await readBody(input, fetchPage));
}

/** The same read of the start page, plus the walk of its archive (./walk-archive.mjs) when `walk` is asked for: the start page's facts with `walk` added. */
export async function readPublicPageOrArchive(input, fetchPage = fetchOnce, sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))) {
  if (input.around !== undefined) return windowsAround(input.around, fetchPage);
  if (input.walk === undefined) return readPublicPage(input.url, fetchPage);
  const { first, walk } = await walkArchive(input.url, input.walk, { read: address => readBody(address, fetchPage, WALK_MEDIA), sleep });
  // A sitemap has no words of its own: its start-page facts are the empty read.
  const start = first.media.endsWith('xml') ? { ...first, body: '', media: 'text/plain' } : first;
  return { ...factsOf(start), walk };
}

/** How an address is read, from its kind (word-readers.json): { read, at, id }, `at` the address the reader reads
 *  (without the kind's id field) and `id` that field's value; an address of no kind is read as a page. */
export function readerOf(address, readers = WORD_READERS) {
  const url = URL.canParse(address) ? new URL(address) : null;
  const kind = url && readers.kinds.find(row => row.hosts.includes(url.hostname) && url.pathname === row.path && url.searchParams.has(row.id));
  if (!kind) return { read: readers.otherwise, at: address, id: null };
  const id = url.searchParams.get(kind.id);
  url.searchParams.delete(kind.id);
  return { read: kind.read, at: url.href, id };
}

// The readers a kind may name: `load` reads what lives at an address once, `words` picks the words of one item from it.
const READS = {
  page: { load: (at, { fetchPage }) => readPublicPage(at, fetchPage).then(page => page.text), words: text => text },
  comment: {
    load: (at, { readComments }) => readComments(at, WORD_READERS.comments_read_at_most),
    words: (comments, { at, id }) => {
      const found = comments.find(comment => comment?.id === id);
      if (typeof found?.text !== 'string') throw new Error(`The comment ${id} is not among the first ${WORD_READERS.comments_read_at_most} top comments of ${at}.`);
      return found.text;
    },
  },
};

// For each item, the words where item[address] lives (a page's text, or the one comment the address names: readerOf)
// around the first exact occurrence of item[text]: WINDOW_SIDE characters on each side, case and quote marks as they are
// there. The item comes back with its own fields and three more: text (the words looked for), window ("" when the words
// are not there or cannot be read) and error (null, or why). Each place is read once, however many items name it.
export async function windowsAround(around, fetchPage = fetchOnce, readComments = readTopComments) {
  const { items = [], address: addressField, text: textField } = around;
  if (!addressField || !textField) throw new Error('around needs the name of its address field and of its text field.');
  const loaded = new Map();
  const readOnce = address => {
    const reader = readerOf(address);
    const reads = READS[reader.read];
    const key = `${reader.read} ${reader.at}`;
    if (!loaded.has(key)) loaded.set(key, reads.load(reader.at, { fetchPage, readComments }));
    return loaded.get(key).then(found => reads.words(found, reader));
  };
  const windows = await Promise.all(items.map(async item => {
    const text = item?.[textField];
    try {
      if (typeof text !== 'string' || text === '') throw new Error('The text to find is empty.');
      const page = await readOnce(item[addressField]);
      const at = page.indexOf(text);
      const window = at === -1 ? '' : page.slice(Math.max(0, at - WINDOW_SIDE), at + text.length + WINDOW_SIDE);
      return { ...item, text, window, error: at === -1 ? 'The text is not on the page.' : null };
    } catch (error) {
      return { ...item, text: typeof text === 'string' ? text : '', window: '', error: error.message };
    }
  }));
  return { windows };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(await readPublicPageOrArchive(input)) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message }) + '\n');
    process.exitCode = 2;
  }
}
