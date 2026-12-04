// tools/ui/test/pricing-cart.test.ts
// The cart drawn from the page's words: lines with their removal, swap and add choices each a get form carrying the cart it
// makes, the totals, one post carrying items.<n>.* with the page's agreement and attempt fields, and the empty and refused carts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';
import { cartItemFields, cartItemsFromFields } from '../show/pricing/cart-fields.ts';

const file = new URL('../show/pricing/Cart.tsx', import.meta.url).pathname;
const forehand = { offerId: 'offer:forehand', priceOptionId: 'price:fh:monthly' };
const lesson = { offerId: 'offer:lesson', priceOptionId: 'price:lesson:once' };
const cart = {
  heading: 'Your cart', lead: 'Change anything before you pay.', linesHeading: 'In your cart',
  dueHeading: 'Due today', due: '$399', repeat: 'Then $249 every month', empty: 'Your cart is empty.', change: '/cart',
  lines: [
    { id: 'forehand', name: 'Forehand', option: 'Monthly', price: '$249', cadence: '/month', remove: { label: 'Remove Forehand', items: [lesson] } },
    { id: 'lesson', name: 'Private lesson', option: 'One lesson', price: '$150', remove: { label: 'Remove lesson', items: [forehand] } },
  ],
  choices: [
    { id: 'bundle', sentence: 'Want every stroke? Switch to all three programs for $299 a month.', take: { label: 'Switch to all three', items: [{ offerId: 'offer:bundle', priceOptionId: 'price:bundle:monthly' }, lesson] } },
    { id: 'coach', sentence: 'Keep your coach after the free year for $49 a month.', take: { label: 'Add the AI coach', items: [forehand, lesson, { offerId: 'offer:coach', priceOptionId: 'price:coach:monthly' }] } },
  ],
  confirm: { action: '/start-checkout', label: 'Continue to payment', items: [forehand, lesson], hiddenFields: { 'consent.billing': 'yes', 'consent.legal': 'yes' } },
  attempt: { id_field: 'checkoutAttemptId', started_field: 'checkoutStartedAt', origin_field: 'origin' },
  back: { label: 'Back to plans', href: '/programs' },
};

test('lines, choices and totals in the page words, in order', async () => {
  const html = await renderAView(file, cart);
  for (const word of ['Your cart', 'Change anything before you pay.', 'In your cart', 'Forehand', 'Monthly', '$249', '/month', 'Private lesson', 'Want every stroke? Switch to all three programs for $299 a month.', 'Switch to all three', 'Keep your coach after the free year for $49 a month.', 'Add the AI coach', 'Due today', '$399', 'Then $249 every month', 'Continue to payment', 'Back to plans']) assert.ok(html.includes(word), word);
  assert.match(html, /<h1[^>]*>Your cart/);
  assert.ok(html.indexOf('data-cart-line="forehand"') < html.indexOf('data-cart-line="lesson"'));
  assert.ok(html.indexOf('data-cart-choice="bundle"') < html.indexOf('data-cart-choice="coach"'));
  assert.doesNotMatch(html, /data-cart-choice-label/);
});

test('the choices carry no heading of their own; a heading the page supplies is drawn over them', async () => {
  const bare = await renderAView(file, cart);
  const choices = bare.slice(bare.indexOf('data-cart-choices'));
  assert.doesNotMatch(choices.slice(0, choices.indexOf('data-cart-choice=')), /<h2/);
  assert.doesNotMatch(bare, /<section[^>]*aria-labelledby[^>]*data-cart-choices/);
  const named = await renderAView(file, { ...cart, choicesHeading: 'Add to your plan' });
  assert.match(named, /aria-labelledby="([^"]+)"[^>]*data-cart-choices[^>]*>(?:(?!<\/section>)[\s\S])*<h2[^>]*id="\1"[^>]*>Add to your plan</);
});

test('one post carries the items, the agreement and empty attempt fields; each change is a get form with the cart it makes', async () => {
  const html = await renderAView(file, cart);
  assert.equal((html.match(/method="post"/g) ?? []).length, 1);
  assert.match(html, /action="\/start-checkout"/);
  const post = html.slice(html.indexOf('method="post"'), html.indexOf('data-cart-confirm'));
  for (const [name, value] of Object.entries({ 'items.0.offerId': 'offer:forehand', 'items.0.priceOptionId': 'price:fh:monthly', 'items.1.offerId': 'offer:lesson', 'consent.billing': 'yes', checkoutAttemptId: '', checkoutStartedAt: '', origin: '' })) {
    assert.match(post, new RegExp(`name="${name.replace(/\./g, '\\.')}" value="${value}"`), name);
  }
  assert.equal((html.match(/method="get"/g) ?? []).length, 4);
  assert.match(html, /action="\/cart"[^>]*>(?:(?!<\/form>)[\s\S])*name="items\.0\.offerId" value="offer:bundle"/);
  assert.match(html, /name="items\.2\.priceOptionId" value="price:coach:monthly"/);
});

test('an empty cart has no post, and a refused cart shows its reason, its lines and choices, and no post', async () => {
  const none = await renderAView(file, { ...cart, lines: [], choices: [] });
  assert.match(none, /Your cart is empty\./);
  assert.doesNotMatch(none, /method="post"|Continue to payment|data-cart-choices/);
  const refused = await renderAView(file, { ...cart, confirm: undefined, error: 'These cannot be paid together.' });
  assert.match(refused, /role="alert"[^>]*>These cannot be paid together\./);
  assert.doesNotMatch(refused, /method="post"/);
  assert.doesNotMatch(refused, /data-cart-due|Due today/);
  assert.match(refused, /Switch to all three/);
  assert.match(refused, /Remove Forehand/);
});

test('the item fields are written and read back the same way', () => {
  const items = [forehand, { offerId: 'offer:tip', priceOptionId: 'price:tip', customerSelectedAmountCents: 1777 }];
  const fields = cartItemFields(items);
  assert.deepEqual(fields, { 'items.0.offerId': 'offer:forehand', 'items.0.priceOptionId': 'price:fh:monthly', 'items.1.offerId': 'offer:tip', 'items.1.priceOptionId': 'price:tip', 'items.1.customerSelectedAmountCents': '1777' });
  assert.deepEqual(cartItemsFromFields(new URLSearchParams(fields)), [forehand, { offerId: 'offer:tip', priceOptionId: 'price:tip', customerSelectedAmountCents: '1777' }]);
  assert.deepEqual(cartItemsFromFields({ ...fields, 'items.3.offerId': 'offer:gap' }).length, 2);
  assert.deepEqual(cartItemsFromFields({}), []);
});
