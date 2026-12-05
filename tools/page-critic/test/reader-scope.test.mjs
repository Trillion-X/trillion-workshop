// The browser reads the role and complete text of actual page content. Optional content may be absent;
// a present component that cannot be read remains unknown, and an enabled undersized control still fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { askTheDesignJudges } from '../on-this-computer/ask-the-design-judges.mjs';

const widths = [{ id: 'fixture', width: 800, height: 600 }];
const port = process.env.PAGE_CRITIC_TEST_PORT === undefined ? 0 : Number(process.env.PAGE_CRITIC_TEST_PORT);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PAGE_CRITIC_TEST_PORT must be a valid TCP port');
const document = body => `<!doctype html><html lang="en"><head><title>Reader scope</title><style>
  body { margin: 30px; font: 16px/1.5 sans-serif; } button { width: 18px; height: 24px; padding: 0; border: 0; }
  .article-reading__figure { width: 600px; height: 80px; margin: 0; }
  .article-reading__body { width: 400px; } h1 span { color: green; }
</style></head><body><main>${body}</main></body></html>`;

async function read(body, rubrics) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(document(body));
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  try {
    return await askTheDesignJudges({ url: `http://127.0.0.1:${server.address().port}/`, rubrics,
      widths, settle_ms: 20, browser: process.env.BROWSER_EXECUTABLE || 'chromium' });
  } finally { server.close(); }
}

const size = {
  id: 'size', reads: { kind: 'controls', controls: ['main button'] }, state: '{text}: {width}x{height}', says: '{text}',
  fails_when: [{ value: 'smaller', op: 'lt', than: 24 }],
  calibration: [{ values: { smaller: 18 }, expect: true }, { values: { smaller: 24 }, expect: false }],
};
const controls = `
  <button aria-label="Enabled"></button>
  <button disabled aria-label="Native disabled"></button>
  <button aria-disabled="true" aria-label="ARIA disabled"></button>
  <div aria-disabled="true"><button aria-label="Disabled region"></button></div>
  <fieldset disabled><legend><button aria-label="Enabled legend"></button></legend><button aria-label="Disabled fieldset"></button></fieldset>
  <div inert><button aria-label="Inert region"></button></div>
  <button aria-disabled="false" aria-label="Explicitly enabled"></button>`;

for (const hitArea of [false, true]) {
  test(`disabled controls are unavailable while enabled small controls fail (${hitArea ? 'hit area' : 'visible box'})`, { timeout: 120000 }, async () => {
    const rule = { ...size, reads: { ...size.reads, ...(hitArea ? { minimum_hit_size: 24 } : {}) } };
    const report = await read(controls, [rule]);
    assert.deepEqual(report.findings.map(one => one.where).sort(), ['Enabled', 'Enabled legend', 'Explicitly enabled']);
    assert.equal(report.verdicts.length, 3, 'unavailable controls receive no size verdict');
    assert.deepEqual(report.refused, []);
    assert.deepEqual(report.not_read, []);
    const enabled = await read('<button aria-label="Reached step" aria-disabled="false"></button>', [rule]);
    assert.deepEqual(enabled.findings.map(one => one.where), ['Reached step'], 'a reached step is measured once it becomes available');
  });
}

const lines = { kind: 'text-lines', scopes: ['main'], skip_inside: [], headings: 'h1, h2, h3, h4',
  heading_scale: 1.2, include_headings: true, most_words: 400, most: 50, joining_words: [] };
const voice = { id: 'voice', reads: lines, state: '{text}', says: '{text}',
  fails_when: [{ value: 'text', op: 'matches', than: '\\bDana\\b' }],
  calibration: [{ values: { text: 'Dana teaches every lesson himself.' }, expect: true },
    { values: { text: 'I teach every lesson myself.' }, expect: false }] };

test('rendered text keeps the actual clause after character 200', { timeout: 120000 }, async () => {
  const text = 'I read the video you send and give you a change to practise, then review another video as you put it into your game. You can ask a question when a movement feels unclear, and I explain what to try on the next ball. Dana answers every question himself.';
  assert.ok(text.indexOf('Dana') > 200);
  const report = await read(`<p>${text}</p>`, [voice]);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].state, text, 'the complete line is used as evidence, not an undisclosed fragment');
});

test('a product-name heading is outside prose while the same words in prose remain covered', { timeout: 120000 }, async () => {
  const scoped = { ...voice, reads: { ...lines, skip_inside: ['[data-offer-card] h3'] } };
  const report = await read(`<article data-offer-card="coaching"><h3><span>Private Coaching With Dana</span></h3>
    <p>Dana teaches every lesson himself.</p></article><h3>Dana answers your questions.</h3>
    <p>Private Coaching With Dana</p>`, [scoped]);
  assert.deepEqual(report.findings.map(one => one.state), [
    'Dana teaches every lesson himself.', 'Dana answers your questions.', 'Private Coaching With Dana',
  ]);
  assert.equal(report.verdicts.length, 3, 'only the product-name role is left out, not its string or every heading');
});

const picturedArticle = { id: 'article-width', applies_when_present: ['.article-reading', '.article-reading > .article-reading__figure'],
  reads: { kind: 'boxes', boxes: { body: ['.article-reading > .article-reading__body'], hero: ['.article-reading > .article-reading__figure'] } },
  state: '{body_width} < {hero_width}', says: 'body is narrower',
  fails_when: [{ value: 'body_width', op: 'lt', than_value: 'hero_width' }],
  calibration: [{ values: { body_width: 400, hero_width: 600 }, expect: true }, { values: { body_width: 600, hero_width: 600 }, expect: false }] };

test('an optional pictured article does not exempt a present picture with a missing body', { timeout: 120000 }, async () => {
  const absent = await read('<article data-offer-card="plan"><h3>Plan</h3></article><video></video>', [picturedArticle]);
  assert.deepEqual(absent.not_applicable.map(one => one.rubric), ['article-width']);
  const noPicture = await read('<article class="article-reading"><div class="article-reading__body">A text-only article.</div></article>', [picturedArticle]);
  assert.deepEqual(noPicture.not_applicable.map(one => one.rubric), ['article-width']);
  const missing = await read('<article class="article-reading"><figure class="article-reading__figure"></figure></article>', [picturedArticle]);
  assert.deepEqual(missing.not_read.map(one => one.why), ['no shown element for body']);
  assert.deepEqual(missing.verdicts, []);
  const narrow = await read('<article class="article-reading"><figure class="article-reading__figure"></figure><div class="article-reading__body">The article body.</div></article>', [picturedArticle]);
  assert.deepEqual(narrow.findings.map(one => one.rubric), ['article-width']);
});

test('no accent is optional but a drawn accent is still measured', { timeout: 120000 }, async () => {
  const accent = { id: 'accent', reads: { kind: 'accent-words', titles: ['h1'], none_means_not_applicable: true },
    state: '{title}: {accent}', says: '{accent}', fails_when: [{ value: 'accent', op: 'eq', than: 'course' }],
    calibration: [{ values: { accent: 'course' }, expect: true }, { values: { accent: 'Every lesson' }, expect: false }] };
  const plain = await read('<h1>Every lesson in one course</h1>', [accent]);
  assert.deepEqual(plain.not_applicable.map(one => one.rubric), ['accent']);
  const painted = await read('<h1>Every lesson in one <span>course</span></h1>', [accent]);
  assert.deepEqual(painted.findings.map(one => one.rubric), ['accent']);
});

test('an absent hover component is optional but a present trigger that never opens still fails', { timeout: 120000 }, async () => {
  const hover = { id: 'hover', reads: { kind: 'hover-card', triggers: ['a[data-link-preview]'], cards: ['.preview'], target: ['button'],
    open_ms: 30, poll_ms: 10, step_ms: 1, steps: 2, none_means_not_applicable: true },
    state: '{opened}', says: '{opened}', fails_when: [{ value: 'opened', op: 'eq', than: 'did not open' }],
    calibration: [{ values: { opened: 'did not open' }, expect: true }, { values: { opened: 'opened' }, expect: false }] };
  const absent = await read('<p>There is no preview here.</p>', [hover]);
  assert.deepEqual(absent.not_applicable.map(one => one.rubric), ['hover']);
  const broken = await read('<a href="/lesson" data-link-preview>Read the lesson</a>', [hover]);
  assert.deepEqual(broken.findings.map(one => one.state), ['did not open']);
  assert.deepEqual(broken.not_applicable, []);
});
