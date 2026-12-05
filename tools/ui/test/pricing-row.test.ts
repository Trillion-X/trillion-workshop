// The pricing row, in one line of five: a card each for three offers, the bundle highlighted with its badge and its computed saving,
// and the card that books a call. The saving line comes from the reader (bundle-savings.mjs) and the page's words row; the card only draws it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';
import { bundleSavingsOf } from '../../funnels-and-offers/read-data/bundle-savings.mjs';

const card = new URL('../show/pricing/PricingCard.tsx', import.meta.url).pathname;
const row = new URL('./pricing-row-of-cards.tsx', import.meta.url).pathname;

// Fixture rows for these tests only.
const option = (id: string, amount_cents: number, payment_timing: string, interval?: string) => ({ id, label: id, amount_cents, currency: 'usd', payment_timing, ...(interval ? { interval } : {}) });
const single = (id: string) => ({ id, price_options: [option(`${id}:m`, 24900, 'recurring', 'month')] });
const offers = [single('offer:a'), single('offer:b'), single('offer:c')];
const bundle = { id: 'offer:all', includes_offer_ids: offers.map(item => item.id), price_options: [option('all:m', 29900, 'recurring', 'month')] };
const words = { badge: 'Most popular', saving: 'Save {percent}%' };
const saving = words.saving.replace('{percent}', String(bundleSavingsOf({ bundle, offers })[0].saved_percent));
const cardOf = (id: string, name: string, extra = {}) => ({ id, name, price: '$249', cadence: '/month', cta: { label: 'Checkout' }, ...extra });

test('the highlighted card draws its badge, an ink line and the saving line; the others draw none of them', async () => {
  const html = await renderAView(card, cardOf('all', 'Everything', { highlight: { badge: words.badge }, saving, compact: true }));
  assert.match(html, /data-pricing-badge[^>]*>Most popular</);
  assert.match(html, /data-highlighted/);
  assert.match(html, /border:2px solid #0f172a/);
  assert.match(html, /data-pricing-saving[^>]*>Save 59%</);
  const plain = await renderAView(card, cardOf('a', 'Forehand'));
  assert.doesNotMatch(plain, /data-pricing-badge|data-highlighted|data-pricing-saving/);
});

test('a plan\'s own saving replaces the card\'s, and a plan with none draws no line', async () => {
  const plans = { label: 'Price', options: [{ id: 'm', label: 'Monthly', price: '$299', saving: 'Save 59%' }, { id: 'l', label: 'Lifetime', price: '$2,499' }] };
  const html = await renderAView(card, cardOf('all', 'Everything', { plans, saving: 'Save 1%' }));
  assert.match(html, /Save 59%/);
  assert.doesNotMatch(html, /Save 1%/);
  const second = await renderAView(card, cardOf('all', 'Everything', { plans: { ...plans, options: [plans.options[1], plans.options[0]] } }));
  assert.doesNotMatch(second, /data-pricing-saving/);
});

test('the optional corner saving appears once above the name and keeps the separate highlight badge', async () => {
  const html = await renderAView(card, cardOf('all', 'Everything', { highlight: { badge: words.badge }, saving, savingPlacement: 'top-right' }));
  assert.match(html, /data-pricing-badge[^>]*>Most popular</);
  assert.match(html, /data-pricing-saving-placement="top-right"[^>]*>Save 59%</);
  assert.equal((html.match(/\bdata-pricing-saving(?:=|\s|>)/g) ?? []).length, 1);
  assert.ok(html.indexOf('Save 59%') < html.indexOf('Everything'));

  const ordinary = await renderAView(card, cardOf('all', 'Everything', { saving }));
  assert.match(ordinary, /data-pricing-saving-placement="price"[^>]*>Save 59%</);
  assert.ok(ordinary.indexOf('$249') < ordinary.indexOf('Save 59%'));

  const withoutSaving = await renderAView(card, cardOf('all', 'Everything', { savingPlacement: 'top-right' }));
  assert.doesNotMatch(withoutSaving, /data-pricing-saving/);
});

test('one plan supplies its price and checkout fields without a choice that has no alternative', async () => {
  const plans = { label: 'Price', options: [{ id: 'm', label: 'Monthly', price: '$999', cadence: '/month', hiddenFields: { priceOptionId: 'all:m' } }] };
  const html = await renderAView(card, cardOf('all', 'Everything', { plans, action: '/buy' }));
  assert.match(html, /\$999/);
  assert.match(html, /name="priceOptionId" value="all:m"/);
  assert.doesNotMatch(html, /role="radio(?:group)?"/);
});

test('a compact card sets its type smaller than a full one and fills its cell', async () => {
  const full = await renderAView(card, cardOf('a', 'Forehand', { framed: true }));
  const compact = await renderAView(card, cardOf('a', 'Forehand', { framed: true, compact: true }));
  assert.match(full, /font-size:clamp\(2\.925rem,4vw,3\.5rem\)/);
  assert.match(compact, /font-size:clamp\(2rem,2\.4vw,2\.35rem\)/);
  assert.match(compact, /width:100%/);
  assert.match(full, /width:min\(460px, 100%\)/);
});

test('five columns draw one row of five cells: three offers, the highlighted bundle, and the call card, in order', async () => {
  const cards = [cardOf('a', 'Forehand'), cardOf('b', 'Backhand'), cardOf('c', 'Serve'), cardOf('all', 'Everything', { highlight: { badge: words.badge }, saving }), { id: 'call', title: 'Book a call', fields: [{ name: 'email', label: 'Email' }], button: 'Book' }];
  const html = await renderAView(row, { columns: 5, cards });
  assert.match(html, /data-pricing-row="5"/);
  assert.match(html, /xl:grid-cols-5/);
  assert.match(html, /grid-cols-1/);
  assert.deepEqual([...html.matchAll(/data-pricing-row-cell="([^"]+)"/g)].map(found => found[1]), ['a', 'b', 'c', 'all', 'call']);
  assert.equal((html.match(/data-pricing-badge/g) ?? []).length, 1);
  assert.match(html, /data-contact-card/);
});

test('each column count asks for its own desktop class, and no cards draw nothing', async () => {
  const cards = [cardOf('a', 'A'), cardOf('b', 'B'), cardOf('c', 'C')];
  assert.match(await renderAView(row, { columns: 3, cards }), /xl:grid-cols-3/);
  assert.match(await renderAView(row, { columns: 4, cards }), /xl:grid-cols-4/);
  assert.doesNotMatch(await renderAView(row, { columns: 5, cards: [] }), /data-pricing-row/);
});
