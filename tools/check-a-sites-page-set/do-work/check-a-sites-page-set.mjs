// tools/check-a-sites-page-set/do-work/check-a-sites-page-set.mjs
//
// Purpose: a site's release never loses a page or a link silently. A site's page set is rows of `site_page_types` (one row per
// page type per site, in the database its site_page_sets row names), and this one check asks an origin, built or live, whether it
// still serves every live row:
//   - every row's example_path answers 200;
//   - every place in a row's linked_from links to the type: `sitemap` (/sitemap.xml), `llms` (/llms.txt), `nav` (the header
//     element of the homepage and of every page the rows name), `footer` (their last footer element) and `home` (the homepage
//     between its header and its footer).
// How many links a place must hold: a route_pattern with no part (written in angle brackets) needs one link. A pattern with a
// part needs every page of the type: at least min_count, and at least as many as its count_from page (the page that lists every
// page of the type, drawn live from its rows, such as /compare) links to. Each of those paths must also be present.
// `*` is every link of a place, and needs min_count of them. A page is read as the server sends it, the way a crawler reads it.
//
// Where a site is checked is a row too: site_page_sets (in the account's store) gives each site its origin, the database of its
// site_page_types rows and the database its pages read. Nothing is read from a settings file.
//
//   node check-a-sites-page-set.mjs --site NAME --store DATABASE --read-rows-with READER [--origin URL]
//       reads NAME's site_page_sets row from DATABASE (the account's own store, named by the caller), its site_page_types
//       rows, and checks the live origin; exits 1 with a plain list of what is missing.
//   import { checkPageSet } from '.../check-a-sites-page-set.mjs'
//       checkPageSet({ site, store, readSql, origin?, read?, sharedChrome? }) -> { site, origin, database, site_database, rows, missing }
//       `read(path)` answers { status, type, text } for a site path; a site's own release check passes the built release's
//       reader, so the same check reads a release before any computer serves it.
//       `sharedChrome: true` (CLI: --shared-chrome) checks the shared nav, footer, and buttons across all listed HTML pages.
//   As a container tool, the input JSON { origin, rows } arrives on stdin and { ok, missing } is printed on stdout; the origin is
//   asked through the public-address guard.
//
// The rows are read directly from Postgres by a reader program the caller names (code on the caller's computer runs directly,
// no engine is asked): the program takes tool:run-sql-in-my-database's own request as its last argument and prints that tool's
// answer, { result: { rows } }. On a computer where the vault's held connections are read by a local program, that program is
// the reader; no key is in this file or on its command line.
//   node check-a-sites-page-set.mjs --site NAME --store DATABASE --read-rows-with '["PROGRAM", "ARG", ...]'

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { nodePublicFetch } from '../../http-client/do-work/node-public-fetch.mjs';

export const PLACES = ['nav', 'footer', 'home', 'sitemap', 'llms'];

// Markup is only read here, never written: each element name is joined to its bracket where it is matched.
const LT = '<';
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PART = new RegExp(`${LT}[^>]+>`);
const PARTS = new RegExp(`(${LT}[^>]+>)`);

/** A test of a site path for a route pattern: a part in angle brackets stands for one path part, `*` for every link. */
export function routeTest(pattern) {
  if (pattern === '*') return () => true;
  const exact = new RegExp(`^${pattern.split(PARTS).map((piece) => (PART.test(piece) ? '[^/?#]+' : escape(piece))).join('')}$`);
  return (path) => path !== null && exact.test(path);
}

/** How many links of a type one place must hold: one for a single page, every page of the type for a pattern. */
export function linksNeeded(row, counted) {
  if (row.route_pattern === '*') return row.min_count;
  if (!PART.test(row.route_pattern)) return 1;
  return Math.max(row.min_count, counted ?? 0);
}

const decode = (href) => href.replace(/&amp;/g, '&').replace(/&#x2F;/gi, '/').replace(/&#47;/g, '/');

/** The site path of a link (no query or fragment), or null for a link to another origin. */
export function sitePath(href, origin) {
  try {
    const url = new URL(decode(href), `${origin}/`);
    return url.origin === new URL(origin).origin ? url.pathname : null;
  } catch { return null; }
}

const ANCHOR = new RegExp(`${LT}a\\b[^>]*?\\bhref\\s*=\\s*"([^"]*)"`, 'gi');
const element = (name) => new RegExp(`${LT}${name}\\b[\\s\\S]*?${LT}/${name}>`, 'gi');
const LOC = new RegExp(`${LT}loc>\\s*([^${LT}\\s]+)\\s*${LT}/loc>`, 'g');
const hrefsIn = (html) => [...html.matchAll(ANCHOR)].map((match) => match[1]);
const sitemapLinks = (text) => [...text.matchAll(LOC)].map((match) => match[1]);

// Match start tags while consuming comments and raw-text elements whole. Quoted attribute values can contain >.
const TAG = /<!--[\s\S]*?-->|<(script|style|textarea|title)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>|<([a-z][\w:-]*)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const BUTTON_CLASS = /(?:^|[-_])(btn|button)(?:$|[-_])/i;
const isHtml = (answer) => /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(answer.type ?? '');
const attributesOf = (attributes) => new Map([...attributes.matchAll(ATTRIBUTE)].map(([, key, double, single, plain]) => [key.toLowerCase(), double ?? single ?? plain ?? '']));

function missingSharedParts(html, path) {
  let nav = 0;
  let footer = 0;
  const buttons = new Set();
  for (const [, , name, attributes] of html.matchAll(TAG)) {
    if (!name) continue;
    const tag = name.toLowerCase();
    const attr = attributesOf(attributes);
    if (tag === 'header' && attr.has('data-site-nav')) nav++;
    if (tag === 'footer' && attr.has('data-site-footer')) footer++;
    const type = attr.get('type')?.toLowerCase();
    const isSubmit = (tag === 'button' && type !== 'button') || (tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(type));
    const buttonClass = (attr.get('class') ?? '').split(/\s+/).find((value) => BUTTON_CLASS.test(value));
    const isStyledButton = (tag === 'a' || tag === 'button') && buttonClass;
    if ((isSubmit || isStyledButton || attr.get('role')?.toLowerCase() === 'button') && !attr.get('data-button-face')?.trim()) {
      const label = attr.get('aria-label') || attr.get('href') || (buttonClass && `.${buttonClass}`) || type || tag;
      buttons.add(`${tag} ${JSON.stringify(label)}`);
    }
  }
  return [
    ...(nav === 1 ? [] : [`${path}: expected one shared site navigation; found ${nav}.`]),
    ...(footer === 1 ? [] : [`${path}: expected one shared site footer; found ${footer}.`]),
    ...[...buttons].map((button) => `${path}: ${button} has no shared button face.`),
  ];
}

async function missingChrome({ examples, origin, page, sitemap }) {
  const indexed = new Set(sitemap.status === 200 ? sitemapLinks(sitemap.text).map((link) => sitePath(link, origin)).filter(Boolean) : []);
  const paths = [...new Set(['/', ...examples, ...indexed])];
  const missing = sitemap.status === 200 ? [] : [`/sitemap.xml: shared chrome coverage could not read the public page list (${sitemap.status || sitemap.error}).`];
  // Keep a crawl of a sizeable sitemap from opening one connection per page at once.
  for (let start = 0; start < paths.length; start += 12) {
    const results = await Promise.all(paths.slice(start, start + 12).map(async (path) => {
      const answer = await page(path);
      if (indexed.has(path) && answer.status !== 200) return [`${path}: sitemap page answers ${answer.status || answer.error}, not 200.`];
      return answer.status === 200 && isHtml(answer) ? missingSharedParts(answer.text, path) : [];
    }));
    missing.push(...results.flat());
  }
  return missing;
}

function sharedRegion(regions, mark) {
  return regions.find((region) => {
    const start = region.matchAll(TAG).next().value;
    return start?.[3] && attributesOf(start[3]).has(mark);
  }) ?? '';
}

/** Read the links in the page header, footer and body. Shared chrome selects the marked regions. */
export function placesOf(html, sharedChrome = false) {
  const markup = sharedChrome ? html.replaceAll(TAG, (token, _raw, tag) => tag ? token : '') : html;
  const headers = markup.match(element('header')) ?? [];
  const footers = markup.match(element('footer')) ?? [];
  const nav = sharedChrome ? sharedRegion(headers, 'data-site-nav') : headers[0] ?? '';
  const footer = sharedChrome ? sharedRegion(footers, 'data-site-footer') : footers.at(-1) ?? '';
  const home = markup.replace(nav, '').replace(footer, '');
  return { nav: hrefsIn(nav), footer: hrefsIn(footer), home: hrefsIn(home) };
}

/** Distinct links of a list that a route pattern matches: site paths for a pattern, the links themselves for `*`. */
function matchingLinks(hrefs, pattern, origin) {
  if (pattern === '*') return new Set(hrefs.map(decode));
  const matches = routeTest(pattern);
  return new Set(hrefs.map((href) => sitePath(href, origin)).filter(matches));
}

export function countMatching(hrefs, pattern, origin) {
  return matchingLinks(hrefs, pattern, origin).size;
}

/**
 * What the origin misses of the rows, as plain lines (none when it serves them all). `read(path)` answers
 * `{ status, type, text }` for a site path; `rows` are the site's `site_page_types` rows.
 */
export async function missingFromPageSet({ rows, origin, read, sharedChrome = false }) {
  const live = rows.filter((row) => row.status === 'live');
  const asked = new Map();
  const page = (path) => {
    if (!asked.has(path)) asked.set(path, read(path).catch((error) => ({ status: 0, type: '', text: '', error: error.message })));
    return asked.get(path);
  };
  const missing = [];
  const examples = await Promise.all(live.map(async (row) => [row, await page(row.example_path)]));
  for (const [row, answer] of examples) {
    if (answer.status !== 200) missing.push(`${row.page_type}: ${row.example_path} answers ${answer.status || answer.error}, not 200.`);
  }
  // The pages whose header and footer are read: the homepage and every page the rows name that answers HTML.
  const pages = new Set(['/', ...examples.filter(([, answer]) => answer.status === 200 && isHtml(answer)).map(([row]) => row.example_path)]);
  const placed = new Map(await Promise.all([...pages].map(async (path) => [path, placesOf((await page(path)).text, sharedChrome)])));
  const lists = {
    sitemap: { path: '/sitemap.xml', links: sitemapLinks },
    // llms.txt names a page as a markdown link or as a bare address on its own line (each article's markdown copy).
    llms: { path: '/llms.txt', links: (text) => [...text.matchAll(/\]\((\/[^)\s]*)\)|(https?:\/\/[^)\s]+)/g)].map((match) => match[1] ?? match[2]) },
  };
  const listed = {};
  for (const [place, list] of Object.entries(lists)) {
    if (!live.some((row) => row.linked_from.includes(place))) continue;
    const answer = await page(list.path);
    if (answer.status !== 200) missing.push(`${list.path} answers ${answer.status || answer.error}, not 200.`);
    listed[place] = list.links(answer.text);
  }
  for (const row of live) {
    const baseline = row.count_from ? await page(row.count_from) : null;
    if (baseline && baseline.status !== 200) {
      missing.push(`${row.page_type}: the list at ${row.count_from} answers ${baseline.status || baseline.error}, not 200.`);
    }
    const required = baseline?.status === 200 ? matchingLinks(hrefsIn(baseline.text), row.route_pattern, origin) : null;
    const counted = required?.size ?? null;
    const need = linksNeeded(row, counted);
    const why = counted !== null && counted > row.min_count ? ` (${row.count_from} lists ${counted})` : '';
    const checkLinks = (hrefs, where, verb) => {
      const actual = matchingLinks(hrefs, row.route_pattern, origin);
      if (actual.size < need) {
        missing.push(`${row.page_type}: ${where} ${verb} ${actual.size} of ${row.route_pattern}, needs ${need}${why}.`);
        return;
      }
      if (!required) return;
      const absent = [...required].filter((path) => !actual.has(path));
      if (absent.length) {
        const examples = absent.slice(0, 5).join(', ');
        const more = absent.length > 5 ? ` and ${absent.length - 5} more` : '';
        missing.push(`${row.page_type}: ${where} is missing ${examples}${more}, listed by ${row.count_from}.`);
      }
    };
    for (const place of row.linked_from) {
      if (lists[place]) {
        checkLinks(listed[place], lists[place].path, 'lists');
        continue;
      }
      for (const [path, places] of placed) {
        if (place === 'home' && path !== '/') continue;
        checkLinks(places[place], `the ${place} of ${path}`, 'links');
      }
    }
  }
  if (sharedChrome) missing.push(...await missingChrome({ examples: pages, origin, page, sitemap: await page(lists.sitemap.path) }));
  return missing;
}

/** A reader of rows that runs a program: it is given tool:run-sql-in-my-database's request and prints the tool's answer. */
export function rowsReaderOf(command) {
  if (!Array.isArray(command) || !command.length) throw new Error('Name the program that reads rows: --read-rows-with \'["PROGRAM", "ARG", ...]\' (it takes tool:run-sql-in-my-database\'s request as its last argument).');
  return (database, sql, params) => {
    const out = execFileSync(command[0], [...command.slice(1), JSON.stringify({ database, sql, params })], { encoding: 'utf8', maxBuffer: 1 << 26 });
    const answer = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    if (!answer.result?.rows) throw new Error(`${database} could not be read: ${answer.error?.message ?? answer.error ?? 'no rows answered'}`);
    return answer.result.rows;
  };
}

/** Where a site is checked, from its site_page_sets row in the account's store. */
export function siteOf({ site, store, readSql }) {
  if (!store) throw new Error('Name the account\'s store that keeps the site_page_sets rows: --store DATABASE.');
  const [row] = readSql(store, 'select site, origin, page_types_database, site_database from public.site_page_sets where site = $1', [site]);
  if (!row) throw new Error(`${store} has no site_page_sets row for ${site}; add one naming its origin and the databases of its page types and its pages.`);
  return row;
}

/** The site's page types, read from the database its site_page_sets row names. */
export function readRows({ database, site, readSql }) {
  return readSql(database, 'select page_type, route_pattern, example_path, to_jsonb(linked_from) as linked_from, min_count, count_from, status, replaced_by from public.site_page_types where site = $1 order by page_type', [site])
    .map((row) => ({ ...row, linked_from: Array.isArray(row.linked_from) ? row.linked_from : JSON.parse(row.linked_from), min_count: Number(row.min_count) }));
}

/** A reader of a public origin through the public-address guard, as a crawler reads it (redirects are answered, not followed). */
// A page, a sitemap or an llms.txt may be large: up to 16 MB is read, and each request may take 30 seconds.
export const readOrigin = (origin, fetchPublic = nodePublicFetch({ maxBytes: 1 << 24, timeoutMs: 30000 })) => async (path) => {
  const answer = await fetchPublic(new URL(path, `${origin}/`).href, { redirect: 'manual', headers: { 'user-agent': 'check-a-sites-page-set', accept: 'text/html,application/xml,text/plain,*/*' }});
  return { status: answer.status, type: answer.headers.get('content-type') ?? '', text: await answer.text() };
};

/** The whole check of one site: its row, its page types, and what the origin (or the given reader) misses of them. */
export async function checkPageSet({ site, readSql, store, origin: askedOrigin, read, sharedChrome }) {
  const where = siteOf({ site, store, readSql });
  const origin = (askedOrigin ?? where.origin).replace(/\/$/, '');
  const rows = readRows({ database: where.page_types_database, site, readSql });
  if (!rows.some((row) => row.status === 'live')) throw new Error(`${where.page_types_database} holds no live page types for ${site}; nothing could be checked.`);
  const missing = await missingFromPageSet({ rows, origin, read: read ?? readOrigin(origin), sharedChrome });
  return { site, origin, database: where.page_types_database, site_database: where.site_database, rows, missing };
}

/** The plain report of one check, and whether it passed. */
export function reportOf({ site, database, rows, missing }, where) {
  return missing.length
    ? `${where} misses ${missing.length} thing(s) of the page set of ${site} (${rows.length} page types in ${database} site_page_types):\n${missing.map((line) => `- ${line}`).join('\n')}\n`
    : `${where} serves every page type of ${site} and links each where its row says (${rows.length} page types).\n`;
}

const argument = (name) => { const at = process.argv.indexOf(`--${name}`); return at >= 0 ? process.argv[at + 1] : undefined; };

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const site = argument('site');
  if (site) {
    const readWith = argument('read-rows-with');
    const checked = await checkPageSet({ site, readSql: rowsReaderOf(readWith && JSON.parse(readWith)), store: argument('store'), origin: argument('origin'), sharedChrome: process.argv.includes('--shared-chrome') });
    process.stdout.write(reportOf(checked, checked.origin));
    process.exit(checked.missing.length ? 1 : 0);
  }
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const origin = String(input.origin ?? '').replace(/\/$/, '');
  const missing = await missingFromPageSet({ rows: input.rows ?? [], origin, read: readOrigin(origin), sharedChrome: input.shared_chrome });
  process.stdout.write(`${JSON.stringify({ ok: missing.length === 0, missing })}\n`);
}
