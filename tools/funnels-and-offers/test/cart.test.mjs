// tools/funnels-and-offers/test/cart.test.mjs
// The cart reader on made-up tennis offers: lines and totals from the rows, swap and add choices read only from each link's
// in_cart, a link with none left out, choices that would make a cart the checkout refuses left out, and refused carts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readACart } from '../read-data/cart.mjs';

const monthly = (id, cents, extra = {}) => ({ id, label: 'Monthly', amount_cents: cents, currency: 'usd', payment_timing: 'subscription', interval: 'month', ...extra });
const yearly = (id, cents) => ({ id, label: 'Yearly', amount_cents: cents, currency: 'usd', payment_timing: 'subscription', interval: 'year' });
const once = (id, cents, label = 'Lifetime') => ({ id, label, amount_cents: cents, currency: 'usd', payment_timing: 'one_time' });
const link = (offer_id, relation, in_cart, price_option_id) => ({ offer_id, relation, shown_when: ['in-cart'], ...(in_cart ? { in_cart } : {}), ...(price_option_id ? { price_option_id } : {}) });

const offers = [
  { id: 'offer:forehand', label: 'Forehand', access_refs: ['access:forehand'], price_options: [monthly('price:fh:monthly', 24900), once('price:fh:lifetime', 199900)],
    leads_to: [
      link('offer:bundle', 'upsell', 'swap', 'price:bundle:monthly'),
      link('offer:forehand', 'upsell', 'swap', 'price:fh:lifetime'),
      link('offer:coach', 'add-on', 'add'),
      link('offer:lesson', 'cross-sell', 'add'),
      link('offer:serve', 'cross-sell'),
    ] },
  { id: 'offer:serve', label: 'Serve', access_refs: ['access:serve'], price_options: [monthly('price:sv:monthly', 24900)] },
  { id: 'offer:bundle', label: 'All three', access_refs: ['access:forehand', 'access:serve', 'access:backhand'],
    price_options: [monthly('price:bundle:monthly', 29900), once('price:bundle:lifetime', 249900)],
    leads_to: [link('offer:forehand', 'downsell', 'swap', 'price:fh:monthly'), link('offer:serve', 'add-on', 'add'), link('offer:coach', 'add-on', 'add')] },
  { id: 'offer:coach', label: 'AI coach', access_refs: ['access:ai-coach'], price_options: [yearly('price:coach:yearly', 49000), monthly('price:coach:monthly', 4900)] },
  { id: 'offer:lesson', label: 'Private lesson', access_refs: ['access:lesson'], price_options: [once('price:lesson:once', 15000, 'One lesson')] },
  { id: 'offer:retired', label: 'Retired', for_sale: false, access_refs: [], price_options: [monthly('price:retired', 100)] },
];
const forehandMonthly = { offerId: 'offer:forehand', priceOptionId: 'price:fh:monthly' };
const read = (items, extra = {}) => readACart({ offers, items, ...extra });

test('lines and totals come from the rows, each line with the cart without it', () => {
  const cart = read([forehandMonthly, { offerId: 'offer:lesson', priceOptionId: 'price:lesson:once' }]);
  assert.equal(cart.refused, null);
  assert.deepEqual(cart.lines.map(({ label, option_label, cadence, amount_due_today_cents, repeats }) => [label, option_label, cadence, amount_due_today_cents, repeats]), [
    ['Forehand', 'Monthly', 'month', '24900', { interval: 'month', amount_cents: '24900' }],
    ['Private lesson', 'One lesson', 'one_time', '15000', null],
  ]);
  assert.deepEqual(cart.lines[0].without, [{ offerId: 'offer:lesson', priceOptionId: 'price:lesson:once' }]);
  assert.deepEqual(cart.totals, { currency: 'usd', payment_mode: 'subscription', interval: 'month', trial_days: 0, amount_due_today_cents: '39900', recurring_amount_cents: '24900' });
});

test('swap and add come only from in_cart; a link without it is not a cart choice', () => {
  const { choices } = read([forehandMonthly]);
  assert.deepEqual(choices.map(choice => [choice.in_cart, choice.relation, choice.offer_id, choice.price_option_id]), [
    ['swap', 'upsell', 'offer:bundle', 'price:bundle:monthly'],
    ['swap', 'upsell', 'offer:forehand', 'price:fh:lifetime'],
    ['add', 'add-on', 'offer:coach', 'price:coach:monthly'],
    ['add', 'cross-sell', 'offer:lesson', 'price:lesson:once'],
  ]);
  const [bundle, lifetime, coach] = choices;
  assert.deepEqual(bundle.replaces, { offer_id: 'offer:forehand', price_option_id: 'price:fh:monthly' });
  assert.deepEqual(bundle.items, [{ offerId: 'offer:bundle', priceOptionId: 'price:bundle:monthly' }]);
  assert.equal(bundle.totals.amount_due_today_cents, '29900');
  assert.deepEqual(lifetime.items, [{ offerId: 'offer:forehand', priceOptionId: 'price:fh:lifetime' }]);
  assert.equal(lifetime.totals.payment_mode, 'payment');
  assert.equal(coach.replaces, null);
  assert.deepEqual(coach.items, [forehandMonthly, { offerId: 'offer:coach', priceOptionId: 'price:coach:monthly' }]);
  assert.deepEqual([coach.totals.amount_due_today_cents, coach.totals.recurring_amount_cents], ['29800', '29800']);
  const relabelled = offers.map(row => ({ ...row, leads_to: row.leads_to?.map(entry => ({ ...entry, relation: 'anything' })) }));
  assert.deepEqual(readACart({ offers: relabelled, items: [forehandMonthly] }).choices.map(choice => choice.in_cart), ['swap', 'swap', 'add', 'add']);
});

test('a link with no price option takes the first of the target prices that keeps one interval', () => {
  const coach = read([forehandMonthly]).choices.find(choice => choice.offer_id === 'offer:coach');
  assert.equal(coach.price_option_id, 'price:coach:monthly');
  const lifetimeCart = read([{ offerId: 'offer:forehand', priceOptionId: 'price:fh:lifetime' }]);
  assert.equal(lifetimeCart.choices.find(choice => choice.offer_id === 'offer:coach').price_option_id, 'price:coach:yearly');
});

test('an add already in the cart, or whose access the cart already gives, is dropped; so is a swap to an offer in the cart', () => {
  const withCoach = read([forehandMonthly, { offerId: 'offer:coach', priceOptionId: 'price:coach:monthly' }]);
  assert.deepEqual(withCoach.choices.map(choice => choice.offer_id), ['offer:bundle', 'offer:forehand', 'offer:lesson']);
  const bundle = read([{ offerId: 'offer:bundle', priceOptionId: 'price:bundle:monthly' }]);
  assert.deepEqual(bundle.choices.map(choice => [choice.in_cart, choice.offer_id]), [['swap', 'offer:forehand'], ['add', 'offer:coach']]);
  const both = read([{ offerId: 'offer:bundle', priceOptionId: 'price:bundle:monthly' }, forehandMonthly]);
  assert.equal(both.choices.some(choice => choice.from_offer_id === 'offer:bundle' && choice.offer_id === 'offer:forehand'), false);
  assert.equal(both.choices.some(choice => choice.from_offer_id === 'offer:forehand' && choice.offer_id === 'offer:bundle'), false);
});

test('what the buyer holds already is not offered again', () => {
  const held = read([forehandMonthly], { held_offers: [{ offer_id: 'offer:lesson' }], held_access_refs: ['access:ai-coach'] });
  assert.deepEqual(held.choices.map(choice => choice.offer_id), ['offer:bundle', 'offer:forehand']);
});

test('a choice that would make a cart the checkout refuses is left out', () => {
  const yearlyOnly = offers.map(row => (row.id === 'offer:coach' ? { ...row, price_options: [yearly('price:coach:yearly', 49000)] } : row));
  assert.equal(readACart({ offers: yearlyOnly, items: [forehandMonthly] }).choices.some(choice => choice.offer_id === 'offer:coach'), false);
  const euro = offers.map(row => (row.id === 'offer:lesson' ? { ...row, price_options: [{ ...once('price:lesson:once', 15000), currency: 'eur' }] } : row));
  assert.equal(readACart({ offers: euro, items: [forehandMonthly] }).choices.some(choice => choice.offer_id === 'offer:lesson'), false);
});

test('mixed intervals, an offer not for sale, an unknown price and a doubled offer are refused, with the lines that could be read', () => {
  const mixed = read([forehandMonthly, { offerId: 'offer:coach', priceOptionId: 'price:coach:yearly' }]);
  assert.match(mixed.refused, /one interval: month and year/);
  assert.equal(mixed.totals, null);
  assert.deepEqual(mixed.choices, []);
  assert.equal(mixed.lines.length, 2);
  const retired = read([forehandMonthly, { offerId: 'offer:retired', priceOptionId: 'price:retired' }]);
  assert.match(retired.refused, /not published/);
  assert.deepEqual(retired.lines.map(line => line.offer_id), ['offer:forehand']);
  assert.match(read([{ offerId: 'offer:forehand', priceOptionId: 'price:nope' }]).refused, /not published/);
  assert.match(read([forehandMonthly, forehandMonthly]).refused, /each offer once/);
  assert.deepEqual(read([]), { lines: [], choices: [], totals: null, refused: null });
  assert.match(readACart().refused, /between one and/);
});

test('an add-on whose access a monthly plan includes is never offered beside it, and is offered beside the lifetime that gives it only for a year', () => {
  const rows = [
    { id: 'offer:program', label: 'Program', access_refs: ['access:program', 'access:coach'],
      price_options: [monthly('price:program:monthly', 24900), { ...once('price:program:lifetime', 199900), access_lasts_days: { 'access:coach': 365 } }],
      leads_to: [link('offer:coach', 'add-on', 'add', 'price:coach:after-a-free-year')] },
    { id: 'offer:coach', label: 'Coach', access_refs: ['access:coach'],
      price_options: [{ ...monthly('price:coach:after-a-free-year', 4900), label: 'Free for your first year, then monthly', trial_days: 365 }] },
  ];
  assert.deepEqual(readACart({ offers: rows, items: [{ offerId: 'offer:program', priceOptionId: 'price:program:monthly' }] }).choices, []);
  const lifetime = readACart({ offers: rows, items: [{ offerId: 'offer:program', priceOptionId: 'price:program:lifetime' }] });
  assert.equal(lifetime.choices.length, 1);
  const [coach] = lifetime.choices;
  assert.deepEqual([coach.in_cart, coach.offer_id, coach.amount_due_today_cents, coach.repeats], ['add', 'offer:coach', '0', { interval: 'month', amount_cents: '4900' }]);
  assert.deepEqual(coach.totals, { currency: 'usd', payment_mode: 'subscription', interval: 'month', trial_days: 365, amount_due_today_cents: '199900', recurring_amount_cents: '4900' });
});
