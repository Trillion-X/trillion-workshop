// The service-lists leaf reading a site's sitemap (request.answer "sitemap"): every page address with its lastmod is
// one thing, entities are decoded, a sitemap index's child sitemaps are read as further pages, a page whose lastmod moves
// is told changed, a new page added, and an answer that is not a sitemap is refused by name. Made-up sites.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, readList, readSettings, sitemapOf } from '../do-work/mechanisms/service-lists.mjs';

const ROW = { where: 'shop.example', request: { url: 'https://shop.example/sitemap.xml', answer: 'sitemap' },
  shape: { items: 'urls', key: 'loc', print: ['loc', 'lastmod'], place: { value: 'published-pages' }, carry: { url: 'loc', lastmod: 'lastmod' },
    kinds: [{ change: 'added', kinds: ['page-published'] }, { change: 'changed', kinds: ['page-published'] }] }, list_is_whole: true };
const urlset = pages => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${pages.map(([loc, lastmod]) => `<url>\n<loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`).join('')}</urlset>`;
const site = answers => async url => ({ ok: true, status: 200, text: async () => answers[url] });

test('a sitemap is a list of page addresses with their lastmod, entities decoded', () => {
  assert.deepEqual(sitemapOf(urlset([['https://shop.example/a?x=1&amp;y=2', '2026-12-03'], ['https://shop.example/', null]])).urls,
    [{ loc: 'https://shop.example/a?x=1&y=2', lastmod: '2026-12-03' }, { loc: 'https://shop.example/', lastmod: null }]);
  assert.throws(() => sitemapOf('<!doctype html><html><body>Not found</body></html>'), /not a sitemap/);
});

test('a sitemap index reads each child sitemap as a further page', async () => {
  const fetch = site({
    'https://shop.example/sitemap.xml': '<sitemapindex><sitemap><loc>https://shop.example/pages.xml</loc></sitemap><sitemap><loc>https://shop.example/posts.xml</loc></sitemap></sitemapindex>',
    'https://shop.example/pages.xml': urlset([['https://shop.example/', '2026-12-01']]),
    'https://shop.example/posts.xml': urlset([['https://shop.example/posts/one', '2026-12-02']]),
  });
  const { items, whole } = await readList(readSettings(ROW), '', fetch);
  assert.deepEqual(items.map(item => item.loc), ['https://shop.example/', 'https://shop.example/posts/one']);
  assert.equal(whole, true);
});

test('a new page is told added and a page whose lastmod moved is told changed, each a page-published fact', async () => {
  const own = readSettings(ROW);
  const first = await readList(own, '', site({ 'https://shop.example/sitemap.xml': urlset([['https://shop.example/', '2026-12-01']]) }));
  const seen = compare({ own, seen: {}, items: first.items, whole: first.whole }).now;
  const next = await readList(own, '', site({ 'https://shop.example/sitemap.xml': urlset([['https://shop.example/', '2026-12-03'], ['https://shop.example/new', '2026-12-03']]) }));
  const { changes } = compare({ own, seen, items: next.items, whole: next.whole });
  assert.deepEqual(changes.map(one => [one.detail.key, one.detail.change, one.detail.kinds, one.detail.place]).sort(),
    [['https://shop.example/', 'changed', '["page-published"]', 'published-pages'], ['https://shop.example/new', 'added', '["page-published"]', 'published-pages']]);
  assert.deepEqual(JSON.parse(changes.find(one => one.detail.change === 'added').detail.after), { url: 'https://shop.example/new', lastmod: '2026-12-03' });
});
