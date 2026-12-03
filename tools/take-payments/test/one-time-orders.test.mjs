import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { listCompletedCheckoutsAsPaymentEvents, priceAnOrder, startAStripeOrder } from '../do-work/take-payments.mjs';
import { mapStripeWebhookEvent, paymentEventNamedBy } from '../do-work/map-webhook-event.mjs';
import { KEEP_PAYMENT_EVENTS_SQL } from '../do-work/payment-catch-up.ts';
import { keepPaymentEventSql, paymentEventsShape, paymentKindsOf } from '../do-work/payment-keys.ts';
import eventMap from '../read-data/webhook-event-map.json' with { type: 'json' };
import { heldAccessOfRequest } from '../../paid-access/read-data/who-holds-access.mjs';

const email = 'buyer@example.test';
const providerSession = 'cs_test_nochargefixture00001';
const payer = 'pi_nochargefixture001';
const start = '2026-11-15T10:00:00.000Z';
const paidAt = Date.parse(start) / 1000;
const offers = ['backhand', 'serve'].map(id => ({
  id: `offer:${id}`, label: id, for_sale: true, access_refs: [`access:${id}`, 'access:coach'], pursuit_ids: [`pursuit:${id}`],
  price_options: [{ id: `price:${id}:lifetime`, label: 'Lifetime', amount_cents: 199900, currency: 'usd', payment_timing: 'one_time', access_lasts_days: { 'access:coach': 365 } }],
}));
const items = offers.map(row => ({ offer_id: row.id, price_option_id: row.price_options[0].id }));
const order = {
  offers, items, checkoutAttemptId: 'attempt-order-fixture', checkoutStartedAt: start,
  consent: { billing: true, legal: true }, reviewedAmountCents: '399800', reviewedAmountsCents: ['199900', '199900'], reviewedCurrency: 'usd',
  success_url: 'https://example.test/welcome', cancel_url: 'https://example.test/cart',
};

async function makeSession(input = order) {
  const requests = [];
  const made = await startAStripeOrder(input, { send: async request => {
    requests.push(request);
    return { id: providerSession, url: 'https://checkout.stripe.test/fixture' };
  } });
  assert.equal(made.providerSessionId, providerSession);
  assert.equal(requests.length, 1);
  const [request] = requests;
  const form = new URLSearchParams(request.body);
  const metadata = Object.fromEntries([...form].filter(([key]) => key.startsWith('metadata[')).map(([key, value]) => [key.slice(9, -1), value]));
  return { request, form, session: {
    id: providerSession, created: paidAt, mode: 'payment', payment_intent: payer, status: 'complete',
    customer_details: { email }, payment_status: 'paid', amount_total: 399800, currency: 'usd', metadata,
  } };
}

const eventOf = (session, type = 'checkout.session.completed', created = paidAt) => ({ id: `evt_${type}_${created}`, type, created, data: { object: session } });
const mapped = event => {
  const result = mapStripeWebhookEvent(event, eventMap);
  return result ? paymentEventNamedBy(result) : null;
};
const access = (events, days = 0, catalog = offers) => heldAccessOfRequest({
  subject: email, email_verified: true, offers: catalog, payment_events: events,
}, { nowMs: (paidAt + days * 86400) * 1000 });
const refund = (amount, seconds = 3600, type = 'charge.refunded') => mapped(eventOf({
  id: 'ch_nochargefixture001', amount_refunded: amount, amount, payment_intent: payer, currency: 'usd',
}, type, paidAt + seconds));

test('quotes each independent item and sends one payment with two exact Stripe lines; retry keeps the same key', async () => {
  const quote = priceAnOrder(order);
  assert.equal(quote.amountDueTodayCents, '399800');
  assert.deepEqual(quote.lines.map(({ offerId, amountDueTodayCents }) => [offerId, amountDueTodayCents]), [['offer:backhand', '199900'], ['offer:serve', '199900']]);
  const { request, form, session } = await makeSession();
  assert.equal(form.get('mode'), 'payment');
  for (const [index, name] of ['backhand', 'serve'].entries()) {
    assert.equal(form.get(`line_items[${index}][price_data][unit_amount]`), '199900');
    assert.equal(form.get(`line_items[${index}][price_data][product_data][name]`), name);
  }
  assert.equal(form.get('line_items[2][quantity]'), null);
  assert.equal(session.metadata.validated_amount_cents, '399800');
  const replay = await makeSession();
  assert.equal(request.headers['Idempotency-Key'], replay.request.headers['Idempotency-Key']);
  assert.notEqual(request.headers['Idempotency-Key'], (await makeSession({ ...order, items: [...items].reverse() })).request.headers['Idempotency-Key']);
});

test('refuses edited totals, rearranged cents, missing consent, duplicate, retired and mixed-currency lines before reaching Stripe', async () => {
  const cases = [
    [{ ...order, reviewedAmountCents: '399799' }, /price changed/],
    [{ ...order, reviewedAmountsCents: ['199899', '199901'] }, /price changed/],
    [{ ...order, consent: {} }, /Agree/],
    [{ ...order, items: [items[0], items[0]] }, /one price/],
    [{ ...order, offers: [offers[0], { ...offers[1], for_sale: false }] }, /not published/],
    [{ ...order, offers: [offers[0], { ...offers[1], price_options: [{ ...offers[1].price_options[0], currency: 'eur' }] }] }, /same currency/],
    [{ ...order, offers: [offers[0], { ...offers[1], price_options: [{ ...offers[1].price_options[0], payment_timing: 'recurring', interval: 'month' }] }] }, /one-time items/],
    [{ ...order, metadata: { order_lines: 'edited' } }, /set by the checkout/],
  ];
  for (const [input, error] of cases) await assert.rejects(startAStripeOrder(input, { send: () => { throw Error('unexpected provider call'); } }), error);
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
  assert.deepEqual(webhook.attributes.order_lines, items);
  assert.deepEqual(caught.attributes.order_lines, items);
  assert.deepEqual(caught.pursuit_ids, ['pursuit:backhand', 'pursuit:serve']);
});

test('one paid episode grants each verified line and preserves its access period', async () => {
  const { session } = await makeSession();
  const paid = mapped(eventOf(session));
  const replay = mapped(eventOf(session, 'checkout.session.async_payment_succeeded', paidAt + 3600));
  assert.equal(paid.id, replay.id);
  const fresh = access([replay, paid, paid]);
  assert.equal(fresh.episodes.length, 1);
  assert.deepEqual(fresh.held_access_refs, ['access:backhand', 'access:coach', 'access:serve']);
  assert.deepEqual(access([paid, replay], 365).held_access_refs, ['access:backhand', 'access:serve']);
  const unavailable = [offers[0], { ...offers[1], price_options: [{ ...offers[1].price_options[0], id: 'price:unmatched' }] }];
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
    assert.deepEqual(first[0].attributes.order_lines, items);
    assert.deepEqual(access(first, 365).held_access_refs, ['access:backhand', 'access:serve']);
    await db.exec('TRUNCATE payment_events');
    assert.deepEqual(await scheduled([caught, caught]), { listed: 2, kept: 1 });
    assert.equal(await keep(webhook), 0);
    assert.equal((await rows()).length, 1);
    assert.deepEqual((await rows())[0].attributes.order_lines, items);
    assert.deepEqual(await scheduled([refund(399800)]), { listed: 1, kept: 1 });
    assert.deepEqual(access(await rows()).held_access_refs, []);
  } finally {
    await db.close();
  }
});
