import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createSite } from '../do-work/pursuit-site.mjs';
import { SIGNUP, WORDS } from './site-words.mjs';

const site = (overrides = {}) => createSite({
  db: async () => [], mail: async () => {}, origin: 'https://example.test', brand: 'Example', secret: 'x'.repeat(40),
  signupText: SIGNUP, words: WORDS,
  ...overrides,
});

const published = { slug: 'a-guide', title: 'A Guide', description: 'Plain words about a guide.', body_markdown: 'Body.', picture: '/img/guide.png', keywords: 'guide', status: 'published', canonical: null, published_at: '2026-11-01T09:00:00.000Z', updated_at: '2026-11-03T09:00:00.000Z' };
const articleSite = (row = published, options = {}) => site({
  author: 'Example Author',
  db: async (sql) => (sql.startsWith('SELECT * FROM articles WHERE slug') ? [row] : []),
  ...options,
});
const pageOf = async (handler, path) => (await handler.handle(new Request(`https://example.test${path}`))).text();

test('a nav image wears the same class as the React site nav: at its row size, and with no size at the look\'s brand height, never a fixed width', async () => {
  const image = { name: 'Example', image: '/mark.png' };
  const explicit = await pageOf(site({ header: { brand: { ...image, width: 44, height: 44 } } }), '/articles');
  assert.match(explicit, /<img class="site-nav__brand-image" src="\/mark\.png" alt="Example" width="44" height="44"\/>/);
  const fallback = await pageOf(site({ header: { brand: image } }), '/articles');
  assert.match(fallback, /<img class="site-nav__brand-image" src="\/mark\.png" alt="Example"\/>/);
  assert.doesNotMatch(fallback, /site-nav__brand-mark|width:10\.5rem/);
});

test('document nav uses shared Button faces when the document carries the face sheet', async () => {
  const nav = { label: 'Main', items: [], actions: [{ label: 'Join', href: '/join', primary: true }, { label: 'Sign in', href: '/sign-in' }] };
  const html = await pageOf(site({ header: { nav, button_face: true }, stylesheets: ['/button.css'] }), '/articles');
  assert.match(html, /<button[^>]*site-nav__toggle[^>]*data-button-face="secondary"[^>]*>Menu<\/button>/);
  assert.match(html, /<a[^>]*data-button-face="primary"[^>]*href="\/join"[^>]*>Join<\/a>/);
  assert.match(html, /<a[^>]*data-button-face="secondary"[^>]*href="\/sign-in"[^>]*>Sign in<\/a>/);

  const plain = await pageOf(site({ header: { nav } }), '/articles');
  assert.match(plain, /<button class="site-nav__toggle" type="button"/);
  assert.match(plain, /<a class="site-nav__action site-nav__action--primary" href="\/join"/);
});

test('an article body is markdown drawn by document-page: raw HTML in a row is shown as text, never written as a tag', async () => {
  const html = await pageOf(articleSite({ ...published, body_markdown: '# Hi <img src=x onerror=alert(1)>\n\nSome "text" & more' }), '/articles/a-guide');
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;img'));
  assert.match(html, /<article class="doc-article">/);
  assert.match(html, /<h1 class="doc-h1">A Guide<\/h1>/);
});

test('a link in an article is an anchor only to an http or https address', async () => {
  const body = 'If you want it, [book a call with me](https://example.test/book?utm_source=site&utm_medium=article). Or [this](javascript:alert(1)).';
  const html = await pageOf(articleSite({ ...published, body_markdown: body }), '/articles/a-guide');
  assert.match(html, /href="https:\/\/example\.test\/book\?utm_source=site&amp;utm_medium=article"/);
  assert.ok(!html.includes('href="javascript'));
});

test('paths this site does not serve are left to the site\'s own program', async () => {
  const handler = site();
  assert.equal(await handler.handle(new Request('https://example.test/about')), null);
  assert.equal(await handler.handle(new Request('https://example.test/subscribe', { method: 'GET' })), null);
});

test('an unknown article address answers 404 with no article row, kept out of search', async () => {
  const handler = site();
  const answer = await handler.handle(new Request('https://example.test/articles/nope'));
  assert.equal(answer.status, 404);
  const html = await answer.text();
  assert.match(html, /<meta name="robots" content="noindex, nofollow"\/>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/example\.test\/articles\/nope"\/>/);
});

test('a draft answers only with its own preview token', async () => {
  const draft = { ...published, slug: 'a-draft', title: 'Draft', description: '', body_markdown: 'Secret words', status: 'draft', published_at: null };
  const handler = articleSite(draft);
  const hidden = await handler.handle(new Request('https://example.test/articles/a-draft'));
  assert.equal(hidden.status, 404);
  const shown = await handler.handle(new Request(`https://example.test/articles/a-draft?preview=${handler.previewToken('a-draft')}`));
  assert.equal(shown.status, 200);
  assert.ok((await shown.text()).includes('Secret words'));
});

test('a row listed false answers at its address and is left out of the index', async () => {
  const row = { slug: 'quiet', title: 'Quiet', description: 'd', body_markdown: 'Words', status: 'published', published_at: null, updated_at: '2026-11-21', listed: false };
  const handler = site({
    db: async (sql) => (sql.includes('listed IS DISTINCT FROM false') ? [row].filter((item) => item.listed !== false) : sql.includes('WHERE slug') ? [row] : []),
    draw: { index: (rows) => `index:${rows.map((item) => item.slug).join(',')}`, article: (item) => `article:${item.slug}` },
  });
  const answer = await handler.handle(new Request('https://example.test/articles/quiet'));
  assert.equal(answer.status, 200);
  assert.equal(await answer.text(), 'article:quiet');
  assert.equal(await (await handler.handle(new Request('https://example.test/articles'))).text(), 'index:');
});

test('a published row whose time has come answers when read from the database as a Date', async () => {
  const row = { slug: 'dated', title: 'Dated', description: 'd', body_markdown: 'Words', status: 'published', published_at: new Date('2026-01-01T00:00:00Z'), updated_at: new Date('2026-01-01T00:00:00Z') };
  const handler = site({ db: async () => [row], draw: { index: () => '', article: (item) => `article:${item.slug}` } });
  const answer = await handler.handle(new Request('https://example.test/articles/dated'));
  assert.equal(answer.status, 200);
  assert.equal(await answer.text(), 'article:dated');
});

test('the index draws the listed articles as cards and carries its own canonical and the signup form', async () => {
  const rows = [published, { ...published, slug: 'second', title: 'Second' }];
  const html = await pageOf(site({ db: async (sql) => (sql.includes('listed IS DISTINCT FROM false') ? rows : []) }), '/articles');
  assert.match(html, /<a class="doc-card-link" href="\/articles\/a-guide">[\s\S]*?<span class="doc-card-title">A Guide<\/span>/);
  assert.match(html, /<a class="doc-card-link" href="\/articles\/second">[\s\S]*?<span class="doc-card-title">Second<\/span>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/example\.test\/articles"\/>/);
  assert.match(html, /<form class="doc-form" method="post" action="\/subscribe">/);
  assert.match(html, /<main class="doc-main doc-main--wide">/, 'one column at the header\'s width');
  assert.match(html, /<section class="doc-block doc-block--index">/, 'the index block is the index tone');
  assert.match(html, /\.doc-block--index \.doc-cards>\.doc-card:first-child\{grid-column:1\/-1\}/, 'its first card is the featured one');
});

// The article's search head: canonical from its row (else this page), Open Graph, and a JSON-LD Article with the site's author and the row's dates.
test('an article names itself as canonical, with Open Graph and a JSON-LD Article from its row', async () => {
  const html = await pageOf(articleSite(), '/articles/a-guide');
  assert.match(html, /<link rel="canonical" href="https:\/\/example\.test\/articles\/a-guide"\/>/);
  assert.match(html, /<meta property="og:type" content="article"\/>/);
  assert.match(html, /<meta property="og:image" content="https:\/\/example\.test\/img\/guide\.png"\/>/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image"\/>/);
  const jsonld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(jsonld['@type'], 'Article');
  assert.equal(jsonld.author.name, 'Example Author');
  assert.equal(jsonld.datePublished, '2026-11-01T09:00:00.000Z');
  assert.equal(jsonld.dateModified, '2026-11-03T09:00:00.000Z');
});

test('the search head is written once: document-page\'s own head facts are replaced, not doubled', async () => {
  const html = await pageOf(articleSite(), '/articles/a-guide');
  assert.equal(html.match(/<title>/g).length, 1);
  assert.equal(html.match(/<meta name="description"/g).length, 1);
  assert.equal(html.match(/<link rel="canonical"/g).length, 1);
  assert.equal(html.match(/<meta property="og:title"/g).length, 1);
  assert.match(html, /<title>A Guide \| Example<\/title>/);
});

test('a cross-posted article names the row\'s canonical; a bad canonical falls back to this page', async () => {
  const home = 'https://home.example/articles/a-guide';
  const cross = await pageOf(articleSite({ ...published, canonical: home }), '/articles/a-guide');
  assert.match(cross, new RegExp(`<link rel="canonical" href="${home}"/>`));
  const bad = await pageOf(articleSite({ ...published, canonical: 'javascript:alert(1)' }), '/articles/a-guide');
  assert.match(bad, /<link rel="canonical" href="https:\/\/example\.test\/articles\/a-guide"\/>/);
});

test('the author is left out of JSON-LD when the site does not name one', async () => {
  const noAuthor = await pageOf(articleSite(published, { author: null }), '/articles/a-guide');
  assert.equal(noAuthor.includes('"author"'), false);
});

test('a row with no description is described by its body\'s first sentence, cut at a word boundary near 155 characters, else by its title', async () => {
  const opening = await pageOf(articleSite({ ...published, description: '', body_markdown: '# Heading\n\nThe **first** sentence has a [link](https://example.test/x). Then more words follow here.' }), '/articles/a-guide');
  assert.match(opening, /<meta name="description" content="The first sentence has a link\."\/>/);
  assert.match(opening, /"description":"The first sentence has a link\."/);
  const long = 'word '.repeat(60).trim();
  const cut = await pageOf(articleSite({ ...published, description: '', body_markdown: long }), '/articles/a-guide');
  const description = cut.match(/<meta name="description" content="([^"]*)"/)[1];
  assert.ok(description.length <= 155 && description.length > 140, description.length);
  assert.ok(long.startsWith(description));
  assert.match(description, /word$/);
  const empty = await pageOf(articleSite({ ...published, description: '', body_markdown: '' }), '/articles/a-guide');
  assert.match(empty, /<meta name="description" content="A Guide"\/>/);
});

test('the page takes the site\'s stylesheets, its theme attribute, and its token names', async () => {
  const html = await pageOf(articleSite(published, {
    stylesheets: ['/assets/site.css'],
    themeAttributes: { 'data-theme': 'paper' },
    tokens: { 'button-bg': 'button-primary-bg', ink: 'text-main' },
  }), '/articles/a-guide');
  assert.match(html, /<html lang="en" data-theme="paper">/);
  assert.match(html, /<link rel="stylesheet" href="\/assets\/site\.css"\/>/);
  assert.match(html, /<style>:root\{--button-bg:var\(--button-primary-bg\);--ink:var\(--text-main\);\}<\/style>/);
});

test('a token name that is not a word with dashes is refused when the site is made', () => {
  assert.throws(() => site({ tokens: { 'button-bg': 'Button Primary' } }), TypeError);
  assert.throws(() => site({ tokens: { 'bg; color: red': 'x' } }), TypeError);
});

test('the signup form posts to /subscribe with the page it came from', async () => {
  const html = await pageOf(articleSite(), '/articles/a-guide');
  assert.match(html, /<form class="doc-form" method="post" action="\/subscribe">/);
  assert.match(html, /<input type="hidden" name="source" value="\/articles\/a-guide"\/>/);
  assert.match(html, /<input class="doc-field-input" id="doc-field-email" name="email" type="email" required autocomplete="email" placeholder="you@example\.test"\/>/);
  assert.match(html, /Send me new articles\./);
});

test('an article answers HEAD with its GET status and headers and no body; a missing one is 404; a route with effects ignores HEAD', async () => {
  const row = { slug: 'here', title: 'Here', description: 'd', body_markdown: 'Words', status: 'published', published_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' };
  const handler = site({ db: async (sql, params) => (params?.[0] === 'here' ? [row] : []) });
  const head = await handler.handle(new Request('https://example.test/articles/here', { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /text\/html/);
  assert.equal(await head.text(), '');
  const missing = await handler.handle(new Request('https://example.test/articles/gone', { method: 'HEAD' }));
  assert.equal(missing.status, 404);
  assert.equal(await handler.handle(new Request('https://example.test/subscribe/confirm?s=x&t=y', { method: 'HEAD' })), null);
});

// A site that passes `layout` (its layout carries a consent bar and page parts): they wrap every page the module draws, as they always have.
const SECRET = 'x'.repeat(40);
const digest = (purpose, value) => createHmac('sha256', SECRET).update(`${purpose}\n${value}`).digest('base64url');
const layout = ({ title, description, body }) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><meta name="description" content="${description}"/></head><body data-parts="layout">${body}</body></html>`;
const pending = { id: 'sub-1', status: 'pending', confirm_sent_at: new Date().toISOString(), confirm_digest: digest('confirm', 'sub-1:tok') };
const journey = (mail) => async (sql, params = []) => {
  if (sql.includes('count(*)')) return [{ n: 0 }];
  if (sql.includes('listed IS DISTINCT FROM false')) return [published];
  if (sql.includes('WHERE slug = $1')) return params[0] === 'a-guide' ? [published] : [];
  if (sql.startsWith('SELECT * FROM subscribers WHERE id')) return params[0] === 'sub-1' ? [pending] : [];
  if (sql.startsWith('SELECT id, status FROM subscribers')) return params[0] === 'sub-1' ? [{ id: 'sub-1', status: 'confirmed' }] : [];
  if (sql.startsWith('SELECT * FROM subscribers WHERE email')) return [];
  if (sql.startsWith('INSERT INTO subscribers')) return [{ id: params[0] }];
  if (sql.startsWith("UPDATE subscribers SET status = 'confirmed'")) return [{ id: params[1] }];
  return [];
};

test('a site that passes layout has every page the module draws wrapped in its layout, with one search head each', async () => {
  const mail = [];
  const handler = site({ layout, db: journey(mail), mail: async (message) => mail.push(message) });
  const pages = [
    ['index', new Request('https://example.test/articles')],
    ['article', new Request('https://example.test/articles/a-guide')],
    ['article not found', new Request('https://example.test/articles/nope')],
    ['signup refused', new Request('https://example.test/subscribe', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=not-an-address&source=%2Farticles' })],
    ['signup sent', new Request('https://example.test/subscribe', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=reader%40example.test&source=%2Farticles' })],
    ['confirm', new Request('https://example.test/subscribe/confirm?s=sub-1&t=tok')],
    ['confirm expired', new Request('https://example.test/subscribe/confirm?s=nope&t=tok')],
    ['unsubscribe', new Request(`https://example.test/unsubscribe?s=sub-1&t=${digest('unsubscribe', 'sub-1')}`)],
    ['unsubscribe refused', new Request('https://example.test/unsubscribe?s=sub-1&t=wrong')],
  ];
  for (const [name, request] of pages) {
    const answer = await handler.handle(request);
    const html = await answer.text();
    assert.ok(html.includes('data-parts="layout"'), `${name} has the layout's parts`);
    assert.equal(html.includes('doc-article'), false, `${name} is drawn by the layout, not document-page`);
    assert.equal(html.match(/<title>/g).length, 1, `${name} has one title`);
    assert.equal(html.match(/<meta name="description"/g).length, 1, `${name} has one description`);
  }
  assert.equal(mail.length, 1, 'the confirmation mail is sent once');
});

test('the confirm and unsubscribe pages of a layout site keep the layout\'s consent bar and its parts', async () => {
  const handler = site({ layout, db: journey([]) });
  const confirmed = await (await handler.handle(new Request('https://example.test/subscribe/confirm?s=sub-1&t=tok'))).text();
  assert.match(confirmed, /<body data-parts="layout"><h1>You are subscribed<\/h1><p>Thank you\.<\/p><\/body>/);
  const unsubscribed = await (await handler.handle(new Request(`https://example.test/unsubscribe?s=sub-1&t=${digest('unsubscribe', 'sub-1')}`))).text();
  assert.match(unsubscribed, /<body data-parts="layout"><h1>You are unsubscribed<\/h1><\/body>/);
});

test('a site that does not pass layout has its pages drawn by document-page', async () => {
  const handler = site({ db: journey([]) });
  const confirmed = await (await handler.handle(new Request('https://example.test/subscribe/confirm?s=sub-1&t=tok'))).text();
  assert.match(confirmed, /<article class="doc-article">/);
  assert.equal(confirmed.includes('data-parts'), false);
  const index = await (await handler.handle(new Request('https://example.test/articles'))).text();
  assert.match(index, /<form class="doc-form" method="post" action="\/subscribe">/);
});

// A row in the shape a pursuit keeps its articles (sections, short version, sources, related slugs, a course), drawn by the one
// articles interface (article-pages.mjs) through document-page.
const kept = {
  ...published, slug: 'serve', title: 'Serve better', body_markdown: '', category: 'Serve', course_slug: 'serve-course', course_cta: 'Learn the serve step by step.',
  sections: JSON.stringify([{ heading: 'The toss', paragraphs: [{ text: 'Toss it up.' }, { items: ['Low', 'Still'] }, { quote: 'Watch the ball.' }] }, { heading: 'The swing', paragraphs: [{ text: 'Swing [read this](/articles/a-guide) and [gone](/articles/gone).' }] }]),
  short_version: [{ text: 'Toss low.' }, { text: 'Swing loose.' }],
  sources: [{ n: 1, title: 'A study', label: 'Journal, 2024', excerpt: 'It held.', href: 'https://example.test/study' }],
  // Stored as the rows keep it: a slug with a stale copy of its title; the card is drawn from the related row itself.
  related: [{ slug: 'a-guide', title: 'An old stored title', description: '' }],
};
const keptSite = (row = kept, options = {}) => site({
  db: async (sql, params = []) => {
    if (sql.startsWith('SELECT * FROM articles WHERE slug')) return params[0] === row.slug ? [row] : [];
    if (sql.includes('listed IS DISTINCT FROM false')) return [row, published];
    if (sql.startsWith('SELECT slug, title FROM courses')) return params[0] === 'serve-course' ? [{ slug: 'serve-course', title: 'The serve course' }] : [];
    return [];
  },
  ...options,
});

test('a kept article draws its sections, byline, short version, sources, related articles, course card and sign-up offer', async () => {
  const html = await pageOf(keptSite(), '/articles/serve');
  assert.match(html, /<h2 class="doc-h2" id="the-toss">The toss<\/h2><p class="doc-p">Toss it up\.<\/p><ul class="doc-list"><li>Low<\/li><li>Still<\/li><\/ul><blockquote class="doc-quote">Watch the ball\.<\/blockquote>/);
  assert.match(html, /<p class="doc-byline">Serve · Published November 1, 2026 · 1 min read<\/p>/);
  assert.match(html, /<a class="doc-link" href="\/articles\/a-guide">read this<\/a> and gone\./, 'a link to an article that is not live reads as its words');
  assert.match(html, /<section class="doc-block doc-block--callout"><h2 class="doc-h2" id="the-short-version">The short version<\/h2><ul class="doc-list"><li>Toss low\.<\/li><li>Swing loose\.<\/li><\/ul><\/section>/);
  assert.match(html, /<section class="doc-block doc-block--quiet"><h2 class="doc-h2" id="sources">Sources<\/h2><ul class="doc-links"><li class="doc-links-item" id="source-1"><a class="doc-links-title" href="https:\/\/example\.test\/study">A study<\/a><span class="doc-links-detail">Journal, 2024\. “It held\.”<\/span><\/li><\/ul><\/section>/);
  assert.match(html, /<h2 class="doc-h2" id="keep-reading">Keep reading<\/h2><ul class="doc-cards"><li class="doc-card"><a class="doc-card-link" href="\/articles\/a-guide"><img class="doc-card-img" src="\/img\/guide\.png" alt=""[^>]*\/>[\s\S]*?<span class="doc-card-title">A Guide<\/span>/);
  assert.equal(html.includes('An old stored title'), false);
  assert.match(html, /<h2 class="doc-h2" id="go-further">Go further<\/h2><p class="doc-p">Learn the serve step by step\.<\/p><ul class="doc-links"><li class="doc-links-item"><a class="doc-links-title" href="\/courses\/serve-course">The serve course<\/a>/);
  assert.match(html, /<h2 class="doc-h2" id="get-the-guide-checklist">Get the guide checklist<\/h2>/);
  assert.match(html, /<nav class="doc-minimap" data-minimap aria-label="On this page">/);
  assert.match(html, /data-share-row/);
  const order = ['id="the-short-version"', 'id="sources"', 'id="get-the-guide-checklist"', 'id="keep-reading"', 'id="go-further"'].map((mark) => html.indexOf(mark));
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'the blocks come in the default order');
});

test('a kept article with none of those parts draws none of their blocks, and a course that is gone draws no card', async () => {
  const bare = { ...published, slug: 'bare', category: null, related: null, course_slug: 'missing-course' };
  const html = await pageOf(keptSite(bare), '/articles/bare');
  for (const id of ['the-short-version', 'sources', 'keep-reading', 'go-further', 'questions-people-ask']) assert.equal(html.includes(`id="${id}"`), false, id);
  assert.match(html, /<p class="doc-byline">Published November 1, 2026 · 1 min read<\/p>/);
  assert.equal(html.includes('doc-block--quiet{'), false, 'the quiet look is sent only with a page that draws a quiet block');
});

test('a site orders the blocks after an article with `order`', async () => {
  const html = await pageOf(keptSite(kept, { order: ['related', 'sources'] }), '/articles/serve');
  assert.ok(html.indexOf('id="keep-reading"') < html.indexOf('id="sources"'));
  assert.equal(html.includes('id="the-short-version"'), false);
});

test('the header, nav and footer are the site\'s own', async () => {
  const header = { brand: { name: 'Example School', href: '/' }, nav: { label: 'Main', items: [{ label: 'Courses', href: '/courses' }] } };
  const footer = { links: [{ label: 'Privacy', href: '/privacy' }], lines: ['Example School, since 2020.'] };
  const html = await pageOf(keptSite(kept, { header, footer }), '/articles/serve');
  assert.match(html, /<a class="site-nav__brand" href="\/">Example School<\/a>/);
  assert.match(html, /href="\/courses" data-nav-item="\/courses">Courses<\/a>/);
  assert.match(html, /<a class="site-footer__link" href="\/privacy">Privacy<\/a>/);
  assert.match(html, /<p class="site-footer__line">Example School, since 2020\.<\/p>/);
  const iconed = await pageOf(keptSite(kept, { icons: [{ rel: 'icon', type: 'image/png', href: '/icon.png' }] }), '/articles/serve');
  assert.match(iconed, /<link rel="icon" type="image\/png" href="\/icon\.png"\/>/);
  const fallback = await pageOf(keptSite(), '/articles/serve');
  assert.match(fallback, /<a class="site-nav__brand" href="\/">Example<\/a>/, 'with no header the brand is the site\'s name');
});

test('the index narrows by the category shelf and names the shelf in its title and canonical', async () => {
  const handler = keptSite();
  const all = await pageOf(handler, '/articles');
  assert.match(all, /<nav class="doc-filters" aria-label="Shelves"><a class="doc-filter" href="\/articles" aria-current="page">All<span class="doc-filter-count">2<\/span><\/a><a class="doc-filter" href="\/articles\?shelf=serve">Serve<span class="doc-filter-count">1<\/span><\/a><\/nav>/);
  assert.match(all, /<title>Articles about guides \| Example<\/title>/);
  assert.match(all, /<meta name="description" content="Every guide, newest first\."\/>/);
  const shelf = await pageOf(handler, '/articles?shelf=serve');
  assert.match(shelf, /<title>Serve: Articles about guides \| Example<\/title>/);
  assert.match(shelf, /<link rel="canonical" href="https:\/\/example\.test\/articles\?shelf=serve"\/>/);
  assert.equal(shelf.includes('<span class="doc-card-title">A Guide</span>'), false, 'an article on no shelf is left out of a shelf');
  assert.match(shelf, /<span class="doc-card-title">Serve better<\/span>/);
});

test('a site that leaves out a page word is refused when it is made, naming the word', () => {
  const { not_found: _left, ...words } = WORDS;
  assert.throws(() => site({ words }), /not_found/);
});

test('a signup whose trap field is filled is answered as any signup and keeps and sends nothing', async () => {
  const writes = [];
  const mail = [];
  const handler = site({ db: async (sql) => { writes.push(sql); return sql.includes('count(*)') ? [{ n: 0 }] : []; }, mail: async (m) => mail.push(m) });
  const answer = await handler.handle(new Request('https://example.test/subscribe', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=bot%40example.test&website=spam&source=%2Farticles' }));
  assert.equal(answer.status, 200);
  assert.match(await answer.text(), /Check your inbox/);
  assert.deepEqual(writes, []);
  assert.deepEqual(mail, []);
});
