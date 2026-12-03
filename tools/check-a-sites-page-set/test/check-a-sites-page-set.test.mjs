import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkPageSet, countMatching, linksNeeded, missingFromPageSet, placesOf, reportOf, routeTest, rowsReaderOf,
} from '../do-work/check-a-sites-page-set.mjs';

const ORIGIN = 'https://example.com';
const row = (fields) => ({ status: 'live', min_count: 1, count_from: null, linked_from: [], ...fields });
const page = (nav, footer, body = []) => {
  const links = (hrefs) => hrefs.map((href) => `<a href="${href}">x</a>`).join('');
  return `<header>${links(nav)}</header><main>${links(body)}</main><footer>${links(footer)}</footer>`;
};

test('a route pattern matches one path part per part, and * every link', () => {
  assert.ok(routeTest('/compare/<address>')('/compare/one-vs-another'));
  assert.ok(!routeTest('/compare/<address>')('/compare'));
  assert.ok(!routeTest('/compare/<address>')('/compare/a/b'));
  assert.ok(routeTest('/')('/'));
  assert.equal(countMatching(['/compare/a', 'https://example.com/compare/a', '/compare/b?x=1', 'https://other.com/compare/c'], '/compare/<address>', ORIGIN), 2);
  assert.equal(countMatching(['/a', '/a', 'https://other.com/'], '*', ORIGIN), 2);
  assert.equal(linksNeeded(row({ route_pattern: '/compare' }), 500), 1);
  assert.equal(linksNeeded(row({ route_pattern: '/compare/<a>', min_count: 130 }), 133), 133);
  assert.equal(linksNeeded(row({ route_pattern: '*', min_count: 13 }), null), 13);
  assert.deepEqual(placesOf(page(['/n'], ['/f'], ['/b'])), { nav: ['/n'], footer: ['/f'], home: ['/b'] });
  const marked = '<header><a href="/other">Other</a></header><header data-site-nav><a href="/nav">Nav</a></header><footer data-site-footer><a href="/foot">Footer</a></footer><footer><a href="/caption">Caption</a></footer>';
  assert.deepEqual(placesOf(marked, true), { nav: ['/nav'], footer: ['/foot'], home: ['/other', '/caption'] });
});

const comparisons = ['/compare/a', '/compare/b', '/compare/c'];
const SITE = {
  '/': { status: 200, type: 'text/html', text: page(['/compare'], ['/about']) },
  '/compare': { status: 200, type: 'text/html', text: page(['/compare'], ['/about', ...comparisons], comparisons) },
  '/about': { status: 404, type: 'text/html', text: '' },
  '/sitemap.xml': { status: 200, type: 'application/xml', text: ['/', '/compare', '/compare/a'].map((path) => `<loc>${ORIGIN}${path}</loc>`).join('') },
  '/llms.txt': { status: 200, type: 'text/plain', text: `- [Compare](${ORIGIN}/compare)` },
};
const ROWS = [
  row({ page_type: 'compare_hub', route_pattern: '/compare', example_path: '/compare', linked_from: ['nav', 'sitemap', 'llms'] }),
  row({ page_type: 'compare_detail', route_pattern: '/compare/<address>', example_path: '/compare', linked_from: ['footer', 'sitemap'], min_count: 2, count_from: '/compare' }),
  row({ page_type: 'about', route_pattern: '/about', example_path: '/about', linked_from: ['footer'] }),
  row({ page_type: 'gone', route_pattern: '/gone', example_path: '/gone', status: 'replaced', replaced_by: 'about' }),
];
const MISSING = [
  'about: /about answers 404, not 200.',
  'compare_detail: the footer of / links 0 of /compare/<address>, needs 3 (/compare lists 3).',
  'compare_detail: /sitemap.xml lists 1 of /compare/<address>, needs 3 (/compare lists 3).',
];
const read = async (path) => SITE[path] ?? { status: 404, type: 'text/html', text: '' };

test('the check names each missing page, footer link and sitemap entry, counting from the rows\' own list page', async () => {
  assert.deepEqual(await missingFromPageSet({ rows: ROWS, origin: ORIGIN, read }), MISSING);
});

test('each requested place must link the listed paths even when its link count is unchanged', async () => {
  const swapped = ['/compare/a', '/compare/b', '/compare/unlisted'];
  const pages = {
    '/': { ...SITE['/'], text: page(['/compare'], swapped) },
    '/sitemap.xml': { ...SITE['/sitemap.xml'], text: swapped.map((path) => `<loc>${ORIGIN}${path}</loc>`).join('') },
  };
  const readSwapped = async (path) => pages[path] ?? read(path);
  assert.deepEqual(await missingFromPageSet({ rows: [ROWS[1]], origin: ORIGIN, read: readSwapped }), [
    'compare_detail: the footer of / is missing /compare/c, listed by /compare.',
    'compare_detail: /sitemap.xml is missing /compare/c, listed by /compare.',
  ]);
});

test('shared chrome checks every unique local sitemap page and live example as real HTML elements', async () => {
  const shared = '<header data-site-nav="">Site</header><footer data-site-footer><a class="site-footer__cta" href="/join">Join</a></footer>';
  const html = (text) => ({ status: 200, type: 'text/html; charset=utf-8', text });
  const pages = new Map([
    ['/', html(`${shared}<a class="cta" data-button-face="primary" href="/join">Join</a>`)],
    ['/confirm', html(`${shared}<button type="button" aria-controls="detail">Show</button>`)],
    ['/articles/one', html(`<!-- ${shared} --><script>const frame = '${shared}';</script><header>Story</header><footer>Legacy</footer><a href='/join' class='doc-button'>Join</a><button type='submit' aria-label='Send > now'>Send</button>`)],
    ['/articles/two', html(`<header data-site-nav>Site</header>${shared}`)],
    ['/moved', { status: 308, type: '', text: '' }],
    ['/plain.txt', { status: 200, type: 'text/plain', text: '' }],
  ]);
  const sitemap = ['/articles/one', '/articles/one?x=1', '/articles/two', '/moved', '/plain.txt'].map((path) => `<loc>${ORIGIN}${path}</loc>`).join('');
  pages.set('/sitemap.xml', { status: 200, type: 'application/xml', text: `${sitemap}<loc>https://elsewhere.example/article</loc>` });
  const reads = [];
  const read = async (path) => {
    reads.push(path);
    return pages.get(path);
  };
  const rows = [row({ page_type: 'confirm', route_pattern: '/confirm', example_path: '/confirm' })];
  assert.deepEqual(await missingFromPageSet({ rows, origin: ORIGIN, read, sharedChrome: true }), [
    '/articles/one: expected one shared site navigation; found 0.',
    '/articles/one: expected one shared site footer; found 0.',
    '/articles/one: a "/join" has no shared button face.',
    '/articles/one: button "Send > now" has no shared button face.',
    '/articles/two: expected one shared site navigation; found 2.',
    '/moved: sitemap page answers 308, not 200.',
  ]);
  assert.deepEqual(reads, ['/confirm', '/', '/sitemap.xml', '/articles/one', '/articles/two', '/moved', '/plain.txt']);
});

test('a site that requests shared chrome coverage cannot pass with an unavailable sitemap', async () => {
  const read = async (path) => path === '/'
    ? { status: 200, type: 'text/html', text: '<header data-site-nav></header><footer data-site-footer></footer>' }
    : { status: 503, type: 'text/plain', text: '' };
  assert.deepEqual(await missingFromPageSet({ rows: [], origin: ORIGIN, read, sharedChrome: true }), [
    '/sitemap.xml: shared chrome coverage could not read the public page list (503).',
  ]);
});

test('a site is checked from its rows alone: its site_page_sets row names the origin and the database of its page types', async () => {
  const asked = [];
  const readSql = (database, sql, params) => {
    asked.push({ database, table: sql.match(/from public\.(\w+)/)[1], params });
    if (sql.includes('site_page_sets')) return [{ site: 'example.com', origin: `${ORIGIN}/`, page_types_database: 'example_for_who_runs_it', site_database: 'example_for_who_uses_it' }];
    // A reader may answer the text[] column as JSON text; the check reads it as a list either way.
    return ROWS.map((one, at) => ({ ...one, linked_from: at % 2 ? JSON.stringify(one.linked_from) : one.linked_from, min_count: String(one.min_count) }));
  };
  const checked = await checkPageSet({ site: 'example.com', store: 'example_account_store', readSql, read });
  assert.deepEqual(asked, [
    { database: 'example_account_store', table: 'site_page_sets', params: ['example.com'] },
    { database: 'example_for_who_runs_it', table: 'site_page_types', params: ['example.com'] },
  ]);
  assert.equal(checked.origin, ORIGIN);
  assert.equal(checked.site_database, 'example_for_who_uses_it');
  assert.deepEqual(checked.missing, MISSING);
  assert.match(reportOf(checked, ORIGIN), /misses 3 thing\(s\) of the page set of example\.com \(4 page types in example_for_who_runs_it/);
  assert.match(reportOf({ ...checked, missing: [] }, ORIGIN), /serves every page type of example\.com/);
});

test('a site with no store named, no site_page_sets row, or no live page types, is refused with what to add', async () => {
  await assert.rejects(checkPageSet({ site: 'x', readSql: () => [], read }), /--store DATABASE/);
  await assert.rejects(checkPageSet({ site: 'none.example', store: 'a_store', readSql: () => [], read }), /has no site_page_sets row for none\.example/);
  const noneLive = (database, sql) => (sql.includes('site_page_sets')
    ? [{ site: 'x', origin: ORIGIN, page_types_database: 'x_db', site_database: 'x_db' }]
    : [{ ...ROWS[3], linked_from: [] }]);
  await assert.rejects(checkPageSet({ site: 'x', store: 'a_store', readSql: noneLive, read }), /holds no live page types for x/);
});

test('the row reader is a program the caller names; with none named the check says how to name one', () => {
  assert.throws(() => rowsReaderOf(undefined), /--read-rows-with/);
  assert.throws(() => rowsReaderOf([]), /--read-rows-with/);
  const echo = rowsReaderOf([process.execPath, '-e', 'const r = JSON.parse(process.argv.at(-1)); console.log(JSON.stringify({ result: { rows: [{ database: r.database, sql: r.sql, params: r.params }] } }))']);
  assert.deepEqual(echo('db', 'select $1', ['a']), [{ database: 'db', sql: 'select $1', params: ['a'] }]);
  const refused = rowsReaderOf([process.execPath, '-e', 'console.log(JSON.stringify({ error: { message: "no such database" } }))']);
  assert.throws(() => refused('db', 'select 1', []), /db could not be read: no such database/);
});
