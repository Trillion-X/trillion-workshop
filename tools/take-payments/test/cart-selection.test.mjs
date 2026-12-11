import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addCartSelection, applyCartRecommendation, cartAmountAllowed, cartAttemptFor, cartSelectionForOption,
  cartSelectionKey, cartSelectionsFrom } from '../read-data/cart-selection.mjs';

test('stored selections discard prices and metadata, and repeated additions keep one option per offer', () => {
  const restored = cartSelectionsFrom([{ offer_id: 'offer:a', price_option_id: 'price:month', amount_cents: 1,
    customer_email: 'ignored@example.test', metadata: { grant: 'invented' } }]);
  assert.deepEqual(restored, [{ offer_id: 'offer:a', price_option_id: 'price:month' }]);
  assert.deepEqual(addCartSelection(restored, { offer_id: 'offer:a', price_option_id: 'price:life' }),
    [{ offer_id: 'offer:a', price_option_id: 'price:life' }]);
  assert.deepEqual(cartSelectionsFrom([{ offer_id: 'offer:a', price_option_id: 'price:x', quantity: -2 }]), []);
});

test('paid-item matching survives quantity/contribution property order and retains a changed option', () => {
  const current = { offer_id: 'offer:a', price_option_id: 'price:month', customer_selected_amount_cents: 35000, quantity: 2 };
  const pending = cartSelectionsFrom([current])[0];
  assert.equal(cartSelectionKey(current), cartSelectionKey(pending));
  assert.notEqual(cartSelectionKey(current), cartSelectionKey({ ...current, price_option_id: 'price:life' }));
});

test('plan changes keep a valid declared contribution or take the new published default and quantity rules', () => {
  const current = { offer_id: 'offer:a', price_option_id: 'price:month', customer_selected_amount_cents: 35000, quantity: 3 };
  const option = { selection: { offer_id: 'offer:a', price_option_id: 'price:life', customer_selected_amount_cents: 199900 },
    quantityRange: null, amountChoice: { currency: 'usd', min_cents: 199900, max_cents: 1000000, suggested_cents: [199900, 249900], allow_custom: true, allow_free: false } };
  assert.deepEqual(cartSelectionForOption(current, option), option.selection);
  assert.deepEqual(cartSelectionForOption({ ...current, customer_selected_amount_cents: 249900 }, option),
    { ...option.selection, customer_selected_amount_cents: 249900 });
  assert.equal(cartAmountAllowed(option.amountChoice, 199899), false);
  assert.equal(cartAmountAllowed(option.amountChoice, 1000001), false);
  assert.equal(cartAmountAllowed({ ...option.amountChoice, allow_custom: false }, 200000), false);
});

test('an authored swap removes only its specified offers; an add cannot exceed eight offers', () => {
  const items = ['a', 'b', 'c'].map(id => ({ offer_id: `offer:${id}`, price_option_id: `price:${id}` }));
  const next = applyCartRecommendation(items, { action: 'swap', replacesOfferIds: ['offer:a', 'offer:b'],
    selection: { offer_id: 'offer:bundle', price_option_id: 'price:bundle' } });
  assert.deepEqual(next.map(item => item.offer_id), ['offer:c', 'offer:bundle']);
  assert.throws(() => addCartSelection(Array.from({ length: 8 }, (_, i) => ({ offer_id: `offer:${i}`, price_option_id: `price:${i}` })),
    { offer_id: 'offer:extra', price_option_id: 'price:extra' }), /eight/);
});

test('a transient retry keeps its attempt, while explicit quote refusal or changed selection needs a new one', () => {
  let number = 0;
  const clock = { makeId: () => `attempt-${++number}-123456789`, now: () => new Date('2026-12-05T12:00:00Z') };
  const original = cartAttemptFor(null, 'selection-a', clock);
  assert.equal(cartAttemptFor(original, 'selection-a', { ...clock, code: 'provider_temporarily_unavailable' }), original);
  const repriced = cartAttemptFor(original, 'selection-a', { ...clock, code: 'quote_changed' });
  assert.notEqual(repriced.checkoutAttemptId, original.checkoutAttemptId);
  const expired = cartAttemptFor(repriced, 'selection-a', { ...clock, code: 'checkout_attempt_expired' });
  assert.notEqual(expired.checkoutAttemptId, repriced.checkoutAttemptId);
  assert.notEqual(cartAttemptFor(expired, 'selection-b', clock).checkoutAttemptId, expired.checkoutAttemptId);
});
