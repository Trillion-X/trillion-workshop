// tools/take-payments/do-work/rehearse-a-payment.mjs
//
// Drive one payment through its life in Stripe TEST MODE, one step per run, so a seller can watch what their own webhook
// keeps at each step before a real buyer meets it. Every customer is made on a test clock, so a renewal is reached by moving
// the clock instead of waiting, and removing the clock removes its customers and subscriptions with it. Steps:
//   pay      a test customer on a new clock pays: once (a PaymentIntent) or on a repeat (a subscription), with a card made from
//            Stripe's test token that pays, or, for a repeat, the one that is declined (its first invoice fails); the card
//            carries the customer's email as its billing email, so the charge and any refund of it name the buyer as a real
//            card would
//   advance  the clock moves on by whole days (a repeat renews, or fails, at Stripe as it would on that day)
//   refund   a payment is refunded in full
//   cancel   a subscription is ended now
//   remove   the clock is deleted, and its customers and subscriptions with it
//   archive  a product a repeat made is archived (active false), so the rehearsal leaves nothing offered behind
// Test mode is checked by the caller before anything is built (take-payments.mjs, assertTestKey), so a live key never
// reaches here. The metadata is the caller's own: it is put on the payment or the subscription as given, so the seller's own
// webhook reads the object it would read from a real sale. No product, offer or person lives here.
import { call } from '../../shared-code/src/build-provider-request.mjs';

const text = value => (typeof value === 'string' ? value.trim() : '');
const DAY_SECONDS = 24 * 60 * 60;
// Stripe's test card tokens (docs.stripe.com/testing): one that pays, and one that attaches but whose charges are declined.
const CARDS = { pays: 'tok_visa', declines: 'tok_chargeCustomerFail' };
const INTERVALS = ['day', 'week', 'month', 'year'];

function required(value, name) {
  const given = text(value);
  if (!given) throw new Error(`${name} is required for this step.`);
  return given;
}

function metadataOf(input) {
  const metadata = input.metadata ?? {};
  if (typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('metadata must be an object of text values.');
  for (const [key, value] of Object.entries(metadata)) {
    if (typeof value !== 'string') throw new Error(`metadata.${key} must be text: Stripe keeps metadata as text.`);
  }
  return metadata;
}

// A clock stops while Stripe moves it; the step answers once it stands still again, or says it has not yet.
async function settled(send, clockId, { waitMs, wait }) {
  const until = Date.now() + waitMs;
  for (;;) {
    const clock = await call(send, 'operation:read-test-clock', null, { ref: clockId });
    if (clock.status === 'ready' || clock.status === 'internal_failure' || Date.now() >= until) return clock;
    await wait(1000);
  }
}

async function pay(input, send) {
  const card = text(input.card) || 'pays';
  if (!CARDS[card]) throw new Error(`card must be one of ${Object.keys(CARDS).join(', ')}.`);
  const interval = text(input.interval);
  if (interval && !INTERVALS.includes(interval)) throw new Error(`interval must be one of ${INTERVALS.join(', ')}, or left out for a payment made once.`);
  if (card === 'declines' && !interval) throw new Error('A declined card is rehearsed on a repeat: its first invoice fails and Stripe says so.');
  if (!Number.isSafeInteger(input.amount_cents) || input.amount_cents <= 0) throw new Error('amount_cents must be a whole number of cents above 0.');
  const productName = required(input.product_name, 'product_name');
  const currency = text(input.currency) || 'usd';
  const metadata = metadataOf(input);
  const email = text(input.customer_email) || undefined;

  const clock = await call(send, 'operation:create-test-clock', { frozen_time: Math.floor(Date.now() / 1000), name: 'payment rehearsal' });
  const customer = await call(send, 'operation:create-customer', {
    test_clock: clock.id, description: 'payment rehearsal, test mode', ...(email ? { email } : {}),
  });
  const cardMade = await call(send, 'operation:create-payment-method', {
    type: 'card', card: { token: CARDS[card] }, ...(email ? { billing_details: { email } } : {}),
  });
  const paidWith = (await call(send, 'operation:attach-payment-method', { customer: customer.id }, { ref: cardMade.id })).id;
  const made = { clock_id: clock.id, customer_id: customer.id };
  if (!interval) {
    const payment = await call(send, 'operation:create-payment-intent', {
      amount: input.amount_cents, currency, customer: customer.id, payment_method: paidWith, confirm: true, off_session: true,
      metadata, ...(email ? { receipt_email: email } : {}),
    });
    return { ...made, payment_intent_id: payment.id, status: payment.status };
  }
  const product = await call(send, 'operation:create-product', { name: productName });
  const price = await call(send, 'operation:create-price', { currency, unit_amount: input.amount_cents, product: product.id, recurring: { interval } });
  const subscription = await call(send, 'operation:create-subscription', {
    customer: customer.id, items: [{ price: price.id }], default_payment_method: paidWith, metadata, payment_behavior: 'allow_incomplete',
  });
  return { ...made, product_id: product.id, price_id: price.id, subscription_id: subscription.id, status: subscription.status };
}

/**
 * @param {{ step: 'pay'|'advance'|'refund'|'cancel'|'remove'|'archive', [key: string]: unknown }} input
 * @param {(request: object) => Promise<object>} send delivers one built request (made with a test key)
 * @param {{ waitMs?: number, wait?: (ms: number) => Promise<void> }} [clock] how long an advance waits for Stripe
 */
export async function rehearseAPayment(input, send, { waitMs = 60_000, wait = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
  const step = text(input?.step);
  if (step === 'pay') return pay(input, send);
  if (step === 'advance') {
    const clockId = required(input.clock_id, 'clock_id');
    if (!Number.isSafeInteger(input.days) || input.days <= 0) throw new Error('days must be a whole number above 0.');
    const now = await call(send, 'operation:read-test-clock', null, { ref: clockId });
    await call(send, 'operation:advance-test-clock', { frozen_time: now.frozen_time + input.days * DAY_SECONDS }, { ref: clockId });
    const clock = await settled(send, clockId, { waitMs, wait });
    return { clock_id: clockId, frozen_time: clock.frozen_time, status: clock.status };
  }
  if (step === 'refund') {
    const refund = await call(send, 'operation:create-refund', { payment_intent: required(input.payment_intent_id, 'payment_intent_id') });
    return { refund_id: refund.id, status: refund.status, amount_cents: refund.amount };
  }
  if (step === 'cancel') {
    const subscription = await call(send, 'operation:cancel-subscription', null, { ref: required(input.subscription_id, 'subscription_id') });
    return { subscription_id: subscription.id, status: subscription.status };
  }
  if (step === 'remove') {
    const removed = await call(send, 'operation:delete-test-clock', null, { ref: required(input.clock_id, 'clock_id') });
    return { clock_id: removed.id, deleted: removed.deleted === true };
  }
  if (step === 'archive') {
    const product = await call(send, 'operation:update-product', { active: false }, { ref: required(input.product_id, 'product_id') });
    return { product_id: product.id, active: product.active === true };
  }
  throw new Error('step must be one of pay, advance, refund, cancel, remove, archive.');
}
