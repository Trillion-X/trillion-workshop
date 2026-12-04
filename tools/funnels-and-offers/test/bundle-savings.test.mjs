// A bundle's saving is computed from the offers rows: per bundle price option, against the sum of the same kind of option of each
// included offer for sale, as cents and a whole percent rounded down; every case that cannot be compared gives no saving.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bundleSavingsOf } from '../read-data/bundle-savings.mjs';

// Fixture amounts for these tests only.
const option = (id, amount_cents, payment_timing, interval, currency = 'usd') => ({ id, label: id, amount_cents, currency, payment_timing, ...(interval ? { interval } : {}) });
const offer = (id, ...price_options) => ({ kind: 'commercial-offer', id, label: id, price_options });
const single = id => offer(id, option(`${id}:m`, 24900, 'recurring', 'month'), option(`${id}:life`, 199900, 'one_time'));
const offers = [single('offer:a'), single('offer:b'), single('offer:c')];
const bundle = { id: 'offer:all', includes_offer_ids: ['offer:a', 'offer:b', 'offer:c'], price_options: [option('all:m', 29900, 'recurring', 'month'), option('all:life', 249900, 'one_time')] };

test('monthly 299 against 3 x 249 saves 448 and 59 percent (59.97 rounded down); lifetime 2499 against 3 x 1999 saves 58 percent', () => {
  assert.deepEqual(bundleSavingsOf({ bundle, offers }), [
    { price_option_id: 'all:m', saved_cents: 44800, saved_percent: 59 },
    { price_option_id: 'all:life', saved_cents: 349800, saved_percent: 58 },
  ]);
});

test('the percent is never rounded up', () => {
  const near = { ...bundle, price_options: [option('p', 7000, 'one_time')] };
  const cheap = [offer('offer:a', option('x', 5000, 'one_time')), offer('offer:b', option('y', 5000, 'one_time'))];
  assert.equal(bundleSavingsOf({ bundle: { ...near, includes_offer_ids: ['offer:a', 'offer:b'] }, offers: cheap })[0].saved_percent, 30);
  const odd = [offer('offer:a', option('x', 3333, 'one_time')), offer('offer:b', option('y', 3333, 'one_time'))];
  assert.equal(bundleSavingsOf({ bundle: { ...near, price_options: [option('p', 3000, 'one_time')], includes_offer_ids: ['offer:a', 'offer:b'] }, offers: odd })[0].saved_percent, 54);
});

test('an included offer with no option of the bundle option kind gives that option no saving, and the others keep theirs', () => {
  const noLife = [single('offer:a'), single('offer:b'), offer('offer:c', option('c:m', 24900, 'recurring', 'month'))];
  assert.deepEqual(bundleSavingsOf({ bundle, offers: noLife }).map(row => row.price_option_id), ['all:m']);
});

test('an interval that differs is not the same kind of option', () => {
  const yearly = [offer('offer:a', option('a:y', 99900, 'recurring', 'year'))];
  assert.deepEqual(bundleSavingsOf({ bundle: { ...bundle, includes_offer_ids: ['offer:a'], price_options: [option('p', 10000, 'recurring', 'month')] }, offers: yearly }), []);
});

test('a different currency gives no saving', () => {
  const eur = offers.map((row, index) => (index === 1 ? offer(row.id, option('b:m', 24900, 'recurring', 'month', 'eur'), option('b:life', 199900, 'one_time', undefined, 'eur')) : row));
  assert.deepEqual(bundleSavingsOf({ bundle, offers: eur }), []);
  const upper = offers.map(row => offer(row.id, ...row.price_options.map(item => ({ ...item, currency: 'USD' }))));
  assert.equal(bundleSavingsOf({ bundle, offers: upper }).length, 2);
});

test('a sum not above the bundle price gives no saving: equal and dearer', () => {
  const equal = { ...bundle, price_options: [option('all:m', 74700, 'recurring', 'month'), option('all:life', 599700, 'one_time')] };
  assert.deepEqual(bundleSavingsOf({ bundle: equal, offers }), []);
  const dearer = { ...bundle, price_options: [option('all:m', 80000, 'recurring', 'month')] };
  assert.deepEqual(bundleSavingsOf({ bundle: dearer, offers }), []);
});

test('an included offer not for sale, or not in the rows, is left out of the sum', () => {
  const retired = offers.map(row => (row.id === 'offer:c' ? { ...row, for_sale: false } : row));
  assert.equal(bundleSavingsOf({ bundle, offers: retired })[0].saved_cents, 49800 - 29900);
  assert.equal(bundleSavingsOf({ bundle, offers: retired })[0].saved_percent, 39);
  assert.deepEqual(bundleSavingsOf({ bundle, offers: [] }), []);
});

test('an included offer with two options of one kind is no sound comparison', () => {
  const twice = offers.map(row => (row.id === 'offer:a' ? offer(row.id, ...row.price_options, option('a:m2', 19900, 'recurring', 'month')) : row));
  assert.deepEqual(bundleSavingsOf({ bundle, offers: twice }).map(row => row.price_option_id), ['all:life']);
});

test('a bundle with no included offers or no options saves nothing', () => {
  assert.deepEqual(bundleSavingsOf({ bundle: { ...bundle, includes_offer_ids: [] }, offers }), []);
  assert.deepEqual(bundleSavingsOf({ bundle: { id: 'offer:all' }, offers }), []);
});
