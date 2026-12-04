// tools/page-critic: the design judges pass (on-this-computer/ask-the-design-judges.mjs). Measured rules run end to end in
// Playwright's Chromium against two planted local pages: one with each defect, one that keeps every rule. A rule whose
// comparison gets a known case wrong is refused, and a model rule with no model on offer is refused, never a pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { askTheDesignJudges } from '../on-this-computer/ask-the-design-judges.mjs';

const TOKENS = ':root { --accent-primary: #008652; --text-primary: #000000; }';
const BROKEN = `<!doctype html><html><head><title>Planted broken page</title><style>
  ${TOKENS} body { margin: 0; font: 16px/1.5 system-ui; } nav { display: flex; justify-content: center; }
  .hero { width: 960px; height: 200px; margin: 0 auto; background: #ccc; } .body { width: 600px; margin: 0 auto; }
  .body a { color: #6c4cf4; } .dot { display: inline-block; width: 8px; height: 8px; }
  h1 .tail { color: #008652; } button:focus-visible { outline: none; }
</style></head><body>
  <nav aria-label="Main"><a href="/a">Articles</a></nav>
  <main><h1>Every video <span class="tail">course.</span></h1><figure class="hero"></figure>
  <div class="body"><p>Read the <a href="/x">serve lesson</a> first.</p><p><button>Go</button> <a class="dot" href="/d" aria-label="Show one"></a></p></div></main>
</body></html>`;
const KEPT = `<!doctype html><html><head><title>Planted kept page</title><style>
  ${TOKENS} body { margin: 0; font: 16px/1.5 system-ui; } nav { display: flex; justify-content: flex-start; }
  .hero, .body { width: 700px; margin: 0 auto; } .hero { height: 200px; background: #ccc; }
  .body a { color: #008652; } button { min-width: 44px; min-height: 44px; } button:focus-visible { outline: 2px solid #000; }
</style></head><body>
  <nav aria-label="Main"><a href="/a">Articles</a></nav>
  <main><h1>Every video course.</h1><figure class="hero"></figure>
  <div class="body"><p>Read the <a href="/x">serve lesson</a> first.</p><p><button>Go</button></p></div></main>
</body></html>`;

const RULES = [
  { id: 'body', reads: { kind: 'boxes', boxes: { hero: ['.hero'], body: ['.body'] } }, state: 'hero {hero_width}, body {body_width}', says: 'body {body_width} < hero {hero_width}',
    fails_when: [{ value: 'body_width', op: 'lt', than_value: 'hero_width' }],
    calibration: [{ values: { hero_width: 960, body_width: 632 }, expect: true }, { values: { hero_width: 632, body_width: 632 }, expect: false }] },
  { id: 'colour', reads: { kind: 'link-colours', links: ['.body a'], brand_tokens: ['--accent-primary', '--text-primary'] }, state: '{colour} of {brand_colours}', says: '{colour} off brand',
    fails_when: [{ value: 'colour', op: 'not_in', than_value: 'brand_list' }],
    calibration: [{ values: { colour: 'rgb(108, 76, 244)', brand_list: ['rgb(0, 134, 82)'] }, expect: true }, { values: { colour: 'rgb(0, 134, 82)', brand_list: ['rgb(0, 134, 82)'] }, expect: false }] },
  { id: 'nav', reads: { kind: 'nav-links', navs: ['nav'], links: 'a', zones: [{ word: 'at the left end', from: 0, to: 34 }, { word: 'in the middle', from: 35, to: 65 }, { word: 'at the right end', from: 66, to: 100 }] },
    state: '{count}: {links}', says: 'lone centred {links}',
    fails_when: [{ value: 'count', op: 'eq', than: 1 }, { value: 'first_share', op: 'gt', than: 34 }, { value: 'first_share', op: 'lt', than: 66 }],
    calibration: [{ values: { count: 1, first_share: 50 }, expect: true }, { values: { count: 1, first_share: 10 }, expect: false }] },
  { id: 'size', reads: { kind: 'controls', controls: ['main a', 'main button', '.body a'] }, state: '{text} {width}x{height}', says: '{text} too small',
    fails_when: [{ value: 'smaller', op: 'lt', than: 24 }],
    calibration: [{ values: { smaller: 8 }, expect: true }, { values: { smaller: 44 }, expect: false }] },
  { id: 'ring', reads: { kind: 'focus-ring', controls: ['main button', 'button'], most: 5 }, state: '{text} {ring}', says: '{text} has no ring',
    fails_when: [{ value: 'ring', op: 'eq', than: 'none' }],
    calibration: [{ values: { ring: 'none' }, expect: true }, { values: { ring: 'shown' }, expect: false }] },
];
const WIDTHS = [{ id: 'desktop', width: 1280, height: 900 }];

async function judged(path, rubrics) {
  const server = createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(request.url === '/kept' ? KEPT : BROKEN); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    return await askTheDesignJudges({ url: `http://127.0.0.1:${server.address().port}${path}`, rubrics, widths: WIDTHS, settle_ms: 200, browser: chromium.executablePath() });
  } finally {
    server.close();
  }
}

test('each measured defect on the broken page is a finding, and the kept page has none', { timeout: 120000 }, async () => {
  const broken = await judged('/broken', RULES);
  assert.deepEqual([...new Set(broken.findings.map(finding => finding.rule ?? finding.rubric))].sort(), ['body', 'colour', 'nav', 'ring', 'size']);
  const small = broken.findings.filter(finding => finding.rubric === 'size').map(finding => finding.state);
  assert.equal(small.filter(state => state.startsWith('Show one')).length, 1, 'the 8 px control is one finding despite overlapping selectors');
  assert.ok(!small.some(state => state.startsWith('serve lesson')), 'the link inside a sentence is exempt');
  assert.equal(broken.findings.filter(finding => finding.rubric === 'ring').length, 1, 'the focus defect is one finding despite overlapping selectors');
  assert.ok(broken.calibration.every(score => score.passed && score.correct === score.of));
  const kept = await judged('/kept', RULES);
  assert.deepEqual(kept.findings, []);
  assert.deepEqual(kept.refused, []);
});

test('a comparison that gets a known case wrong is refused, never a pass', { timeout: 120000 }, async () => {
  const wrong = { ...RULES[0], calibration: [{ values: { hero_width: 960, body_width: 632 }, expect: false }, { values: { hero_width: 1, body_width: 1 }, expect: true }] };
  const report = await judged('/broken', [wrong]);
  assert.deepEqual(report.findings, []);
  assert.equal(report.refused[0].rubric, 'body');
  assert.match(report.refused[0].why, /2 of 2 known cases wrong/);
});

test('optional components establish when a rule applies without passing a missing reading', { timeout: 120000 }, async () => {
  const rule = RULES[0];
  const report = await judged('/broken', [
    { ...rule, id: 'optional-and-present', applies_when_present: ['.hero', '.body'] },
    { ...rule, id: 'optional-and-absent', applies_when_present: ['.hero', '.optional-panel'] },
    { ...rule, id: 'present-without-a-reading', applies_when_present: ['.hero', '.body'],
      reads: { ...rule.reads, boxes: { ...rule.reads.boxes, body: ['.missing-heading'] } } },
    { ...rule, id: 'invalid-applicability', applies_when_present: '[' },
  ]);
  assert.deepEqual(report.findings.map(entry => entry.rubric), ['optional-and-present']);
  assert.deepEqual(report.verdicts.map(entry => entry.rubric), ['optional-and-present']);
  assert.deepEqual(report.not_applicable.map(entry => entry.rubric), ['optional-and-absent']);
  assert.deepEqual(report.not_read.map(entry => entry.rubric), ['present-without-a-reading', 'invalid-applicability']);
});

// Copy and card pages: label lines beside a card title, a pay line that opens with "Or", an ellipsis, a list of cards
// with no pictures whose items have pictures on their own pages, and a row of four priced cards that wraps.
const PICTURE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const ITEM = `<!doctype html><html><head><meta property="og:image" content="${PICTURE}"></head><body><main><h1>Item</h1></main></body></html>`;
const COPY_BROKEN = `<!doctype html><html><head><title>Copy broken</title><style>
  body { margin: 0; font: 16px/1.5 system-ui; } .card { display: block; width: 300px; } .card span { display: block; } .eyebrow { font-size: 12px; } .title { font-size: 20px; font-weight: 700; }
  .prices { display: flex; flex-wrap: wrap; width: 900px; } .price { width: 400px; height: 200px; }
</style></head><body><main>
  <ul class="cards"><li><a class="card" href="/item/a"><span class="eyebrow">Technique</span><span class="title">Forehand course</span></a></li>
  <li><a class="card" href="/item/b"><span class="title">Serve course</span><span class="eyebrow">18 lessons</span></a></li></ul>
  <p>You get it with the membership, along with…</p><p><a href="/pay">Or pay $1,999 once for life</a></p>
  <div class="prices"><div class="price">Forehand $249</div><div class="price">Serve $249</div><div class="price">Backhand $249</div><div class="price">All $299</div></div>
</main></body></html>`;
const COPY_KEPT = `<!doctype html><html><head><title>Copy kept</title><style>
  body { margin: 0; font: 16px/1.5 system-ui; } .card { display: block; width: 300px; } .card span { display: block; } .title { font-size: 20px; font-weight: 700; }
  .prices { display: flex; width: 1200px; } .price { width: 280px; height: 200px; } img { width: 40px; height: 30px; }
</style></head><body><main>
  <ul class="cards"><li><a class="card" href="/item/a"><img src="${PICTURE}" alt=""><span class="title">Forehand course</span><span>Your forehand, built from the arm's setup to the full stroke.</span></a></li>
  <li><a class="card" href="/item/b"><img src="${PICTURE}" alt=""><span class="title">Serve course</span><span>A harder serve that lands more often.</span></a></li></ul>
  <p><a href="/pay">Pay $1,999 once and keep every course for life.</a></p>
  <div class="prices"><div class="price">Forehand $249</div><div class="price">Serve $249</div><div class="price">Backhand $249</div><div class="price">All $299</div></div>
  <div><h3><span>Your plan</span> <span>Forehand course</span></h3></div><h2>Every lesson stays yours</h2>
</main></body></html>`;
// The words inside a heading (its spans) are heading words: a rule that leaves headings out leaves them out too, so the
// "Your plan" beside "Forehand course" in one h3 of the kept page, right above an h2, is not a label line.
const LINES = { kind: 'text-lines', scopes: ['main'], skip_inside: [], headings: 'h1, h2, h3', heading_scale: 1.2, include_headings: false, most_words: 30, joining_words: ['or', 'and', 'but'], most: 200 };
const COPY_RULES = [
  { id: 'label', reads: { ...LINES, skip_tags: ['li', 'a', 'button'] }, state: '{text} {next_to_heading}', says: '{text} is a label line',
    fails_when: [[{ value: 'next_to_heading', op: 'ne', than: 'none' }, { value: 'sentence', op: 'eq', than: false }]],
    calibration: [{ values: { next_to_heading: 'above a heading', sentence: false }, expect: true }, { values: { next_to_heading: 'below a heading', sentence: true }, expect: false }] },
  { id: 'cut', reads: LINES, state: '{text}', says: '{text} is cut off',
    fails_when: [[{ value: 'clipped', op: 'eq', than: true }], [{ value: 'ends_with_ellipsis', op: 'eq', than: true }], [{ value: 'opens_with_joining_word', op: 'eq', than: true }, { value: 'sentence', op: 'eq', than: false }]],
    calibration: [{ values: { clipped: false, ends_with_ellipsis: false, opens_with_joining_word: true, sentence: false }, expect: true }, { values: { clipped: false, ends_with_ellipsis: false, opens_with_joining_word: false, sentence: true }, expect: false }] },
  { id: 'cards', reads: { kind: 'card-pictures', lists: ['main ul'], cards: ':scope a[href]', pictures: 'img, video, picture', most_opened: 4, none_means_not_applicable: true }, state: '{bare} of {cards}', says: '{bare} bare cards',
    fails_when: [{ value: 'bare', op: 'gt', than: 0 }, { value: 'items_pictured', op: 'gt', than: 0 }],
    calibration: [{ values: { bare: 2, items_pictured: 2 }, expect: true }, { values: { bare: 0, items_pictured: 0 }, expect: false }] },
  { id: 'prices', reads: { kind: 'price-rows', price: '[$]\\s?\\d', scopes: ['main'], side_by_side_share: 0.7, card_height: 120, most_groups: 5, none_means_not_applicable: true }, state: '{rows}', says: '{blocks} on {rows} rows',
    fails_when: [{ value: 'rows', op: 'gt', than: 1 }],
    calibration: [{ values: { rows: 2 }, expect: true }, { values: { rows: 1 }, expect: false }] },
  { id: 'voice', reads: { ...LINES, include_headings: true }, state: '{text}', says: '{text} has a colon reveal',
    fails_when: [{ value: 'text', op: 'matches', than: '(^|[.!?]\\s+)\\s*([^\\s:.!?]+\\s+){0,5}[^\\s:.!?]+:\\s+[^\\s"]' }],
    calibration: [{ values: { text: 'The result: a serve that lands.' }, expect: true }, { values: { text: 'The toss decides where it lands.' }, expect: false }] },
];

async function judgedCopy(path, rubrics) {
  const server = createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(request.url.startsWith('/item/') ? ITEM : request.url === '/kept' ? COPY_KEPT : COPY_BROKEN); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    return await askTheDesignJudges({ url: `http://127.0.0.1:${server.address().port}${path}`, rubrics, widths: WIDTHS, settle_ms: 200, browser: chromium.executablePath() });
  } finally {
    server.close();
  }
}

test('label lines, cut-off copy, bare cards and a wrapping price row are findings, and the kept page has none', { timeout: 120000 }, async () => {
  const broken = await judgedCopy('/broken', COPY_RULES);
  const said = rule => broken.findings.filter(finding => finding.rubric === rule).map(finding => finding.state);
  assert.deepEqual(said('label').sort(), ['18 lessons below a heading', 'Technique above a heading']);
  assert.deepEqual(said('cut').sort(), ['Or pay $1,999 once for life', 'You get it with the membership, along with…']);
  assert.deepEqual(said('cards'), ['2 of 2']);
  assert.deepEqual(said('prices'), ['2']);
  assert.deepEqual(said('voice'), []);
  const kept = await judgedCopy('/kept', COPY_RULES);
  assert.deepEqual(kept.findings, []);
  assert.deepEqual(kept.refused, []);
});

test('a page with no card list and no price row is not applicable for those rules, never unknown', { timeout: 120000 }, async () => {
  const report = await judged('/kept', COPY_RULES.filter(rule => ['cards', 'prices'].includes(rule.id)));
  assert.deepEqual(report.not_applicable.map(entry => entry.rubric).sort(), ['cards', 'prices']);
  assert.deepEqual(report.not_read, []);
});

test('a model rule with no model on offer is refused, never a pass', { timeout: 120000 }, async () => {
  const accent = { id: 'accent', reads: { kind: 'accent-words', titles: ['h1'] }, state: 'Page title: "{title}" Words in the accent colour: "{accent}".', says: 'accent {accent}',
    question: 'Which words did the designer put in the accent colour?', answer_shape: { kind: 'one-of', yes_when: ['last-word-only'], options: [{ name: 'the-point', description: 'the words that carry the point' }, { name: 'last-word-only', description: 'just the final word' }] },
    accept_when_answer_in: ['the-point'], calibration: [{ content: 'Page title: "Every video course." Words in the accent colour: "course.".', expect: true }, { content: 'Page title: "Master tennis fast." Words in the accent colour: "fast".', expect: false }] };
  const report = await judged('/broken', [accent]);
  assert.deepEqual(report.findings, []);
  assert.equal(report.refused[0].rubric, 'accent');
});

// What a screen reader alone is told (a visually hidden "Included:" before a plan line) is not shown copy; the words
// shown before a line are carried with it; a link painted off brand only in the dark look is found only in dark; a page
// that answers 404 has every rule unknown there, never a pass and never a finding.
const SCHEMES = `<!doctype html><html><head><title>Schemes</title><style>
  :root { --accent-primary: #008652; } body { margin: 0; font: 16px/1.5 system-ui; } a { color: #008652; }
  @media (prefers-color-scheme: dark) { a { color: #6c4cf4; } }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style></head><body><main><h1>Plans</h1><p>Every plan keeps your files.</p>
  <ul><li><span><span class="sr">Included: </span>Storage for your files</span></li></ul>
  <p>Point it at the folder once, and read the <a href="/x">guide</a>.</p></main></body></html>`;

async function judgedSchemes(path, rubrics, widths) {
  const server = createServer((request, response) => { response.writeHead(request.url === '/gone' ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' }); response.end(SCHEMES); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    return await askTheDesignJudges({ url: `http://127.0.0.1:${server.address().port}${path}`, rubrics, widths, settle_ms: 200, browser: chromium.executablePath() });
  } finally {
    server.close();
  }
}
const LIGHT_AND_DARK = [{ id: 'desktop', width: 1280, height: 900, color_scheme: 'light' }, { id: 'desktop', width: 1280, height: 900, color_scheme: 'dark' }];
const COLOUR = RULES.find(rule => rule.id === 'colour');
const SCHEME_RULES = [
  { ...COLOUR, reads: { ...COLOUR.reads, links: ['main a'] } },
  { id: 'voice', reads: { ...LINES, skip_tags: [] }, state: '{text}', says: '{text} has a colon reveal', fails_when: COPY_RULES.find(rule => rule.id === 'voice').fails_when, calibration: COPY_RULES.find(rule => rule.id === 'voice').calibration },
  { id: 'before', reads: { ...LINES, skip_tags: [] }, state: '{text} AFTER {before}', says: '{text}', fails_when: [{ value: 'text', op: 'matches', than: 'folder' }],
    calibration: [{ values: { text: 'the folder' }, expect: true }, { values: { text: 'a plan' }, expect: false }] },
];

test('a hidden screen-reader label is not copy, a line carries the words before it, a dark-only defect is found only in dark', { timeout: 120000 }, async () => {
  const report = await judgedSchemes('/', SCHEME_RULES, LIGHT_AND_DARK);
  assert.deepEqual(report.findings.filter(finding => finding.rubric === 'voice'), []);
  assert.deepEqual(report.findings.filter(finding => finding.rubric === 'colour').map(finding => finding.color_scheme), ['dark']);
  const folder = report.findings.find(finding => finding.rubric === 'before' && finding.color_scheme === 'light');
  assert.match(folder.state, /AFTER Plans Every plan keeps your files\. Storage for your files$/);
  assert.deepEqual(report.answered.map(one => one.status), [200, 200]);
  assert.deepEqual(report.timings.map(one => one.color_scheme), ['light', 'dark']);
});

test('a page that answers 404 has every rule unknown there, never a pass or a finding', { timeout: 120000 }, async () => {
  const report = await judgedSchemes('/gone', SCHEME_RULES, [LIGHT_AND_DARK[0]]);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.verdicts, []);
  assert.deepEqual(report.not_read.map(entry => [entry.rubric, entry.why]), SCHEME_RULES.map(rule => [rule.id, 'the page answered HTTP 404']));
  assert.deepEqual(report.answered, [{ width: 'desktop', color_scheme: 'light', status: 404 }]);
});

// A link preview: its card is drawn only while a pointer rests on the link, so copy inside it is read only with open_by hover.
const PREVIEW = `<!doctype html><html><head><title>Preview</title><style>
  body { margin: 0; font: 16px/1.5 system-ui; } .card { position: absolute; top: 120px; left: 20px; width: 320px; padding: 12px; background: #fff; }
</style></head><body><main><h1>Serve</h1><p>Read the <a href="/lesson" data-link-preview>serve lesson</a> first.</p></main>
<script>const link = document.querySelector('a'); link.addEventListener('mouseenter', () => { const card = document.createElement('div'); card.className = 'card'; card.textContent = 'Or pay $1,999 once for life'; document.body.append(card); });</script></body></html>`;
// The card is drawn on the body, outside main, so the rule names it among its scopes, as a portalled link preview is.
const PREVIEW_RULE = { id: 'price-words', reads: { ...LINES, scopes: ['main', '.card'], skip_tags: [] }, state: '{text}', says: '{text}', fails_when: [{ value: 'text', op: 'matches', than: 'once for life' }],
  calibration: [{ values: { text: 'Or pay $1,999 once for life' }, expect: true }, { values: { text: '$1,999 for lifetime access' }, expect: false }] };

async function judgedPreview(openBy) {
  const server = createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(PREVIEW); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    return await askTheDesignJudges({ url: `http://127.0.0.1:${server.address().port}/`, rubrics: [PREVIEW_RULE], widths: [WIDTHS[0]], settle_ms: 200, browser: chromium.executablePath(), open_by: openBy });
  } finally {
    server.close();
  }
}

test('open_by hover rests the pointer on a link so the copy rules read the card it opens; a missing link is unknown, never a pass', { timeout: 120000 }, async () => {
  assert.deepEqual((await judgedPreview(undefined)).findings, []);
  const opened = await judgedPreview({ text: 'serve lesson', within: ['main'], by: 'hover' });
  assert.deepEqual(opened.findings.map(finding => finding.state), ['Or pay $1,999 once for life']);
  const missing = await judgedPreview({ text: 'backhand lesson', within: ['main'], by: 'hover' });
  assert.deepEqual(missing.findings, []);
  assert.deepEqual(missing.not_read.map(entry => entry.rubric), ['price-words']);
  await assert.rejects(judgedPreview({ text: 'serve lesson', within: ['main'], by: 'drag' }), /open_by is/);
});
