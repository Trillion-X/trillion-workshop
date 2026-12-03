import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';

const group = new URL('../show/pricing/NextOffers.tsx', import.meta.url).pathname;
const cards = [
  { id: 'lifetime', label: 'Upgrade', name: 'Lifetime', price: '$999', cadence: ' once', note: 'Pay once.', cta: { label: 'Get lifetime' }, action: '/start-checkout', hiddenFields: { plan: 'lifetime' } },
  { id: 'book', label: 'Goes well with', name: 'The recipe book', price: '$29', cta: { label: 'Add the book', href: '/book' }, features: [{ id: 'f', label: 'Every recipe' }] },
];

test('one labelled card per link, in order, under the heading and line', async () => {
  const html = await renderAView(group, { heading: 'Go further', lead: 'Two ways on.', cards });
  for (const word of ['Go further', 'Two ways on.', 'Upgrade', 'Goes well with', 'Lifetime', '$999', 'Pay once.', 'Get lifetime', 'The recipe book', '$29', 'Every recipe']) assert.ok(html.includes(word), word);
  assert.match(html, /<h2[^>]*>Go further/);
  assert.equal((html.match(/data-offer-card=/g) ?? []).length, 2);
  assert.ok(html.indexOf('data-next-offer="lifetime"') < html.indexOf('data-next-offer="book"'));
  assert.match(html, /<ul[^>]*>[\s\S]*<li[^>]*data-next-offer="lifetime"/);
});

test('each card keeps its own post and its own link button', async () => {
  const html = await renderAView(group, { heading: 'Go further', cards });
  assert.match(html, /action="\/start-checkout"/);
  assert.match(html, /name="plan"/);
  assert.match(html, /href="\/book"/);
});

test('a card with no label draws none, and no links draws no group', async () => {
  const html = await renderAView(group, { heading: 'Go further', cards: [{ ...cards[1], label: undefined }] });
  assert.doesNotMatch(html, /data-next-offer-label/);
  assert.equal(await renderAView(group, { heading: 'Go further', cards: [] }), '');
});
