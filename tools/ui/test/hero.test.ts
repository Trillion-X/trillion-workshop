import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';
import { readFileSync } from 'node:fs';

// renderAView draws an entry's `View`; the Hero part is exported as `Hero`, so a one-line entry names it as View.
const entry = new URL('./hero-as-view.tsx', import.meta.url).pathname;

test('the hero draws its heading plain, its lead, and one action with its note', async () => {
  const html = await renderAView(entry, { heading: 'Learn tennis from first principles', lead: 'One lesson at a time.', cta: { label: 'Start', href: '/start' }, note: 'Cancel any time.' });
  assert.match(html, /Learn tennis from first/);
  assert.match(html, /principles/);
  assert.match(html, /One lesson at a time\./);
  assert.match(html, /href="\/start"/);
  assert.match(html, /Cancel any time\./);
});

test('no action is drawn unless both its words and its address are given', async () => {
  assert.doesNotMatch(await renderAView(entry, { heading: 'Two words', cta: { label: 'Start', href: '' } }), /data-cta-block/);
  assert.doesNotMatch(await renderAView(entry, { heading: 'Two words' }), /data-cta-block/);
});

test('the hero is pure: no script', async () => {
  assert.doesNotMatch(await renderAView(entry, { heading: 'Two words' }), /<script/);
});

test('the heading is the page\'s one h1, and the words its row marks with asterisks are drawn as Emphasis', async () => {
  const html = await renderAView(entry, { heading: 'Master tennis *as fast as humanly possible*.' });
  assert.equal((html.match(/<h1/g) ?? []).length, 1);
  assert.match(html, /<h1[^>]*>.*Master tennis.*<\/h1>/s);
  // The marked words are one Emphasis; the sentence's full stop stays outside it as plain words, and no asterisk is drawn.
  assert.match(html, /<span class="bitfield-emphasis" data-emphasis="">as fast as humanly possible<svg/);
  assert.match(html, /<\/svg><\/span>\./);
  assert.doesNotMatch(html, /\*/);
});

test('the lead marks its words the same way, and a section Heading is an h2 with its marked words', async () => {
  const html = await renderAView(entry, { heading: 'Two words', lead: 'Better, *fastest*. You do it.' });
  assert.match(html, /Better, <span class="bitfield-emphasis" data-emphasis="">fastest<svg/);
  const heading = await renderAView(new URL('./heading-as-view.tsx', import.meta.url).pathname, { text: 'Train with *us.*' });
  assert.match(heading, /<h2[^>]*>.*Train with .*<span class="bitfield-emphasis" data-emphasis="">us\.<svg/s);
  assert.doesNotMatch(heading, /<h1/);
});

test('with no words marked, no word of the heading is drawn with emphasis by its place', async () => {
  const hero = await renderAView(entry, { heading: 'Learn tennis from first principles' });
  assert.match(hero, /Learn tennis from first principles/);
  assert.doesNotMatch(hero, /data-emphasis|color:\s*#008652/i);
});

test('the hero draws its scene under the action: one looping video with its still, across the column', async () => {
  const html = await renderAView(entry, { heading: 'Two words', cta: { label: 'Go', href: '/go' }, media: { src: '/hero/a.mp4', poster: '/hero/a.jpg', alt: 'A forehand' } });
  assert.match(html, /class="bitfield-hero-scene"/);
  assert.match(html, /<video[^>]*poster="\/hero\/a\.jpg"[^>]*src="\/hero\/a\.mp4"/);
  assert.ok(html.indexOf('data-cta-block') < html.indexOf('bitfield-hero-scene'), 'the scene is under the action');
  assert.doesNotMatch(await renderAView(entry, { heading: 'Two words' }), /bitfield-hero-scene"/);
});

test('a spaced Heading has its own room, a framed card draws its own surface, and a Section is the shell of its size', async () => {
  const spaced = await renderAView(new URL('./heading-as-view.tsx', import.meta.url).pathname, { text: 'Train with us.', spaced: true });
  assert.match(spaced, /margin:clamp\(1\.743rem,4\.15vw,3\.32rem\) 0/);
  const framed = await renderAView(new URL('../show/pricing/ContactCard.tsx', import.meta.url).pathname, { framed: true, title: 'T', fields: [], button: 'Go' });
  assert.match(framed, /border-radius:22px/);
  const plain = await renderAView(new URL('../show/pricing/ContactCard.tsx', import.meta.url).pathname, { title: 'T', fields: [], button: 'Go' });
  assert.doesNotMatch(plain, /border-radius:22px/);
});

// The hero's call to action is the Button's `cta` emphasis, so its weight is the look's --cta-font-weight.
test('the hero call to action takes the look\'s call-to-action weight', async () => {
  const html = await renderAView(entry, { heading: 'A headline here', cta: { label: 'See pricing', href: '/pricing' } });
  assert.match(html, /--cta-font-weight/);
});

// A heading balances its lines unless the look says otherwise: a site whose headings fill each line gives --statement-text-wrap.
test('the heading takes its line filling from the look and balances by default', async () => {
  const html = await renderAView(entry, { heading: 'A headline here', cta: { label: 'Go', href: '/go' } });
  assert.match(html, /text-wrap:\s*var\(--statement-text-wrap, balance\)/);
});

// The call to action is one part that owns its size, corner, arrow, weight and the room around it, each from the look.
test('the call to action block draws its size, corner, arrow and room from the look', async () => {
  const html = await renderAView(entry, { heading: 'A headline here', cta: { label: 'See pricing', href: '/pricing' } });
  assert.match(html, /button-height-cta/);
  assert.match(html, /--radius-cta/);
  assert.match(html, /--cta-block-space/);
  assert.match(html, /items-center/);
  assert.match(html, /<svg/);
});

test('a section right under another section takes no top padding, so stacked sections are one padding apart', async () => {
  const html = await renderAView(entry, { heading: 'How my courses compare', lead: 'Side by side.', padding: 'compact' });
  assert.match(html, /^<section class="bitfield-section-shell bitfield-section-padding-compact"/);
  const css = (await import('node:fs')).readFileSync(new URL('../show/marketing-page/MarketingPagePrimitives.tsx', import.meta.url), 'utf8');
  assert.match(css, /\.bitfield-section-shell \+ \.bitfield-section-shell \{ padding-top: 0; \}/);
  assert.doesNotMatch(css, /bitfield-hero-section/);
});

// Emphasis is one shared text capability: any words a row gives may mark words between asterisks, and every part that draws
// a row's words (a hero's heading and lead, a section Heading, StatementText, a call to action's words and note, a price card's
// name, note and lines, a quote) draws them as the one Emphasis. How it looks is the look's CSS variables, never a part's own colour.
const viewOf = (name: string) => new URL(name, import.meta.url).pathname;
const EMPHASIS = (words: string) => new RegExp(`<span class="bitfield-emphasis" data-emphasis="">${words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<svg`);

test('a row marks emphasis with asterisks; an escaped or lone asterisk stays a plain asterisk', async () => {
  const two = await renderAView(viewOf('heading-as-view.tsx'), { text: '*One* and *two*' });
  assert.equal((two.match(/data-emphasis/g) ?? []).length, 2);
  const escaped = await renderAView(viewOf('heading-as-view.tsx'), { text: '5 \\* 3 = 15, a lone * star' });
  assert.match(escaped, /5 \* 3 = 15, a lone \* star/);
  assert.doesNotMatch(escaped, /data-emphasis/);
});

test('every text part draws the words its row marks as the one Emphasis, with no asterisk left on the page', async () => {
  const drawn: Array<[string, string, unknown, string]> = [
    ['hero heading', 'hero-as-view.tsx', { heading: 'Hit it *effortlessly.*' }, 'effortlessly.'],
    ['hero lead', 'hero-as-view.tsx', { heading: 'Two words', lead: 'Stop *tweaking* every swing.' }, 'tweaking'],
    ['section heading', 'heading-as-view.tsx', { text: 'Train with *us.*' }, 'us.'],
    ['statement text', 'statement-text-as-view.tsx', { lines: [[{ text: 'A ' }, { text: 'marked', solid: true }]] }, 'marked'],
    ['call to action words', 'cta-block-as-view.tsx', { href: '/go', label: 'Upgrade my *swing* today' }, 'swing'],
    ['call to action note', 'cta-block-as-view.tsx', { href: '/go', label: 'Go', note: 'Cancel *any time*.' }, 'any time'],
    ['price card name', '../show/pricing/PricingCard.tsx', { id: 'a', name: 'The *whole* course', price: '$249', cta: { label: 'Go' } }, 'whole'],
    ['price card note', '../show/pricing/PricingCard.tsx', { id: 'a', name: 'Course', note: 'Watch *forever*.', price: '$249', cta: { label: 'Go' } }, 'forever'],
    ['price card line', '../show/pricing/PricingCard.tsx', { id: 'a', name: 'Course', price: '$249', cta: { label: 'Go' }, features: [{ id: 'f', label: 'Every *forehand* lesson' }] }, 'forehand'],
    ['quote', 'quote-marquee-as-view.tsx', { items: [{ kind: 'quote', text: 'My forehand is *effortless* now.', attribution: 'A student' }] }, 'effortless'],
  ];
  for (const [part, view, props, words] of drawn) {
    const html = await renderAView(viewOf(view), props);
    assert.match(html, EMPHASIS(words), `${part} draws its marked words as Emphasis`);
    assert.doesNotMatch(html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/"[^"]*"/g, '""'), /\*/, `${part} draws no asterisk`);
  }
});

test('the look of emphasis is the look rows\' CSS variables; no part names its own emphasis colour', () => {
  const primitives = readFileSync(new URL('../show/marketing-page/MarketingPagePrimitives.tsx', import.meta.url), 'utf8');
  const rule = primitives.match(/\.bitfield-emphasis \{[^}]*\}/)?.[0] ?? '';
  for (const variable of ['--emphasis-ink', '--emphasis-face', '--emphasis-style', '--emphasis-weight', '--emphasis-size']) assert.match(rule, new RegExp(variable));
  assert.doesNotMatch(rule, /#[0-9a-f]{3,8}\b/i, 'no colour is written in the emphasis rule');
  assert.match(primitives, /display: var\(--emphasis-stroke, none\)/, 'the pen stroke is drawn only when the look asks for it');
  for (const file of ['../show/marketing-page/Hero.tsx', '../show/marketing-page/Heading.tsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /highlight|#008652/, `${file} has no part-only highlight`);
  }
});
