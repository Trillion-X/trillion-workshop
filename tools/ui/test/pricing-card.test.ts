import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';

const card = new URL('../show/pricing/PricingCard.tsx', import.meta.url).pathname;
const contact = new URL('../show/pricing/ContactCard.tsx', import.meta.url).pathname;
const features = [
  { id: 'lessons', label: 'All lessons in one library', showcase: [{ id: 'a', src: '/a.jpg', label: 'Forehand' }, { id: 'b', src: '/b.jpg', label: 'Stance' }] },
  { id: 'courses', label: 'Complete courses', showcase: [{ id: 'c', src: '/c.jpg', label: 'Masterclass' }] },
  { id: 'community', label: 'A member community' },
];
const offer = { id: 'membership', name: 'Membership', price: '$99', cadence: '/month', note: 'Pay what you want.', features, cta: { label: 'Checkout - $99/month' } };

test('the card draws its name, price, note, every feature with its pictures, and the checkout button twice on a long card', async () => {
  const html = await renderAView(card, offer);
  for (const word of ['Membership', '$99', '/month', 'Pay what you want.', 'All lessons in one library', 'Complete courses', 'A member community', 'Forehand', 'Masterclass']) assert.ok(html.includes(word), word);
  assert.equal((html.match(/data-pricing-cta/g) ?? []).length, 2);
  assert.match(html, /data-offer-card="membership"/);
});

test('a short card draws the button once; a card with no price draws none; a link button has its address', async () => {
  assert.equal((await renderAView(card, { ...offer, features: features.slice(0, 1) })).match(/data-pricing-cta/g)?.length, 1);
  const call = await renderAView(card, { id: 'call', name: 'Book a call', cta: { label: 'Book', href: '/book' } });
  assert.doesNotMatch(call, /\$/);
  assert.match(call, /href="\/book"/);
});

test('a pending checkout disables the button and an error shows as an alert', async () => {
  const html = await renderAView(card, { ...offer, pending: true, error: 'Checkout is not open.' });
  assert.match(html, /disabled=""[^>]*data-pricing-cta|data-pricing-cta[^>]*disabled=""|disabled=""/);
  assert.match(html, /role="alert"[^>]*>Checkout is not open\./);
});

const fields = [{ name: 'email', label: 'Email', type: 'email', required: true, value: 'a@example.com' }, { name: 'name', label: 'Name (optional)' }];

test('the contact card draws its words, its fields with their values and one button', async () => {
  const html = await renderAView(contact, { title: 'Not seeing what fits?', lead: 'Book a call.', fields, button: 'Send', note: 'A short call.' });
  for (const word of ['Not seeing what fits?', 'Book a call.', 'Email', 'Name (optional)', 'Send', 'A short call.']) assert.ok(html.includes(word), word);
  assert.match(html, /value="a@example\.com"/);
  assert.match(html, /name="email"/);
  assert.match(html, /<button[^>]*type="submit"/);
});

test('sending disables the button and an error shows as an alert', async () => {
  const html = await renderAView(contact, { title: 'T', fields, button: 'Send', sending: true, error: 'Try again.' });
  assert.match(html, /<button[^>]*disabled=""[^>]*>Send</);
  assert.match(html, /role="alert"[^>]*>Try again\./);
});

test('a card given an action is one plain post form: hidden fields, a submit button, no callback needed', async () => {
  const html = await renderAView(card, { ...offer, action: '/target/start-checkout', hiddenFields: { plan: 'membership', cadence: 'month' } });
  assert.match(html, /<form[^>]*method="post"[^>]*>|<form[^>]*action="\/target\/start-checkout"[^>]*>/);
  assert.match(html, /action="\/target\/start-checkout"/);
  assert.match(html, /<input[^>]*type="hidden"[^>]*name="plan"[^>]*value="membership"|<input[^>]*name="plan"[^>]*type="hidden"/);
  assert.match(html, /name="cadence"/);
  assert.equal((html.match(/<button[^>]*type="submit"[^>]*data-pricing-cta|<button[^>]*data-pricing-cta[^>]*type="submit"/g) ?? []).length, 2);
  assert.equal((html.match(/<form/g) ?? []).length, 1);
});

test('a card with no action draws no form; a link button with an action stays a link', async () => {
  assert.doesNotMatch(await renderAView(card, offer), /<form/);
  const link = await renderAView(card, { id: 'call', name: 'Book a call', cta: { label: 'Book', href: '/book' }, action: '/target/x' });
  assert.match(link, /href="\/book"/);
  assert.doesNotMatch(link, /type="submit"/);
});

test('the contact card given an action posts its named fields as a plain form, with typed values as defaults', async () => {
  const html = await renderAView(contact, { title: 'T', fields, button: 'Send', action: '/target/contact', hiddenFields: { form: 'contact' } });
  assert.match(html, /<form[^>]*action="\/target\/contact"/);
  assert.match(html, /method="post"/);
  assert.match(html, /name="form"[^>]*value="contact"|value="contact"[^>]*name="form"/);
  assert.match(html, /name="email"/);
  assert.match(html, /value="a@example\.com"/);
  assert.match(html, /<button[^>]*type="submit"/);
});

test('a card whose buyer may pay more draws its line and a button that opens the amounts; closed, no amount is drawn', async () => {
  const more = { line: 'Starts at $99/month. You can pay more if you like.', toggle: 'Want to contribute more?', field: 'customerSelectedAmountCents', options: [{ cents: 9900, label: '$99' }, { cents: 19900, label: '$199' }] };
  const html = await renderAView(card, { ...offer, more, action: '/buy', hiddenFields: { customerSelectedAmountCents: '9900' } });
  assert.match(html, /Starts at \$99\/month\. You can pay more if you like\./);
  assert.match(html, /Want to contribute more\?/);
  assert.doesNotMatch(html, /\$199/);
  assert.match(html, /name="customerSelectedAmountCents"[^>]*value="9900"|value="9900"[^>]*name="customerSelectedAmountCents"/);
});

test('a typed amount is read as dollars, with or without cents, and only an amount is one', async () => {
  const { centsOf } = await import('../show/pricing/card-type.ts');
  assert.equal(centsOf('150'), 15000);
  assert.equal(centsOf('$1,980.50'), 198050);
  assert.equal(centsOf('99.5'), 9950);
  assert.equal(centsOf('abc'), null);
  assert.equal(centsOf('1.234'), null);
  assert.equal(centsOf(''), null);
});

test('a card with a custom amount keeps its box closed until the amounts are opened', async () => {
  const more = { toggle: 'More?', field: 'amountCents', options: [{ cents: 9900, label: '$99' }], custom: { label: 'Your own amount', min_cents: 9900, too_low: 'At least {min}.' } };
  const closed = await renderAView(card, { ...offer, more });
  assert.doesNotMatch(closed, /Your own amount/);
});

test('a card that names its attempt fields carries them, empty, in its form, and stamps them as it is submitted', async () => {
  const html = await renderAView(card, { ...offer, action: '/buy', hiddenFields: { offerId: 'o1' }, attempt: { id_field: 'checkoutAttemptId', started_field: 'checkoutStartedAt' } });
  assert.match(html, /name="checkoutAttemptId"[^>]*value=""|value=""[^>]*name="checkoutAttemptId"/);
  assert.match(html, /name="checkoutStartedAt"[^>]*value=""|value=""[^>]*name="checkoutStartedAt"/);
  assert.match(html, /name="offerId"[^>]*value="o1"|value="o1"[^>]*name="offerId"/);
  const without = await renderAView(card, { ...offer, action: '/buy', hiddenFields: { offerId: 'o1' } });
  assert.doesNotMatch(without, /checkoutAttemptId/);
});

test('the checkout and the contact button wear the face the row names', async () => {
  assert.match(await renderAView(card, offer), /data-pricing-cta[^>]*data-button-face="primary"|data-button-face="primary"[^>]*data-pricing-cta/);
  const sent = await renderAView(contact, { title: 'Book a call', fields: [], button: 'Send', buttonVariant: 'secondary' });
  assert.match(sent, /data-button-face="secondary"/);
});

const plans = {
  label: 'How you pay',
  options: [
    { id: 'monthly', label: 'Monthly', price: '$199', cadence: '/month', note: 'Cancel anytime.', cta: { label: 'Checkout - $199/month' }, hiddenFields: { offerId: 'bundle', priceOptionId: 'bundle:monthly' } },
    { id: 'lifetime', label: 'Lifetime', price: '$1,499', cadence: 'once', note: 'Pay once, keep it for life.', cta: { label: 'Checkout - $1,499 once' }, hiddenFields: { offerId: 'bundle', priceOptionId: 'bundle:lifetime' } },
  ],
};

test('a card with plans draws one choice per plan and the first plan as the card, never the card\'s own price', async () => {
  const html = await renderAView(card, { ...offer, plans, action: '/buy', hiddenFields: { offerId: 'other', customerSelectedAmountCents: '9900' } });
  assert.match(html, /role="radiogroup"[^>]*aria-label="How you pay"|aria-label="How you pay"[^>]*role="radiogroup"/);
  assert.equal((html.match(/role="radio"/g) ?? []).length, 2);
  for (const word of ['$199', '/month', 'Cancel anytime.', 'Checkout - $199/month']) assert.ok(html.includes(word), word);
  for (const word of ['$99<', 'Pay what you want.', 'Checkout - $1,499 once', 'customerSelectedAmountCents', 'value="other"']) assert.ok(!html.includes(word), word);
  assert.match(html, /name="priceOptionId"[^>]*value="bundle:monthly"|value="bundle:monthly"[^>]*name="priceOptionId"/);
});

test('a plan with no button words of its own uses the card\'s', async () => {
  const html = await renderAView(card, { ...offer, plans: { label: 'Pay', options: [{ id: 'once', label: 'Once', price: '$5' }] } });
  assert.ok(html.includes('Checkout - $99/month'));
  assert.ok(html.includes('$5'));
});

// Every action button in the card spans its full width at one height: the toggle that opens the amounts is as wide and as tall as Checkout.
test('the toggle that opens the amounts is as wide and as tall as Checkout', async () => {
  const more = { toggle: 'Want to contribute more?', field: 'amountCents', options: [{ cents: 9900, label: '$99' }] };
  const html = await renderAView(card, { ...offer, more });
  const classOf = (pattern: RegExp) => (html.match(pattern)?.[0].match(/class="([^"]*)"/)?.[1] ?? '').split(/\s+/);
  const toggle = classOf(/<button[^>]*aria-expanded="false"[^>]*>/);
  const checkout = classOf(/<button[^>]*data-pricing-cta[^>]*>/);
  for (const part of ['w-full', 'h-[var(--button-height-lg,2.75rem)]']) {
    assert.ok(checkout.includes(part), `Checkout has ${part}`);
    assert.ok(toggle.includes(part), `the toggle has ${part}`);
  }
  assert.ok(!toggle.includes('justify-self-center'));
});
