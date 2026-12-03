import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';

const file = new URL('../show/pricing/OrderReview.tsx', import.meta.url).pathname;
const selection = {
  heading: 'Your cart', itemsHeading: 'Selected membership', choicesHeading: 'Other choices', dueHeading: 'Due today',
  due: '$249', repeat: 'Then $249 per month', empty: 'Your cart is empty.',
  lines: [{ id: 'forehand', name: 'Forehand', detail: 'Monthly', price: '$249', change: { label: 'Remove Forehand', href: '/cart' } }],
  choices: [{ id: 'three', name: 'Three programs', price: '$299', action: { label: 'Switch to three programs', href: '/cart?offer=three' } }],
  back: { label: 'Back to plans', href: '/programs' },
  confirm: { action: '/start', label: 'Continue to Stripe', fields: { offerId: 'forehand', checkoutAttemptId: 'stable-checkout-attempt' } },
};

test('shows the selected order with separate links to edit and a form to confirm', async () => {
  const html = await renderAView(file, selection);
  for (const word of ['Your cart', 'Then $249 per month', 'Remove Forehand', 'Switch to three programs', 'Continue to Stripe']) assert.ok(html.includes(word), word);
  assert.match(html, /href="\/cart\?offer=three"/);
  assert.match(html, /name="checkoutAttemptId" value="stable-checkout-attempt"/);
  assert.equal((html.match(/method="post"/g) ?? []).length, 1);
  assert.match(html, /action="\/start"/);
});

test('an empty selection is recoverable without creating a payment action', async () => {
  const html = await renderAView(file, { ...selection, lines: [], choices: [], error: 'Choose an available plan.' });
  assert.match(html, /role="alert"[^>]*>Choose an available plan\./);
  assert.match(html, /Your cart is empty\./);
  assert.match(html, /Back to plans/);
  assert.doesNotMatch(html, /method="post"|Continue to Stripe|Other choices/);
});
