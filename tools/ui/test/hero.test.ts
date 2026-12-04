import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';

// renderAView draws an entry's `View`; the Hero part is exported as `Hero`, so a one-line entry names it as View.
const entry = new URL('./hero-as-view.tsx', import.meta.url).pathname;

test('the hero draws its heading with the last word solid, its lead, and one action with its note', async () => {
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

test('the heading is the page\'s one h1, and the words `highlight` names are the ones drawn solid', async () => {
  const html = await renderAView(entry, { heading: 'Master tennis as fast as humanly possible.', highlight: 'as fast as humanly possible' });
  assert.equal((html.match(/<h1/g) ?? []).length, 1);
  assert.match(html, /<h1[^>]*>.*Master tennis.*<\/h1>/s);
  // The solid part holds the whole phrase and the sentence's full stop stays outside it as plain words.
  assert.match(html, /as fast as humanly possible<[^>]*>[^<]*<\/[^>]*>\s*<[^>]*>?\.?/s);
});

test('the lead can draw named words solid, and a section Heading is an h2 with its highlight', async () => {
  const html = await renderAView(entry, { heading: 'Two words', lead: 'Better, fastest. You do it.', lead_highlight: 'fastest' });
  assert.match(html, /Better, <span[^>]*>fastest<\/span>\. You do it\./);
  const heading = await renderAView(new URL('./heading-as-view.tsx', import.meta.url).pathname, { text: 'Train with us.', highlight: 'us.' });
  assert.match(heading, /<h2[^>]*>.*Train with .*<span[^>]*>us\.<\/span>/s);
  assert.doesNotMatch(heading, /<h1/);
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
