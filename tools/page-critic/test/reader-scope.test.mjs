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


// The fixtures below inspect the browser's readings only. They never stand in for a model's verdict or change a
// copy law's known cases. The real price, paragraph, control and page context all remain available to those laws.
const textUnitTrace = {
  id: 'text-unit-trace', reads: lines, state: '{text}\u001f{before}\u001f{clipped}', says: '{text}',
  fails_when: [{ value: 'words', op: 'lt', than: 0 }],
  calibration: [{ values: { words: -1 }, expect: true }, { values: { words: 1 }, expect: false }],
};
async function textUnits(body, reads = {}) {
  const report = await read(body, [{ ...textUnitTrace, reads: { ...lines, ...reads } }]);
  assert.deepEqual(report.refused, []);
  assert.deepEqual(report.not_read, []);
  return report.verdicts.map(one => {
    const [text, before, clipped] = one.state.split('\u001f');
    return { text, before, clipped };
  });
}

test('a price paragraph and its cadence span are one complete reading', { timeout: 120000 }, async () => {
  assert.deepEqual(await textUnits('<article data-offer-card="backhand"><p>$249<span>/month</span></p></article>'), [
    { text: '$249/month', before: '', clipped: 'false' },
  ]);
});

test('a paragraph keeps emphasized words and its inline link once in their visible order', { timeout: 120000 }, async () => {
  const units = await textUnits('<p>You get all <em>30 lessons</em> of the two-handed backhand program. <a href="/lessons">Read the lessons.</a></p><p>Keep practising.</p>');
  assert.deepEqual(units.map(one => one.text), [
    'You get all 30 lessons of the two-handed backhand program. Read the lessons.', 'Keep practising.',
  ]);
  assert.equal(units[1].before, units[0].text);
});

test('equal labels on separate CTA nodes stay separate and keep the first CTA in context', { timeout: 120000 }, async () => {
  const units = await textUnits('<article data-offer-card="coaching"><button>Upgrade my swing today</button><a href="/checkout"><span>Upgrade my swing today</span></a></article>');
  assert.deepEqual(units.map(one => one.text), ['Upgrade my swing today', 'Upgrade my swing today']);
  assert.equal(units[0].before, '');
  assert.equal(units[1].before, 'Upgrade my swing today');
});

test('overlapping scopes do not read the same paragraph or its inline children twice', { timeout: 120000 }, async () => {
  const units = await textUnits('<article><p>The <strong>first</strong> reading.</p><p>The second reading.</p></article>', {
    scopes: ['main', 'main article', 'main p'],
  });
  assert.deepEqual(units.map(one => one.text), ['The first reading.', 'The second reading.']);
  assert.equal(units[1].before, 'The first reading.');
});

test('global before still includes earlier sections with complete inline words in order', { timeout: 120000 }, async () => {
  const units = await textUnits('<section><p>Every course, the community and the <em>coach</em>.</p></section><section><p>Join for $249 a month.</p><p>From $249 a month, cancel anytime.</p></section>');
  assert.equal(units[1].before, 'Every course, the community and the coach.');
  assert.equal(units[2].before, 'Every course, the community and the coach. Join for $249 a month.');
  assert.equal(units[2].text, 'From $249 a month, cancel anytime.');
});

test('hidden inline labels are absent while visible words remain even with aria-hidden', { timeout: 120000 }, async () => {
  const units = await textUnits('<p>$249<span hidden> hidden attribute</span><span style="display:none"> hidden display</span><span style="visibility:hidden"> hidden visibility</span><span style="opacity:0"> hidden opacity</span><span style="position:absolute;width:1px;height:1px;overflow:hidden"> screen reader label</span><span aria-hidden="true">/month</span></p><p>Next line.</p>');
  assert.deepEqual(units.map(one => one.text), ['$249/month', 'Next line.']);
  assert.equal(units[1].before, '$249/month');
});

test('a paragraph made entirely of inline elements is still one reading', { timeout: 120000 }, async () => {
  const units = await textUnits('<p><strong>Every lesson</strong><span> in the program.</span></p>');
  assert.deepEqual(units.map(one => one.text), ['Every lesson in the program.']);
});

test('coalescing a paragraph does not conceal an inline child that clips its words', { timeout: 120000 }, async () => {
  const units = await textUnits('<p>Read <span style="display:inline-block;width:10px;overflow:hidden;white-space:nowrap">the complete program</span>.</p>');
  assert.equal(units.length, 1);
  assert.equal(units[0].text, 'Read the complete program.');
  assert.equal(units[0].clipped, 'true');
});


test('block-separated spans and line breaks keep rendered word boundaries inside one paragraph', { timeout: 120000 }, async () => {
  const units = await textUnits('<p><span style="display:block">First claim.</span><span style="display:block">Second claim.</span>Third<br>claim.</p><p>$249<span>/month</span></p>');
  assert.deepEqual(units.map(one => one.text), ['First claim. Second claim. Third claim.', '$249/month']);
  assert.equal(units[1].before, 'First claim. Second claim. Third claim.');
});

test('tag-based rule filters see the emitted paragraph and heading rather than their inline children', { timeout: 120000 }, async () => {
  const rules = ['p', 'h1'].map(tag => ({
    ...textUnitTrace, id: 'unit-tag-' + tag, reads: { ...lines, ask_only_when: { tag } },
    state: '{tag}|{in_tag}|{text}',
  }));
  const report = await read('<p><strong>A paragraph entirely in one inline child.</strong></p><h1><span>A title entirely in one inline child.</span></h1>', rules);
  assert.deepEqual(report.refused, []);
  assert.deepEqual(report.not_read, []);
  assert.deepEqual(report.verdicts.map(one => [one.rubric, one.state]), [
    ['unit-tag-p', 'p|p|A paragraph entirely in one inline child.'],
    ['unit-tag-h1', 'h1|h1|A title entirely in one inline child.'],
  ]);
});

test('display contents keeps visible inline text without adding a separator or a second reading', { timeout: 120000 }, async () => {
  const units = await textUnits('<p>$249<span style="display:contents"><span>/month</span></span></p>');
  assert.deepEqual(units.map(one => one.text), ['$249/month']);
});
