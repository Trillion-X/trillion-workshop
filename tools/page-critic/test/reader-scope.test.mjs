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


// These optional contexts expose browser evidence only. The copy laws and their original model calibration cases
// are unchanged; retaining a genuine repeated claim or doubtful sentence here is not a model verdict about it.
const contextFields = ['text', 'before', 'subject_number', 'subject_heading', 'subject_before',
  'context_heading', 'context_after', 'context_complete'];
const subjectReads = { subject_roots: ['[data-offer-card]', '[data-library-entry]'] };
const adjacentReads = { context_headings: 'h1, h2, h3, h4, h5, h6', context_paragraphs: 'p' };
async function readerContexts(body, reads = {}) {
  const report = await read(body, [{ ...textUnitTrace, id: 'reader-context-trace', reads: { ...lines, ...reads },
    state: contextFields.map(name => '{' + name + '}').join('\u001f') }]);
  assert.deepEqual(report.refused, []);
  assert.deepEqual(report.not_read, []);
  return report.verdicts.map(one => Object.fromEntries(one.state.split('\u001f').map((value, index) => [contextFields[index], value])));
}

test('separate real offer containers keep equal prices and their own subject while global history crosses cards', { timeout: 120000 }, async () => {
  const units = await readerContexts('<article data-offer-card="backhand"><div><h3><span>Two-Handed Backhand Mastery</span></h3><p>$249<span>/month</span></p></div></article><article data-offer-card="serve"><div><h3>Serve Mastery Program</h3><p>$249<span>/month</span></p></div></article>', subjectReads);
  const prices = units.filter(one => one.text === '$249/month');
  assert.equal(prices.length, 2);
  assert.deepEqual(prices.map(one => [one.subject_number, one.subject_heading, one.subject_before]), [
    ['1', 'Two-Handed Backhand Mastery', 'Two-Handed Backhand Mastery'],
    ['2', 'Serve Mastery Program', 'Serve Mastery Program'],
  ]);
  assert.equal(prices[1].before, 'Two-Handed Backhand Mastery $249/month Serve Mastery Program');
});

test('the original same-card lesson duplicate remains a separate line with its entire prior claim', { timeout: 120000 }, async () => {
  const summary = 'You get all 30 lessons of the two-handed backhand program.';
  const duplicate = 'All 30 lessons of the two-handed backhand program';
  const units = await readerContexts('<article data-offer-card="backhand"><h3>Two-Handed Backhand Mastery</h3><p>' + summary + '</p><ul><li><p>' + duplicate + '</p></li></ul></article>', subjectReads);
  assert.deepEqual(units.map(one => one.text), ['Two-Handed Backhand Mastery', summary, duplicate]);
  assert.equal(units[2].subject_before, 'Two-Handed Backhand Mastery ' + summary);
  assert.equal(units[2].before, units[2].subject_before);
});

test('repeated price clauses and equal CTA nodes inside one subject keep all original bad-case evidence', { timeout: 120000 }, async () => {
  const summary = 'Every course, the community and the coach. $249 a month, cancel any time.';
  const cta = 'Join for $249 a month';
  const under = 'From $249 a month, cancel anytime.';
  const units = await readerContexts('<article data-offer-card="plan"><p>' + summary + '</p><button>' + cta + '</button><p>' + under + '</p><a href="/checkout">' + cta + '</a></article>', subjectReads);
  assert.deepEqual(units.map(one => one.text), [summary, cta, under, cta]);
  assert.equal(units[1].subject_before, summary);
  assert.equal(units[2].subject_before, summary + ' ' + cta);
  assert.equal(units[3].subject_before, summary + ' ' + cta + ' ' + under);
});

test('an original cancellation-detail good case keeps its full new information beside the prior CTA', { timeout: 120000 }, async () => {
  const detail = 'Cancel in two clicks from your account page, and keep access until the month ends.';
  const units = await readerContexts('<article data-offer-card="plan"><button>Join for $249 a month</button><p>' + detail + '</p></article>', subjectReads);
  assert.equal(units[1].text, detail);
  assert.equal(units[1].subject_before, 'Join for $249 a month');
});

test('the real multiline library button structure keeps each title and equal metadata in its own entry', { timeout: 120000 }, async () => {
  // Library.tsx uses a grid button with an itemCopy span; the canonical screen look gives its strong and span display:block.
  const style = '<style>.libraryList .libraryItem{display:grid;grid-template-columns:88px minmax(0,1fr);width:600px;height:auto;white-space:normal}.itemCopy strong,.itemCopy span{display:block;white-space:normal}</style>';
  const entry = (id, title) => '<button class="libraryItem" data-library-entry="' + id + '"><span style="width:88px;height:40px"></span><span class="itemCopy"><strong>' + title + '</strong><span>First Principles of Tennis · 1 minute</span></span></button>';
  const units = await readerContexts(style + '<div class="libraryList">' + entry('first', 'The First Axiom - The Court') + entry('second', 'The Second Axiom - The Ball') + '</div>', subjectReads);
  assert.deepEqual(units.map(one => one.text), ['The First Axiom - The Court', 'First Principles of Tennis · 1 minute', 'The Second Axiom - The Ball', 'First Principles of Tennis · 1 minute']);
  const metadata = units.filter(one => one.text === 'First Principles of Tennis · 1 minute');
  assert.deepEqual(metadata.map(one => [one.subject_number, one.subject_heading, one.subject_before]), [
    ['1', 'The First Axiom - The Court', 'The First Axiom - The Court'],
    ['2', 'The Second Axiom - The Ball', 'The Second Axiom - The Ball'],
  ]);
  assert.equal(metadata[1].before, 'The First Axiom - The Court First Principles of Tennis · 1 minute The Second Axiom - The Ball');
});

test('a subject keeps its complete earlier text while global before retains the original sixty-word bound', { timeout: 120000 }, async () => {
  const prior = Array.from({ length: 80 }, (_, index) => 'word' + index).join(' ');
  const units = await readerContexts('<article data-offer-card="plan"><h3>Plan</h3><p>' + prior + '</p><p>Next line.</p></article>', subjectReads);
  assert.equal(units[2].subject_before, 'Plan ' + prior);
  assert.equal(units[2].before, prior.split(' ').slice(-60).join(' '));
  assert.ok(units[2].subject_before.length > units[2].before.length);
});

test('an unmatched line falls back to unchanged global context and the first coaching price invents no prior price', { timeout: 120000 }, async () => {
  const units = await readerContexts('<p>Earlier page words.</p><article data-offer-card="coaching"><h3>Private Coaching With Jibran</h3><p>$999/month</p></article><p>Next page words.</p>', subjectReads);
  assert.equal(units[2].subject_before, 'Private Coaching With Jibran');
  assert.ok(!units[2].subject_before.includes('$999'));
  assert.equal(units[3].subject_number, '0');
  assert.equal(units[3].subject_heading, 'page');
  assert.equal(units[3].subject_before, units[3].before);
  assert.equal(units[3].before, 'Earlier page words. Private Coaching With Jibran $999/month');
});

test('subject metadata and history use visible words rather than hidden titles or accessibility-only labels', { timeout: 120000 }, async () => {
  const units = await readerContexts('<article data-offer-card="named"><h3 hidden>Hidden heading</h3><h3 style="position:absolute;width:1px;height:1px;overflow:hidden">Hidden label</h3><h3>Visible <span hidden>secret</span>plan</h3><p hidden>Hidden claim.</p><p>$249<span aria-hidden="true">/month</span></p></article><article data-offer-card="unnamed" aria-label="Unseen identifier"><p>Visible note.</p></article>', subjectReads);
  assert.deepEqual(units.map(one => one.text), ['Visible plan', '$249/month', 'Visible note.']);
  assert.equal(units[1].subject_heading, 'Visible plan');
  assert.equal(units[1].subject_before, 'Visible plan');
  assert.equal(units[2].subject_heading, 'article');
  assert.ok(!JSON.stringify(units).includes('Hidden'));
  assert.ok(!JSON.stringify(units).includes('Unseen identifier'));
});

test('literal question context contains every adjacent paragraph and stops at the next actual heading', { timeout: 120000 }, async () => {
  const question = 'Is hip-shoulder separation the real coil?';
  const first = 'Yes, the one with separation is the coil.';
  const second = 'The reason has to do with where the power of the stroke comes from.';
  const units = await readerContexts('<h3><span>' + question + '</span></h3><p>' + first + '</p><p>' + second + '</p><h3>Next question?</h3><p>Next answer.</p>', adjacentReads);
  assert.deepEqual(units.map(one => one.text), [question, first, second, 'Next question?', 'Next answer.']);
  for (const unit of units.slice(0, 3)) {
    assert.equal(unit.context_heading, question);
    assert.equal(unit.context_after, first + '\n' + second);
    assert.equal(unit.context_complete, 'true');
  }
  assert.equal(units[3].context_after, 'Next answer.');
  assert.equal(units[4].context_heading, 'Next question?');
});

test('a complete instructional answer keeps its progression beyond character 200 in both reading and context', { timeout: 120000 }, async () => {
  const question = 'Why does the two-handed backhand feel harder to learn than the forehand?';
  const answer = 'Two hands make it a little harder, and I feel that too. Start at level zero next to the net and raise the difficulty one level at a time, adding one piece of the stroke at a time, instead of learning it all at the baseline.';
  assert.ok(answer.length > 200);
  const units = await readerContexts('<h3>' + question + '</h3><p>' + answer + '</p>', adjacentReads);
  assert.deepEqual(units.map(one => one.text), [question, answer]);
  assert.equal(units[0].context_after, answer);
  assert.equal(units[1].context_after, answer);
  assert.equal(units[1].context_complete, 'true');
});

test('literal adjacent context never exempts an original doubtful-narrator gold in a paragraph or heading', { timeout: 120000 }, async () => {
  const doubtful = 'This approach has not been tested; it might someday help some students.';
  const units = await readerContexts('<h3>What will I learn?</h3><p>' + doubtful + '</p><h3>' + doubtful + '</h3><p>Read the next paragraph.</p>', adjacentReads);
  assert.equal(units.filter(one => one.text === doubtful).length, 2);
  assert.equal(units[1].context_heading, 'What will I learn?');
  assert.equal(units[1].context_after, doubtful);
  assert.equal(units[2].context_heading, doubtful);
  assert.equal(units[2].context_after, 'Read the next paragraph.');
  assert.equal(units[1].context_complete, 'true');
  assert.equal(units[2].context_complete, 'true');
});

test('adjacent context leaves hidden paragraphs and inline labels out while keeping visible aria-hidden words', { timeout: 120000 }, async () => {
  const units = await readerContexts('<h3>A question?</h3><p hidden>Hidden attribute.</p><p style="display:none">Hidden display.</p><p style="visibility:hidden">Hidden visibility.</p><p style="opacity:0">Hidden opacity.</p><p style="position:absolute;width:1px;height:1px;overflow:hidden">Hidden label.</p><p>The <span hidden>secret</span><em>visible answer</em><span aria-hidden="true"> remains.</span></p>', adjacentReads);
  assert.deepEqual(units.map(one => one.text), ['A question?', 'The visible answer remains.']);
  for (const unit of units) {
    assert.equal(unit.context_after, 'The visible answer remains.');
    assert.equal(unit.context_complete, 'true');
  }
  assert.ok(!JSON.stringify(units).includes('Hidden'));
  assert.ok(!JSON.stringify(units).includes('secret'));
});

test('visible nonparagraph continuations make adjacent context incomplete without hiding their readings', { timeout: 120000 }, async () => {
  const units = await readerContexts('<h3>A question?</h3><p>First answer paragraph.</p><div>A visible continuation outside a paragraph.</div><p>Last answer paragraph.</p><h3>Next question?</h3><p>Next answer.</p>', adjacentReads);
  assert.deepEqual(units.map(one => one.text), ['A question?', 'First answer paragraph.', 'A visible continuation outside a paragraph.', 'Last answer paragraph.', 'Next question?', 'Next answer.']);
  for (const unit of units.slice(0, 4)) {
    assert.equal(unit.context_after, 'First answer paragraph.\nLast answer paragraph.');
    assert.equal(unit.context_complete, 'false');
  }
  assert.equal(units[4].context_complete, 'true');
});

test('a missing heading or missing answer stays incomplete without inventing a question or answer', { timeout: 120000 }, async () => {
  const neutral = 'At the end you see whether the program fits you now and what to do next.';
  const units = await readerContexts('<p>' + neutral + '</p><h3>A question with no answer?</h3>', adjacentReads);
  assert.equal(units[0].text, neutral);
  assert.equal(units[0].context_heading, '');
  assert.equal(units[0].context_after, '');
  assert.equal(units[0].context_complete, 'false');
  assert.equal(units[1].context_heading, 'A question with no answer?');
  assert.equal(units[1].context_after, '');
  assert.equal(units[1].context_complete, 'false');
});

test('adjacent context is opt-in and an unselected heading still ends the preceding context', { timeout: 120000 }, async () => {
  const body = '<h3>Selected question?</h3><p>Selected answer.</p><h2>A different section</h2><p>A separate paragraph.</p>';
  const plain = await readerContexts(body);
  assert.ok(plain.every(one => one.context_heading === '' && one.context_after === '' && one.context_complete === 'false'));
  const chosen = await readerContexts(body, { ...adjacentReads, context_headings: 'h3' });
  assert.equal(chosen[0].context_after, 'Selected answer.');
  assert.equal(chosen[2].context_heading, '');
  assert.equal(chosen[3].context_heading, '');
  assert.equal(chosen[3].context_complete, 'false');
  assert.deepEqual(chosen.map(one => one.text), plain.map(one => one.text));
  assert.deepEqual(chosen.map(one => one.before), plain.map(one => one.before));
});
