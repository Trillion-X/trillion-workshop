// tools/page-critic: the card-pictures reader (on-this-computer/ask-the-design-judges.mjs). A card list whose pictures load
// lazily is read as a reader who scrolls to it sees it (every card pictured), and a page a bare card opens has a picture of
// its own only when its og:image or a picture inside its main element says so: a footer mark after it is on every page.
// Found Dec 4 2026 on a live homepage: its three article cards were called bare because their lazy pictures never loaded in
// the unscrolled judge, and its twenty workflow cards were said to open pictured pages because of the footer wordmark.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { askTheDesignJudges, hasAPictureOfItsOwn } from '../on-this-computer/ask-the-design-judges.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const FOOTER = '<footer><img src="/mark.png" alt="Mark" width="20" height="20"></footer>';
const card = (href, picture) => `<li><a href="${href}">${picture ? '<img src="/p.png" alt="A picture" width="120" height="80" loading="lazy">' : ''}<p>Title of ${href}</p><p>What ${href} gives you, in one line.</p></a></li>`;
const PAGES = {
  '/lazy': `<!doctype html><html><body><main><h1>Cards far below</h1><div style="height: 6000px"></div><h2>Reading</h2><ul>${card('/one', true)}${card('/two', true)}</ul></main>${FOOTER}</body></html>`,
  '/bare': `<!doctype html><html><body><main><h1>Bare cards</h1><h2>Workflows</h2><ul>${card('/item-a', false)}${card('/item-b', false)}</ul></main>${FOOTER}</body></html>`,
  '/item-a': `<!doctype html><html><body><main><h1>Item A</h1><p>Words only.</p></main>${FOOTER}</body></html>`,
  '/item-b': `<!doctype html><html><body><main><h1>Item B</h1><p>Words only.</p></main>${FOOTER}</body></html>`,
};
const RULE = { id: 'cards', reads: { kind: 'card-pictures', lists: ['main ul'], cards: ':scope a[href]', pictures: 'img, video, picture', most_opened: 4, none_means_not_applicable: true },
  state: '{bare} of {cards}, {items_pictured} pictured items', says: '{bare} bare cards',
  fails_when: [{ value: 'bare', op: 'gt', than: 0 }, { value: 'items_pictured', op: 'gt', than: 0 }],
  calibration: [{ values: { bare: 9, items_pictured: 6 }, expect: true }, { values: { bare: 4, items_pictured: 0 }, expect: false }] };

async function judged(path) {
  const server = createServer((request, response) => {
    if (request.url.endsWith('.png')) { response.writeHead(200, { 'content-type': 'image/png' }); response.end(PNG); return; }
    response.writeHead(PAGES[request.url] ? 200 : 404, { 'content-type': 'text/html' });
    response.end(PAGES[request.url] ?? 'not here');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    return await askTheDesignJudges({ url: `http://127.0.0.1:${server.address().port}${path}`, rubrics: [RULE], widths: [{ id: 'desktop', width: 1280, height: 800 }], settle_ms: 200, browser: chromium.executablePath() });
  } finally {
    server.close();
  }
}

test('a page has a picture of its own only by its og:image or a picture inside its main element', () => {
  assert.equal(hasAPictureOfItsOwn(PAGES['/item-a']), false, 'a footer mark after the main element is not the item\'s picture');
  assert.equal(hasAPictureOfItsOwn('<main><h1>A</h1><img src="/a.png" alt="A"></main>'), true);
  assert.equal(hasAPictureOfItsOwn('<head><meta property="og:image" content="https://x.test/a.png"></head><main><h1>A</h1></main>'), true);
  assert.equal(hasAPictureOfItsOwn('<body><img src="/nav.png" alt="Nav"><main><h1>A</h1></main></body>'), false, 'a picture before the main element is the site\'s');
});

test('cards whose pictures load lazily far below the fold are read as pictured', async () => {
  const report = await judged('/lazy');
  const verdict = report.verdicts.find(row => row.rubric === 'cards');
  assert.ok(verdict, JSON.stringify(report));
  assert.equal(verdict.accepted, true, verdict.state);
  assert.match(verdict.state, /^0 of 2/);
});

test('bare cards that open pages with no picture of their own pass', async () => {
  const report = await judged('/bare');
  const verdict = report.verdicts.find(row => row.rubric === 'cards');
  assert.ok(verdict, JSON.stringify(report));
  assert.equal(verdict.accepted, true, verdict.state);
  assert.match(verdict.state, /0 pictured items$/);
});
