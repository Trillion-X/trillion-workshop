// tools/take-payments/test/cart-checkout.test.mjs
//
// A cart paid in one Stripe Checkout Session, on made-up tennis offers, with a stand-in sender (nothing reaches Stripe):
// a cart of one item is exactly the single checkout; a one-time cart is a payment; a cart that repeats is a subscription
// on one interval with its one-time items on the first invoice; everything that cannot share a checkout is refused before a
// request is built; the paid events name every item, and paid access grants each one, a repeating one until its
// subscription ends and a one-time one until the payment is reversed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { listCompletedCheckoutsAsPaymentEvents, priceACart, startAStripeCartCheckout, startAStripeCheckout } from '../do-work/take-payments.mjs';
import { mapStripeWebhookEvent, paymentEventNamedBy } from '../do-work/map-webhook-event.mjs';
import { KEEP_PAYMENT_EVENTS_SQL } from '../do-work/payment-catch-up.ts';
import { keepPaymentEventSql, paymentEventsShape, paymentKindsOf } from '../do-work/payment-keys.ts';
import eventMap from '../read-data/webhook-event-map.json' with { type: 'json' };
import { heldAccessOfRequest } from '../../paid-access/read-data/who-holds-access.mjs';

const email = 'buyer@example.test';
const providerSession = 'cs_test_nochargefixture00001';
const payer = 'pi_nochargefixture001';
const subscriptionId = 'sub_nochargefixture001';
const start = '2026-11-15T10:00:00.000Z';
const paidAt = Date.parse(start) / 1000;

const lifetime = id => ({ id: `price:${id}:lifetime`, label: 'Lifetime', amount_cents: 199900, currency: 'usd', payment_timing: 'one_time', access_lasts_days: { 'access:coach': 365 } });
const monthly = id => ({ id: `price:${id}:monthly`, label: 'Monthly', amount_cents: 24900, currency: 'usd', payment_timing: 'subscription', interval: 'month', provider_price_ref: `price_test_${id}_monthly` });
const offers = ['backhand', 'serve'].map(id => ({
  id: `offer:${id}`, label: id, for_sale: true, access_refs: [`access:${id}`, 'access:coach'], pursuit_ids: [`pursuit:${id}`],
  price_options: [lifetime(id), monthly(id)],
}));
const coach = {
  id: 'offer:ai-coach', label: 'AI coach', for_sale: true, access_refs: ['access:ai-coach'],
  price_options: [
    { id: 'price:ai-coach:monthly', label: 'Monthly', amount_cents: 4900, currency: 'usd', payment_timing: 'subscription', interval: 'month' },
    { id: 'price:ai-coach:yearly', label: 'Yearly', amount_cents: 49000, currency: 'usd', payment_timing: 'subscription', interval: 'year' },
    { id: 'price:ai-coach:trial', label: 'Trial', amount_cents: 4900, currency: 'usd', payment_timing: 'subscription', interval: 'month', trial_days: 7 },
    { id: 'price:ai-coach:in-three', label: 'In three', amount_cents: 4900, currency: 'usd', payment_timing: 'installment', interval: 'month', installment_count: 3 },
  ],
};
const lesson = {
  id: 'offer:private-lesson', label: 'Private lesson', for_sale: true, access_refs: ['access:private-lesson'],
  price_options: [{ id: 'price:lesson:once', label: 'One lesson', amount_cents: 15000, currency: 'usd', payment_timing: 'one_time' }],
};
const tip = {
  id: 'offer:tip', label: 'Tip', for_sale: true, access_refs: [],
  price_options: [{ id: 'price:tip:once', label: 'Tip', amount_cents: 1000, currency: 'usd', payment_timing: 'one_time',
    voluntary_amount_policy: { allow_custom: true, currency: 'usd', min_cents: 500, max_cents: 5000, suggested_cents: [1000] } }],
};
const catalog = [...offers, coach, lesson, tip];
const items = offers.map(row => ({ offerId: row.id, priceOptionId: row.price_options[0].id }));
const lines = items.map(item => ({ offer_id: item.offerId, price_option_id: item.priceOptionId }));
const shared = {
  offers: catalog, checkoutAttemptId: 'attempt-order-fixture', checkoutStartedAt: start, consent: { billing: true, legal: true },
  success_url: 'https://example.test/welcome', cancel_url: 'https://example.test/cart',
};
const order = { ...shared, items };

const stand = () => {
  const requests = [];
  const send = async request => {
    requests.push(request);
    return { id: providerSession, url: 'https://checkout.stripe.test/fixture' };
  };
  return { requests, send };
};
const formOf = request => new URLSearchParams(request.body);
const metadataOf = (form, prefix = 'metadata') => Object.fromEntries([...form].filter(([key]) => key.startsWith(`${prefix}[`))
  .map(([key, value]) => [key.slice(prefix.length + 1, -1), value]));

async function makeSession(input = order) {
  const { requests, send } = stand();
  const made = await startAStripeCartCheckout(input, { send });
  assert.equal(made.providerSessionId, providerSession);
  assert.equal(requests.length, 1);
  const [request] = requests;
  const form = formOf(request);
  return { made, request, form, session: {
    id: providerSession, created: paidAt, mode: 'payment', payment_intent: payer, status: 'complete',
    customer_details: { email }, payment_status: 'paid', amount_total: 399800, currency: 'usd', metadata: metadataOf(form),
  } };
}

const eventOf = (object, type = 'checkout.session.completed', created = paidAt) => ({ id: `evt_${type}_${created}`, type, created, data: { object } });
const mapped = (event, paymentIntent = null) => {
  const result = mapStripeWebhookEvent(event, eventMap, paymentIntent);
  return result ? paymentEventNamedBy(result) : null;
};
const access = (events, days = 0, rows = catalog) => heldAccessOfRequest({
  subject: email, email_verified: true, offers: rows, payment_events: events,
}, { nowMs: (paidAt + days * 86400) * 1000 });
const refund = (amount, seconds = 3600, type = 'charge.refunded') => mapped(eventOf({
  id: 'ch_nochargefixture001', amount_refunded: amount, amount, payment_intent: payer, currency: 'usd',
}, type, paidAt + seconds));

test('a non-cart cancellation without buyer email retains its subscription owner lookup key', () => {
  const event = eventOf({ id: subscriptionId, currency: 'usd', metadata: {} }, 'customer.subscription.deleted');
  const ended = mapped(event);
  assert.equal(ended.event_kind, 'subscription.ended');
  assert.equal(ended.attributes.subscription_id, subscriptionId);
  assert.equal(ended.attributes.provider_object_ref, subscriptionId);
  assert.equal(ended.attributes.customer_email, undefined);
  assert.deepEqual(mapped(event), ended);
});

test('a cart of one item sends exactly the body and key the single checkout sends', async () => {
  const cases = [
    { offerId: 'offer:backhand', priceOptionId: 'price:backhand:monthly' },
    { offerId: 'offer:serve', priceOptionId: 'price:serve:lifetime' },
    { offerId: 'offer:tip', priceOptionId: 'price:tip:once', customerSelectedAmountCents: 1777 },
    { offerId: 'offer:ai-coach', priceOptionId: 'price:ai-coach:trial' },
  ];
  for (const item of cases) {
    const single = stand();
    const cart = stand();
    await startAStripeCheckout({ ...shared, ...item, metadata: { journey_visitor: 'v1' } }, { send: single.send });
    await startAStripeCartCheckout({ ...shared, items: [item], metadata: { journey_visitor: 'v1' } }, { send: cart.send });
    assert.deepEqual(cart.requests, single.requests, item.priceOptionId);
  }
  const posted = stand();
  await startAStripeCartCheckout({ ...shared, items: [{ offerId: 'offer:tip', priceOptionId: 'price:tip:once', customerSelectedAmountCents: '1777' }] }, { send: posted.send });
  assert.equal(formOf(posted.requests[0]).get('line_items[0][price_data][unit_amount]'), '1777');
});

test('a one-time cart is one payment with each item on its own exact line; a retry keeps the same key', async () => {
  const quote = priceACart(order);
  assert.equal(quote.amountDueTodayCents, '399800');
  assert.equal(quote.recurringAmountCents, '0');
  assert.equal(quote.paymentMode, 'payment');
  assert.equal(quote.interval, null);
  assert.deepEqual(quote.lines.map(({ offerId, amountDueTodayCents, cadence }) => [offerId, amountDueTodayCents, cadence]), [['offer:backhand', '199900', 'one_time'], ['offer:serve', '199900', 'one_time']]);
  const { request, form, session, made } = await makeSession();
  assert.equal(made.amountDueTodayCents, '399800');
  assert.equal(form.get('mode'), 'payment');
  for (const [index, name] of ['backhand', 'serve'].entries()) {
    assert.equal(form.get(`line_items[${index}][price_data][unit_amount]`), '199900');
    assert.equal(form.get(`line_items[${index}][price_data][product_data][name]`), name);
    assert.equal(form.get(`line_items[${index}][price_data][recurring][interval]`), null);
  }
  assert.equal(form.get('line_items[2][quantity]'), null);
  assert.equal(session.metadata.validated_amount_cents, '399800');
  assert.equal(session.metadata.offer_id, 'offer:backhand');
  assert.equal(session.metadata.order_lines, JSON.stringify(items.map(item => [item.offerId, item.priceOptionId])));
  const replay = await makeSession();
  assert.equal(request.headers['Idempotency-Key'], replay.request.headers['Idempotency-Key']);
  assert.notEqual(request.headers['Idempotency-Key'], (await makeSession({ ...order, items: [...items].reverse() })).request.headers['Idempotency-Key']);
});

test('a cart that repeats is one subscription on its interval with the one-time items on the first invoice', async () => {
  const cart = { ...shared, items: [
    { offerId: 'offer:backhand', priceOptionId: 'price:backhand:monthly' },
    { offerId: 'offer:ai-coach', priceOptionId: 'price:ai-coach:monthly' },
    { offerId: 'offer:private-lesson', priceOptionId: 'price:lesson:once' },
  ] };
  const quote = priceACart(cart);
  assert.deepEqual([quote.paymentMode, quote.interval, quote.amountDueTodayCents, quote.recurringAmountCents], ['subscription', 'month', '44800', '29800']);
  const { requests, send } = stand();
  await startAStripeCartCheckout(cart, { send });
  const form = formOf(requests[0]);
  assert.equal(form.get('mode'), 'subscription');
  assert.equal(form.get('line_items[0][price]'), 'price_test_backhand_monthly');
  assert.equal(form.get('line_items[1][price_data][unit_amount]'), '4900');
  assert.equal(form.get('line_items[1][price_data][recurring][interval]'), 'month');
  assert.equal(form.get('line_items[2][price_data][unit_amount]'), '15000');
  assert.equal(form.get('line_items[2][price_data][recurring][interval]'), null);
  assert.equal(form.get('payment_intent_data[metadata][sold_through]'), null);
  const metadata = metadataOf(form);
  assert.equal(metadata.validated_amount_cents, '44800');
  assert.equal(metadata.cadence, 'month');
  assert.deepEqual(JSON.parse(metadata.order_lines), cart.items.map(item => [item.offerId, item.priceOptionId]));
  assert.equal(metadataOf(form, 'subscription_data[metadata]').order_lines, metadata.order_lines);
  assert.match(requests[0].headers['Idempotency-Key'], /^checkout-cart:create:attempt-order-fixture:/);
});

test('refuses, before reaching Stripe, everything that cannot be one checkout', async () => {
  const pick = (offerId, priceOptionId, extra = {}) => ({ offerId, priceOptionId, ...extra });
  const backhandMonthly = pick('offer:backhand', 'price:backhand:monthly');
  const cases = [
    [{ ...order, consent: {} }, /Agree/],
    [{ ...order, items: [] }, /between one and 8/],
    [{ ...order, items: Array.from({ length: 9 }, (_, index) => pick(`offer:x${index}`, 'price:x')) }, /between one and 8/],
    [{ ...order, items: [items[0], items[0]] }, /each offer once/],
    [{ ...order, items: [items[0], pick('offer:backhand', 'price:backhand:monthly')] }, /each offer once/],
    [{ ...order, items: [pick('offer:backhand', '')] }, /names an offer/],
    [{ ...order, offers: [offers[0], { ...offers[1], for_sale: false }] }, /not published/],
    [{ ...order, items: [items[0], pick('offer:serve', 'price:serve:weekly')] }, /not published/],
    [{ ...order, items: [items[0], pick('offer:tip', 'price:tip:once', { customerSelectedAmountCents: 9000 })] }, /no greater than/],
    [{ ...order, items: [items[0], pick('offer:tip', 'price:tip:once', { customerSelectedAmountCents: -1 })] }, /whole number of cents/],
    [{ ...order, offers: [offers[0], { ...offers[1], price_options: [{ ...lifetime('serve'), currency: 'eur' }] }] }, /one currency: usd and eur/],
    [{ ...order, items: [backhandMonthly, pick('offer:ai-coach', 'price:ai-coach:yearly')] }, /one interval: month and year/],
    [{ ...order, items: [backhandMonthly, pick('offer:ai-coach', 'price:ai-coach:trial')] }, /same trial: 0 days and 7 days/],
    [{ ...order, items: [backhandMonthly, pick('offer:ai-coach', 'price:ai-coach:in-three')] }, /installments/],
    [{ ...order, metadata: { order_lines: 'edited' } }, /set by the checkout/],
  ];
  for (const [input, error] of cases) {
    await assert.rejects(startAStripeCartCheckout(input, { send: () => { throw Error('unexpected provider call'); } }), error);
    if (input.consent?.billing && !input.metadata) assert.throws(() => priceACart(input), error);
  }
});

test('both event routes require paid status, verified identity, and exact money before returning order lines', async () => {
  const { session } = await makeSession();
  const providerList = object => listCompletedCheckoutsAsPaymentEvents({ created_after_unix: paidAt - 10, offers }, { send: async () => ({ data: [object], has_more: false }) });
  for (const invalid of [
    { payment_status: 'unpaid' }, { payment_status: 'no_payment_required' }, { amount_total: 399799 },
    { currency: 'eur' }, { payment_intent: null }, { mode: 'subscription' },
    { metadata: { ...session.metadata, order_lines: '[201]' } },
    { metadata: { ...session.metadata, offer_id: 'offer:serve' } },
  ]) {
    const object = { ...session, ...invalid };
    assert.equal(mapped(eventOf(object)), null);
    assert.deepEqual((await providerList(object)).events, []);
  }
  const webhook = mapped(eventOf(session));
  const { events: [caught] } = await providerList(session);
  assert.equal(webhook.id, caught.id);
  assert.deepEqual(webhook.attributes.order_lines, lines);
  assert.deepEqual(caught.attributes.order_lines, lines);
  assert.deepEqual(caught.pursuit_ids, ['pursuit:backhand', 'pursuit:serve']);
});

test('one paid episode grants each verified line and preserves its access period', async () => {
  const { session } = await makeSession();
  const paid = mapped(eventOf(session));
  const replay = mapped(eventOf(session, 'checkout.session.async_payment_succeeded', paidAt + 3600));
  assert.equal(paid.id, replay.id);
  const fresh = access([replay, paid, paid]);
  // The generalized owner keeps one lifecycle episode per order item, not a
  // second revenue payment. Each must retain the original verified paid time.
  assert.equal(fresh.episodes.length, 2);
  assert.equal(new Set(fresh.episodes.map(episode => episode.episode_ref)).size, 2);
  assert.ok(fresh.episodes.every(episode => episode.started_at === start));
  assert.deepEqual(fresh.held_access_refs, ['access:backhand', 'access:coach', 'access:serve']);
  assert.deepEqual(access([paid, replay], 365).held_access_refs, ['access:backhand', 'access:serve']);
  const unavailable = [offers[0], { ...offers[1], price_options: [{ ...lifetime('serve'), id: 'price:unmatched' }] }];
  assert.deepEqual(access([paid], 0, unavailable).held_access_refs, ['access:backhand', 'access:coach']);
});

test('partial refunds carry no line allocation; full refund or dispute ends the complete order even after replay', async () => {
  const { session } = await makeSession();
  const paid = mapped(eventOf(session));
  const replay = mapped(eventOf(session, 'checkout.session.async_payment_succeeded', paidAt + 7200));
  assert.deepEqual(access([refund(199900), paid]).held_access_refs, ['access:backhand', 'access:coach', 'access:serve']);
  assert.deepEqual(access([refund(199900), refund(399800), replay, paid]).held_access_refs, []);
  assert.deepEqual(access([refund(20000, 3600, 'charge.dispute.created'), paid, replay]).held_access_refs, []);
});

test('a repeating cart is granted per line from its checkout or its first invoice; ending the subscription keeps the one-time line', async () => {
  const cart = { ...shared, items: [
    { offerId: 'offer:backhand', priceOptionId: 'price:backhand:monthly' },
    { offerId: 'offer:private-lesson', priceOptionId: 'price:lesson:once' },
  ] };
  const cartLines = cart.items.map(item => ({ offer_id: item.offerId, price_option_id: item.priceOptionId }));
  const { requests, send } = stand();
  await startAStripeCartCheckout(cart, { send });
  const form = formOf(requests[0]);
  const metadata = metadataOf(form);
  const subscriptionMetadata = metadataOf(form, 'subscription_data[metadata]');
  const invoicePayer = 'pi_nochargeinvoice001';
  const session = {
    id: providerSession, created: paidAt, mode: 'subscription', payment_intent: null, invoice: 'in_nochargefixture001',
    subscription: subscriptionId, status: 'complete', customer_details: { email }, payment_status: 'paid', amount_total: 39900,
    currency: 'usd', metadata,
  };
  const invoice = (billing_reason, amount_paid, id = 'in_nochargefixture001') => ({
    id, billing_reason, amount_paid, currency: 'usd', customer_email: email,
    parent: { subscription_details: { subscription: subscriptionId, metadata: subscriptionMetadata } },
  });
  const completed = mapped(eventOf(session), invoicePayer);
  const firstInvoice = mapped(eventOf(invoice('subscription_create', 39900), 'invoice.paid'), invoicePayer);
  assert.equal(completed.id, `payment-event:payment:${invoicePayer}`);
  assert.equal(firstInvoice.id, completed.id);
  assert.equal(firstInvoice.attributes.payment_status, 'paid', 'the verified paid invoice must start access even without a checkout event');
  assert.deepEqual(completed.attributes.order_lines, cartLines);
  assert.deepEqual(firstInvoice.attributes.order_lines, cartLines);
  assert.equal(mapped(eventOf(invoice('subscription_create', 39899), 'invoice.paid'), invoicePayer), null);
  assert.equal(mapped(eventOf({ ...session, subscription: null }), invoicePayer), null);
  const renewal = mapped(eventOf(invoice('subscription_cycle', 24900, 'in_nochargefixture002'), 'invoice.paid', paidAt + 30 * 86400), 'pi_nochargeinvoice002');
  assert.deepEqual(renewal.attributes.order_lines, cartLines);
  for (const first of [completed, firstInvoice]) {
    assert.deepEqual(access([first, renewal], 31).held_access_refs, ['access:backhand', 'access:coach', 'access:private-lesson']);
  }
  const ended = mapped(eventOf({ id: subscriptionId, currency: 'usd', metadata: subscriptionMetadata }, 'customer.subscription.deleted', paidAt + 40 * 86400));
  assert.deepEqual(access([firstInvoice, renewal, ended], 41).held_access_refs, ['access:private-lesson']);
  assert.deepEqual(access([renewal], 31).held_access_refs, ['access:backhand', 'access:coach'], 'a renewal alone cannot mint a one-time item');
  const retiredRows = catalog.map(row => row.id !== 'offer:backhand' ? row : { ...row, price_options: row.price_options.filter(p => p.id !== 'price:backhand:monthly'), retired_price_options: row.price_options.filter(p => p.id === 'price:backhand:monthly') });
  assert.deepEqual(access([firstInvoice, renewal], 31, retiredRows).held_access_refs, ['access:backhand', 'access:coach', 'access:private-lesson']);
  assert.deepEqual(access([firstInvoice, renewal, ended], 41, retiredRows).held_access_refs, ['access:private-lesson']);
});

test('the scheduled SQL and one-at-a-time keeper converge on one row and keep its paid line receipt', async () => {
  const { session } = await makeSession();
  const webhook = mapped(eventOf(session));
  const { events: [caught] } = await listCompletedCheckoutsAsPaymentEvents({ created_after_unix: paidAt - 10, offers }, {
    send: async () => ({ data: [session], has_more: false }),
  });
  assert.equal(webhook.id, `payment-event:payment:${payer}`);
  const db = new PGlite();
  try {
    for (const statement of paymentEventsShape()) await db.exec(statement);
    const keep = async event => {
      const { sql, params } = keepPaymentEventSql(event);
      return (await db.query(sql, params)).rows[0].kept;
    };
    const scheduled = async events => (await db.query(KEEP_PAYMENT_EVENTS_SQL, [JSON.stringify({ events, kinds: paymentKindsOf() })])).rows[0];
    const rows = async () => (await db.query("SELECT id, event_id, event_kind, occurred_at::text, attributes FROM payment_events")).rows;
    assert.equal(await keep(webhook), 1);
    assert.deepEqual(await scheduled([caught]), { listed: 1, kept: 0 });
    const first = await rows();
    assert.equal(first.length, 1);
    assert.equal(first[0].id, webhook.id);
    assert.deepEqual(first[0].attributes.order_lines, lines);
    assert.deepEqual(access(first, 365).held_access_refs, ['access:backhand', 'access:serve']);
    await db.exec('TRUNCATE payment_events');
    assert.deepEqual(await scheduled([caught, caught]), { listed: 2, kept: 1 });
    assert.equal(await keep(webhook), 0);
    assert.equal((await rows()).length, 1);
    assert.deepEqual((await rows())[0].attributes.order_lines, lines);
    assert.deepEqual(await scheduled([refund(399800)]), { listed: 1, kept: 1 });
    assert.deepEqual(access(await rows()).held_access_refs, []);
  } finally {
    await db.close();
  }
});

test('a cart of the bundle monthly and an add-on grants every offer by its own option; its end or its full refund ends all of them', async () => {
  const bundle = { id: 'offer:bundle', label: 'All three', for_sale: true, access_refs: ['access:backhand', 'access:serve', 'access:forehand'],
    price_options: [monthly('bundle')] };
  const rows = [bundle, coach];
  const cart = { ...shared, offers: rows, items: [
    { offerId: 'offer:bundle', priceOptionId: 'price:bundle:monthly' },
    { offerId: 'offer:ai-coach', priceOptionId: 'price:ai-coach:monthly' },
  ] };
  assert.deepEqual(priceACart(cart).amountDueTodayCents, '29800');
  const { requests, send } = stand();
  await startAStripeCartCheckout(cart, { send });
  const form = formOf(requests[0]);
  const metadata = metadataOf(form);
  const subscriptionMetadata = metadataOf(form, 'subscription_data[metadata]');
  const invoicePayer = 'pi_nochargebundle001';
  const session = {
    id: providerSession, created: paidAt, mode: 'subscription', payment_intent: null, invoice: 'in_nochargebundle001',
    subscription: subscriptionId, status: 'complete', customer_details: { email }, payment_status: 'paid', amount_total: 29800, currency: 'usd', metadata,
  };
  const paid = mapped(eventOf(session), invoicePayer);
  const renewal = mapped(eventOf({ id: 'in_nochargebundle002', billing_reason: 'subscription_cycle', amount_paid: 29800, currency: 'usd', customer_email: email,
    parent: { subscription_details: { subscription: subscriptionId, metadata: subscriptionMetadata } } }, 'invoice.paid', paidAt + 30 * 86400), 'pi_nochargebundle002');
  const everything = ['access:ai-coach', 'access:backhand', 'access:forehand', 'access:serve'];
  assert.deepEqual(access([paid], 1, rows).held_access_refs, everything);
  assert.deepEqual(access([paid, renewal], 31, rows).held_access_refs, everything);
  const ended = mapped(eventOf({ id: subscriptionId, currency: 'usd', metadata: subscriptionMetadata }, 'customer.subscription.deleted', paidAt + 40 * 86400));
  assert.deepEqual(access([paid, renewal, ended], 41, rows).held_access_refs, []);
  const refundOf = amount => mapped(eventOf({ id: 'ch_nochargebundle001', amount_refunded: amount, amount, payment_intent: invoicePayer, currency: 'usd' }, 'charge.refunded', paidAt + 3600));
  assert.deepEqual(access([paid, refundOf(29800)], 1, rows).held_access_refs, []);
  assert.deepEqual(access([paid, renewal, refundOf(29800)], 31, rows).held_access_refs, []);
  assert.deepEqual(access([paid, refundOf(4900)], 1, rows).held_access_refs, everything);
});

test('a lifetime item with an add-on free for its first year: one subscription after that trial, the lifetime taken today', async () => {
  const yearFree = { id: 'price:ai-coach:after-a-free-year', label: 'Free for your first year, then monthly', amount_cents: 4900, currency: 'usd', payment_timing: 'subscription', interval: 'month', trial_days: 365 };
  const rows = [...offers, { ...coach, price_options: [...coach.price_options, yearFree] }];
  const cart = { ...shared, offers: rows, items: [
    { offerId: 'offer:backhand', priceOptionId: 'price:backhand:lifetime' },
    { offerId: 'offer:ai-coach', priceOptionId: 'price:ai-coach:after-a-free-year' },
  ] };
  const quote = priceACart(cart);
  assert.deepEqual([quote.paymentMode, quote.interval, quote.trialDays, quote.amountDueTodayCents, quote.recurringAmountCents], ['subscription', 'month', 365, '199900', '4900']);
  const { requests, send } = stand();
  await startAStripeCartCheckout(cart, { send });
  const form = formOf(requests[0]);
  assert.equal(form.get('mode'), 'subscription');
  assert.equal(form.get('subscription_data[trial_period_days]'), '365');
  assert.equal(form.get('line_items[0][price_data][unit_amount]'), '199900');
  assert.equal(form.get('line_items[0][price_data][recurring][interval]'), null);
  assert.equal(form.get('line_items[1][price_data][unit_amount]'), '4900');
  assert.equal(form.get('line_items[1][price_data][recurring][interval]'), 'month');
  const metadata = metadataOf(form);
  assert.equal(metadata.validated_amount_cents, '199900');
  const session = { id: providerSession, created: paidAt, mode: 'subscription', payment_intent: null, invoice: 'in_nochargeyear001', subscription: subscriptionId,
    status: 'complete', customer_details: { email }, payment_status: 'paid', amount_total: 199900, currency: 'usd', metadata };
  const paid = mapped(eventOf(session), 'pi_nochargeyear001');
  assert.deepEqual(paid.attributes.order_lines, cart.items.map(item => ({ offer_id: item.offerId, price_option_id: item.priceOptionId })));
  assert.deepEqual(access([paid], 1, rows).held_access_refs, ['access:ai-coach', 'access:backhand', 'access:coach']);
  const ended = mapped(eventOf({ id: subscriptionId, currency: 'usd', metadata: metadataOf(form, 'subscription_data[metadata]') }, 'customer.subscription.deleted', paidAt + 400 * 86400));
  assert.deepEqual(access([paid, ended], 401, rows).held_access_refs, ['access:backhand']);
});

test('a repeating cart whose items all start after one trial owes nothing today and still names every item', async () => {
  const afterAWeek = id => ({ id, label: 'After a free week', amount_cents: 4900, currency: 'usd', payment_timing: 'subscription', interval: 'month', trial_days: 7 });
  const rows = [{ ...coach, price_options: [afterAWeek('price:ai-coach:week')] }, { ...lesson, price_options: [afterAWeek('price:lesson:week')] }];
  const cart = { ...shared, offers: rows, items: [{ offerId: 'offer:ai-coach', priceOptionId: 'price:ai-coach:week' }, { offerId: 'offer:private-lesson', priceOptionId: 'price:lesson:week' }] };
  const { requests, send } = stand();
  await startAStripeCartCheckout(cart, { send });
  const form = formOf(requests[0]);
  const metadata = metadataOf(form);
  assert.equal(form.get('subscription_data[trial_period_days]'), '7');
  assert.equal(metadata.validated_amount_cents, undefined);
  const session = { id: providerSession, created: paidAt, mode: 'subscription', payment_intent: null, invoice: null, subscription: subscriptionId,
    status: 'complete', customer_details: { email }, payment_status: 'no_payment_required', amount_total: 0, currency: 'usd', metadata };
  assert.equal(mapped(eventOf(session)).attributes.order_lines.length, 2);
  assert.equal(mapped(eventOf({ ...session, payment_status: 'paid' })), null);
});
