// The verdict rules of click-every-checkout.mjs, without a browser: a press passes only when it ends on a payment host
// with an amount shown; a form_error answer, another page, a press that went nowhere or did not finish is refused by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkoutSettings, totalsOf, verdictOf } from '../do-work/click-every-checkout.mjs';

const settings = checkoutSettings();

test('a press that ends on the payment page with an amount passes', () => {
  assert.deepEqual(verdictOf({ landed: 'https://checkout.stripe.com/c/pay/cs_live_x', amounts: ['$249.00'] }, settings), { refused: false, why: null });
});

test('a form_error answer is refused with its status', () => {
  const verdict = verdictOf({ landed: 'https://shop.example/courses/a?form_error=400', amounts: [] }, settings);
  assert.equal(verdict.refused, true);
  assert.match(verdict.why, /form_error 400/);
});

test('a press that ends on any other page, shows no amount, went nowhere or did not finish is refused', () => {
  assert.match(verdictOf({ landed: 'https://shop.example/cart?x=1', amounts: [] }, settings).why, /shop\.example\/cart, not the payment page/);
  assert.match(verdictOf({ landed: 'https://checkout.stripe.com/c/pay/cs_live_x', amounts: [] }, settings).why, /no amount/);
  assert.match(verdictOf({}, settings).why, /went nowhere/);
  assert.match(verdictOf({ error: 'Timeout 60000ms exceeded.', landed: 'https://shop.example/' }, settings).why, /did not finish: Timeout/);
});

test('the totals count every press and every refusal', () => {
  assert.deepEqual(totalsOf([{ refused: false }, { refused: true }, { refused: false }]), { clicked: 3, reached_payment: 2, failed: 1 });
});
