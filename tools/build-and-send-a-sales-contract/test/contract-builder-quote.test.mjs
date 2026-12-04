// A private deal is priced from the offer's own rows through the offers owner (funnels-and-offers): an offer with priced
// parts part by part, an offer with none at its price option. The builder keeps no price of its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quoteADeal, fillTemplate, composeMessage } from '../do-work/contract-builder-quote.mjs';

const part = (piece, option_key, basis, extra = {}) => ({ offer: 'offer:coaching', piece, option_key, basis, label: `${piece} ${option_key}`, unit: null, amount_cents: 0, percent: null, shown_publicly: true, ...extra });
const parts = [
  part('format', 'online', 'flat'),
  part('length', 'per-hour', 'per_unit', { amount_cents: 50000, unit: 'hour' }),
  part('length', 'per-day', 'per_unit', { amount_cents: null, unit: 'day' }),
  part('publicity', 'private', 'flat', { shown_publicly: false }),
  part('publicity', 'public', 'percent', { amount_cents: null, percent: -25, shown_publicly: false }),
  part('testimonial', 'gives', 'percent', { amount_cents: null, percent: -10, shown_publicly: false }),
  part('testimonial', 'none', 'flat', { shown_publicly: false }),
  part('travel', 'at-cost', 'at_cost', { amount_cents: null }),
];
// The two deals the offer rows sell: coaching priced by its parts (its option is a pay-what-you-agree amount), and the
// monthly tier priced by its one option.
const offers = [
  { id: 'offer:coaching', label: 'Private coaching', for_sale: true, price_options: [{ id: 'price:coaching:one-time', label: 'Private coaching', currency: 'usd', payment_timing: 'one_time',
    voluntary_amount_policy: { currency: 'usd', min_cents: 100, max_cents: 99999999, allow_free: false, allow_custom: true, suggested_cents: [] } }] },
  { id: 'offer:inner-circle', label: 'Inner circle', for_sale: true, price_options: [{ id: 'price:inner-circle:monthly', label: '$999 /month', currency: 'usd', interval: 'month', amount_cents: 99900, payment_timing: 'recurring' }] },
  { id: 'offer:two-ways', label: 'Two ways', for_sale: true, price_options: [{ id: 'a', label: 'A', amount_cents: 100 }, { id: 'b', label: 'B', amount_cents: 200 }] },
];
const coachingChoices = { format: { option: 'online', quantity: 1 }, length: { option: 'per-hour', quantity: 2 }, publicity: { option: 'public' }, testimonial: { option: 'gives' }, travel: { option: 'at-cost' } };
const words = { at_cost: 'at cost', unpriced: 'not priced yet', link_not_yet: 'made when sent', payment_not_set_up: 'payment link not set up' };
const money = cents => `$${(cents / 100).toFixed(2)}`;

test('a coaching deal is priced from its offer and price-part rows: two hours, a public and a testimonial discount', () => {
  const quote = quoteADeal({ offers, parts, offer_id: 'offer:coaching', choices: coachingChoices });
  assert.equal(quote.offer_label, 'Private coaching');
  assert.equal(quote.total_cents, 100000 - 25000 - 10000);
  assert.equal(quote.status, 'priced');
  assert.deepEqual(quote.lines.find(line => line.piece === 'travel'), { piece: 'travel', option: 'at-cost', label: 'travel at-cost', unit: null, basis: 'at_cost', quantity: 1, amount_cents: null });
});

test('the monthly tier is priced from its offer row: its one price option, $999 a month', () => {
  const quote = quoteADeal({ offers, offer_id: 'offer:inner-circle' });
  assert.deepEqual(quote, {
    offer_id: 'offer:inner-circle', offer_label: 'Inner circle', currency: 'usd', total_cents: 99900, status: 'priced',
    lines: [{ piece: null, option: 'price:inner-circle:monthly', label: '$999 /month', unit: 'month', basis: 'flat', quantity: 1, amount_cents: 99900 }],
  });
});

test('a changed offer row changes the deal: nothing here keeps the old price', () => {
  const raised = offers.map(offer => (offer.id === 'offer:inner-circle' ? { ...offer, price_options: [{ ...offer.price_options[0], amount_cents: 129900 }] } : offer));
  assert.equal(quoteADeal({ offers: raised, offer_id: 'offer:inner-circle' }).total_cents, 129900);
  const dearer = parts.map(row => (row.option_key === 'per-hour' ? { ...row, amount_cents: 60000 } : row));
  assert.equal(quoteADeal({ offers, parts: dearer, offer_id: 'offer:coaching', choices: coachingChoices }).total_cents, 120000 - 30000 - 12000);
});

test('an unpriced part makes the total null, not zero', () => {
  const quote = quoteADeal({ offers, parts, offer_id: 'offer:coaching', choices: { ...coachingChoices, length: { option: 'per-day', quantity: 1 } } });
  assert.equal(quote.total_cents, null);
  assert.equal(quote.status, 'ask');
});

test('an amount the seller changes on the spot is laid over the chosen part and counted by the owner\'s quote', () => {
  const quote = quoteADeal({ offers, parts, offer_id: 'offer:coaching', choices: { ...coachingChoices, length: { option: 'per-hour', quantity: 1, amount_cents: 40000 }, publicity: { option: 'private' }, testimonial: { option: 'none' } } });
  assert.equal(quote.lines.find(line => line.piece === 'length').amount_cents, 40000);
  assert.equal(quote.total_cents, 40000);
});

test('a per-unit part needs a whole number of units, and every piece needs one chosen option', () => {
  assert.throws(() => quoteADeal({ offers, parts, offer_id: 'offer:coaching', choices: { ...coachingChoices, length: { option: 'per-hour', quantity: 0 } } }), /whole number/);
  assert.throws(() => quoteADeal({ offers, parts, offer_id: 'offer:coaching', choices: { format: { option: 'online' } } }), /exactly one chosen option/);
});

test('a deal names an offer that exists, and one of its options when it has several', () => {
  assert.throws(() => quoteADeal({ offers, offer_id: 'offer:gone' }), /offer:gone is not an offer row/);
  assert.throws(() => quoteADeal({ offers, offer_id: 'offer:two-ways' }), /2 price options/);
  assert.equal(quoteADeal({ offers, offer_id: 'offer:two-ways', option_id: 'b' }).total_cents, 200);
  assert.throws(() => quoteADeal({ offers, offer_id: 'offer:two-ways', option_id: 'c' }), /no price option c/);
});

test('the message carries the customer, the lines, the total and the words where a value is not set', () => {
  const quote = quoteADeal({ offers, parts, offer_id: 'offer:coaching', choices: coachingChoices });
  const message = composeMessage({
    sender: { name: 'Sender', from_address: 'Sender <hello@example.test>', reply_to: 'hello@example.test', mailing_address: '1 Street' },
    customer: { name: 'Test Customer', email: 'customer@example.test' },
    template: { subject: 'Your offer, {name}', body: 'Offer: {offer}\n{lines}\nTotal: {total}\nLink: {link}\nPayment: {payment}\n{signature}' },
    offerLabel: quote.offer_label, lines: quote.lines, total_cents: quote.total_cents, link: null, money, words,
  });
  assert.equal(message.to, 'customer@example.test');
  assert.equal(message.subject, 'Your offer, Test Customer');
  assert.match(message.body, /Total: \$650\.00/);
  assert.match(message.body, /length per-hour — 2 × \$1000\.00/);
  assert.match(message.body, /Link: made when sent/);
  assert.match(message.body, /Payment: payment link not set up/);
  assert.match(message.body, /at cost/);
});

test('an unknown placeholder stays as written', () => {
  assert.equal(fillTemplate('a {b} c {d}', { b: 'x' }), 'a x c {d}');
});
