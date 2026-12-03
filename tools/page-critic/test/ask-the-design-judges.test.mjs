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

test('a model rule with no model on offer is refused, never a pass', { timeout: 120000 }, async () => {
  const accent = { id: 'accent', reads: { kind: 'accent-words', titles: ['h1'] }, state: 'Page title: "{title}" Words in the accent colour: "{accent}".', says: 'accent {accent}',
    question: 'Which words did the designer put in the accent colour?', answer_shape: { kind: 'one-of', yes_when: ['last-word-only'], options: [{ name: 'the-point', description: 'the words that carry the point' }, { name: 'last-word-only', description: 'just the final word' }] },
    accept_when_answer_in: ['the-point'], calibration: [{ content: 'Page title: "Every video course." Words in the accent colour: "course.".', expect: true }, { content: 'Page title: "Master tennis fast." Words in the accent colour: "fast".', expect: false }] };
  const report = await judged('/broken', [accent]);
  assert.deepEqual(report.findings, []);
  assert.equal(report.refused[0].rubric, 'accent');
});
