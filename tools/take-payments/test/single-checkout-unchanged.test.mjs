// tools/take-payments/test/single-checkout-unchanged.test.mjs
//
// The single checkout sends exactly the Stripe requests it sent before the cart was added (Workshop 46f1b071f, before
// startAStripeCheckout shared its coupon step with the cart): every request's address, method, headers, idempotency key
// and body, coupon included. fixtures/single-checkout-requests-before-the-cart.json is what that commit's
// startAStripeCheckout sent for these same cases, recorded with the same stand-in sender; nothing reaches Stripe.
import test from 'node:test';
import assert from 'node:assert/strict';
import before from './fixtures/single-checkout-requests-before-the-cart.json' with { type: 'json' };
import { startAStripeCheckout } from '../do-work/take-payments.mjs';

const attempt = { checkoutAttemptId: 'attempt-000000000001', checkoutStartedAt: '2026-01-02T03:04:05Z' };
const urls = { success_url: 'https://bakery.example/ok', cancel_url: 'https://bakery.example/no' };
const consent = { billing: true, legal: true };
const customer = { email: 'ana@example.com', firstName: 'Ana', lastName: 'Baker' };
const box = { id: 'offer:box', label: 'Bread box', access_refs: ['access:box'], price_options: [
  { id: 'price:box:monthly', label: 'Monthly', amount_cents: 9900, currency: 'usd', payment_timing: 'subscription', interval: 'month', provider_price_ref: 'price_box_monthly' },
  { id: 'price:box:life', label: 'Lifetime', amount_cents: 99900, currency: 'usd', payment_timing: 'one_time' },
  { id: 'price:box:trial', label: 'Trial', amount_cents: 9900, currency: 'usd', payment_timing: 'subscription', interval: 'year', trial_days: 7 },
  { id: 'price:box:three', label: 'Three', amount_cents: 3300, currency: 'usd', payment_timing: 'installment', interval: 'month', installment_count: 3 },
  { id: 'price:box:tip', label: 'Tip', amount_cents: 1000, currency: 'usd', payment_timing: 'one_time', voluntary_amount_policy: { allow_custom: true, currency: 'usd', min_cents: 500, suggested_cents: [1000] } },
] };
const adjustments = [
  { kind: 'checkout-code-adjustment', id: 'adj:friend', label: 'Friend', code: 'FRIEND25', duration: 'once', adjustment: { kind: 'amount_cents', amount_cents: 2500, currency: 'usd' }, applies_to: { offer_ids: ['offer:box'] } },
  { kind: 'checkout-code-adjustment', id: 'adj:half', label: 'Half', code: 'HALF', adjustment: { kind: 'percent', percent: 50 }, applies_to: { offer_ids: ['offer:box'] } },
];
const cases = {
  'monthly provider price': { priceOptionId: 'price:box:monthly' },
  'monthly with a once code (coupon)': { priceOptionId: 'price:box:monthly', checkoutCode: 'FRIEND25' },
  'monthly with a percent code': { priceOptionId: 'price:box:monthly', checkoutCode: 'HALF' },
  lifetime: { priceOptionId: 'price:box:life', metadata: { journey_visitor: 'v1' } },
  trial: { priceOptionId: 'price:box:trial' },
  installments: { priceOptionId: 'price:box:three' },
  'chosen amount': { priceOptionId: 'price:box:tip', customerSelectedAmountCents: 1777 },
};

test('every single checkout sends the same Stripe requests as before the cart, coupon included', async () => {
  assert.deepEqual(Object.keys(cases), Object.keys(before));
  for (const [name, extra] of Object.entries(cases)) {
    const sent = [];
    const send = async request => {
      sent.push(request);
      return new URL(request.url).pathname === '/v1/coupons' ? { id: 'coupon_1' } : { id: 'cs_1', url: 'https://pay.example/cs_1' };
    };
    await startAStripeCheckout({ ...attempt, ...urls, consent, customer, offers: [box], adjustments, offerId: 'offer:box', ...extra }, { send });
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), before[name], name);
  }
  assert.deepEqual(before['monthly with a once code (coupon)'].map(request => new URL(request.url).pathname), ['/v1/coupons', '/v1/checkout/sessions']);
});
