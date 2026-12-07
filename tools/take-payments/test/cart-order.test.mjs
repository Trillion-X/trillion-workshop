import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readCheckoutOffers } from '../../funnels-and-offers/read-data/read-offers.ts';
import { assertReviewedOrder, buildOrderQuote, materialOfOrder, sessionOfOrder } from '../read-data/order-quote.ts';
import { orderReceiptOf, settledOrderOf, settledInvoiceOrderOf, endedSubscriptionOrderOf } from '../read-data/order-lines.mjs';
import { mapStripeWebhookEvent } from '../do-work/map-webhook-event.mjs';
import { createHostedSession, sessionRequestBody } from '../do-work/hosted-session.ts';
import eventMap from '../read-data/webhook-event-map.json' with { type: 'json' };
import { orderFactsFor } from '../../paid-access/read-data/order-facts.mjs';
import { currentCapabilityState } from '../../paid-access/read-data/effect-lifecycle.mjs';
import defaults from '../../paid-access/read-data/take-payments-events.json' with { type: 'json' };
import { signedQuoteMetadataOf, signedQuoteReceiptOf } from '../read-data/signed-quote-receipt.mjs';

const row = (id, amount, recurring = true, extra = {}) => ({ kind: 'commercial-offer', id, label: id,
  access_refs: [`access:${id}`], price_options: [{ id: `${id}:price`, label: recurring ? 'Monthly' : 'Lifetime', amount_cents: amount,
    currency: 'usd', payment_timing: recurring ? 'recurring' : 'one_time', ...(recurring ? { interval: 'month' } : {}), ...extra }] });
const rows = [row('forehand', 24900), row('coaching', 99900), row('serve', 199900, false)];
const selected = ids => ids.map(offer_id => ({ offer_id, price_option_id: `${offer_id}:price` }));
const attempt = { checkoutAttemptId: 'cart-attempt-123456789', checkoutStartedAt: '2026-12-05T12:00:00Z' };
const urls = { success_url: 'https://example.com/welcome', cancel_url: 'https://example.com/cart' };
const quote = (ids, source = rows, patch = {}) => buildOrderQuote(readCheckoutOffers(source), { ...attempt, items: selected(ids), ...patch });
const receipt = q => {
  const s = sessionOfOrder(q, urls).session;
  return { offer_id: s.offer_id, price_option_id: s.price_option_id, validated_amount_cents: String(s.validated_amount_cents),
    cadence: s.cadence, order_lines: s.order_lines, order_terms: s.order_terms, order_version: '2',
    order_recurring_cents: s.order_recurring_cents, order_currency: s.currency };
};
const session = (q, override = {}) => ({ id: 'cs_paid', mode: q.interval ? 'subscription' : 'payment', payment_status: 'paid',
  payment_intent: 'pi_first', subscription: q.interval ? 'sub_basket' : null, amount_total: Number(q.amount), currency: q.currency,
  customer_details: { email: 'buyer@example.com' }, metadata: receipt(q), ...override });
const event = (type, object, at = 1) => ({ id: `evt_${type}_${at}`, type, created: 1796472000 + at, data: { object } });
const mapped = (type, object, at = 1, pi = null) => mapStripeWebhookEvent(event(type, object, at), eventMap, pi);
const invoice = (q, initial = false) => ({ id: initial ? 'in_first' : 'in_renewal', status: 'paid',
  billing_reason: initial ? 'subscription_create' : 'subscription_cycle', amount_paid: Number(initial ? q.amount : q.recurringAmount),
  currency: q.currency, customer_email: 'buyer@example.com', parent: { subscription_details: { subscription: 'sub_basket', metadata: receipt(q) } } });
const state = records => currentCapabilityState({
  offers: rows, lifecycle: defaults.lifecycle, subject: 'buyer@example.com',
  effects: records.flatMap(record => (orderFactsFor(record, records) ?? []).map(fact => ({ effect_id: fact.fact_id,
    kind: fact.relation, subject: fact.attributes.customer_email ?? fact.attributes.provider_object_ref,
    material: { ...fact.attributes, occurred_at: record.occurred_at }, object: fact.object }))),
});

test('the ordinary offer quotes compose monthly items without changing either selected price', () => {
  const q = quote(['forehand', 'coaching']);
  const view = materialOfOrder(q);
  assert.equal(view.amountDueTodayCents, '124800');
  assert.equal(view.recurringAmountCents, '124800');
  assert.equal(view.interval, 'month');
  assert.deepEqual(view.lines.map(line => line.priceOptionId), ['forehand:price', 'coaching:price']);
  const sent = sessionOfOrder(q, urls).session;
  assert.equal(sent.payment_mode, 'subscription');
  assert.deepEqual(sent.line_items.map(line => [line.amount_cents, line.billing_mode]), [[24900, 'recurring'], [99900, 'recurring']]);
});

test('a mixed cart charges lifetime once and only monthly items on renewal', () => {
  const q = quote(['forehand', 'serve']);
  assert.equal(String(q.amount), '224800');
  assert.equal(String(q.recurringAmount), '24900');
  assert.deepEqual(sessionOfOrder(q, urls).session.line_items.map(line => line.billing_mode), ['recurring', 'one_time']);
  assert.equal(settledOrderOf(session(q)).length, 2);
  assert.deepEqual(settledInvoiceOrderOf(invoice(q), 'pi_renewal').map(line => line.offer_id), ['forehand']);
  assert.equal(settledInvoiceOrderOf(invoice(q, true), 'pi_first').length, 2);
});

test('payment and invoice deliveries name one payment while each offer gets a separate effect episode', () => {
  const q = quote(['forehand', 'serve']);
  const checkout = mapped('checkout.session.completed', session(q));
  const firstInvoice = mapped('invoice.paid', invoice(q, true), 1, 'pi_first');
  assert.equal(checkout.event_id, firstInvoice.event_id);
  assert.equal(checkout.attributes.amount_due_today_cents, 224800);
  assert.equal(firstInvoice.attributes.payment_status, 'paid');
  assert.deepEqual(state([checkout]).active_offers.sort(), ['forehand', 'serve']);
  assert.deepEqual(state([firstInvoice]).active_offers.sort(), ['forehand', 'serve']);
  assert.equal(state([checkout, firstInvoice]).episodes.length, 2);
});

test('subscription cancellation ends recurring items and preserves lifetime items', () => {
  const q = quote(['forehand', 'serve']);
  const purchase = mapped('checkout.session.completed', session(q));
  const canceled = mapped('customer.subscription.deleted', { id: 'sub_basket', metadata: receipt(q) }, 3);
  assert.equal(orderFactsFor(canceled, [purchase, canceled])[0].attributes.customer_email, 'buyer@example.com', 'the cancellation uses the proven paid buyer when provider metadata has no email');
  assert.deepEqual(endedSubscriptionOrderOf({ metadata: receipt(q) }).map(line => line.offer_id), ['forehand']);
  assert.deepEqual(state([purchase, canceled]).active_offers, ['serve']);
  assert.deepEqual(state([canceled, purchase]).active_offers, ['serve']);
});

test('an accepted legacy invoice shape carries the same subscription identity into every recurring fact', () => {
  const q = quote(['forehand', 'serve']);
  const modern = invoice(q, true);
  const { parent, ...fields } = modern;
  const old = { ...fields, subscription: 'sub_basket', subscription_details: { metadata: parent.subscription_details.metadata } };
  const payment = mapped('invoice.paid', old, 1, 'pi_first');
  assert.equal(payment.attributes.subscription_id, 'sub_basket');
  assert.deepEqual(state([payment]).active_offers.sort(), ['forehand', 'serve']);
});

test('another subscription ending cannot revoke an independently purchased lifetime item for the same customer', () => {
  const original = quote(['serve']);
  const lifetime = mapped('checkout.session.completed', session(original, { payment_intent: 'pi_lifetime' }));
  const monthly = quote(['forehand', 'coaching']);
  const bought = mapped('checkout.session.completed', session(monthly, { payment_intent: 'pi_monthly' }), 2);
  const ended = mapped('customer.subscription.deleted', { id: 'sub_basket', metadata: receipt(monthly) }, 3);
  assert.deepEqual(state([ended, lifetime, bought]).active_offers, ['serve']);
});

test('a cart lifetime purchase preserves the original option-specific access expiry', () => {
  const source = [row('lifetime-with-coach', 199900, false, { access_lasts_days: { 'access:ai-coach': 365 } })];
  source[0].access_refs.push('access:ai-coach');
  const q = quote(['lifetime-with-coach'], source);
  const purchase = mapped('checkout.session.completed', session(q));
  const effects = orderFactsFor(purchase, [purchase]).map(fact => ({ effect_id: fact.fact_id,
    kind: fact.relation, subject: fact.attributes.customer_email, object: fact.object,
    material: { ...fact.attributes, occurred_at: purchase.occurred_at } }));
  const at = Date.parse(purchase.occurred_at);
  const held = nowMs => currentCapabilityState({ effects, offers: source, lifecycle: defaults.lifecycle, subject: 'buyer@example.com', nowMs }).capabilities;
  assert.deepEqual(held(at + 1000).sort(), ['access:ai-coach', 'access:lifetime-with-coach']);
  assert.deepEqual(held(at + 366 * 24 * 60 * 60 * 1000), ['access:lifetime-with-coach']);
});

test('full initial refund reverses each paid item, while a renewal refund leaves lifetime access', () => {
  const q = quote(['forehand', 'serve']);
  const purchase = mapped('checkout.session.completed', session(q));
  const full = mapped('charge.refunded', { id: 'ch_first', payment_intent: 'pi_first', amount: 224800, amount_refunded: 224800, refunded: true }, 3);
  assert.deepEqual(state([purchase, full]).active_offers, []);
  const renewal = mapped('invoice.paid', invoice(q), 2, 'pi_renewal');
  const renewRefund = mapped('charge.refunded', { id: 'ch_renewal', payment_intent: 'pi_renewal', amount: 24900, amount_refunded: 24900, refunded: true }, 4);
  assert.deepEqual(state([purchase, renewal, renewRefund]).active_offers, ['serve']);
  const partial = mapped('charge.refunded', { id: 'ch_partial', payment_intent: 'pi_first', amount: 224800, amount_refunded: 1000, refunded: false }, 4);
  assert.deepEqual(state([purchase, partial]).active_offers.sort(), ['forehand', 'serve']);
});

test('wrong paid totals, unpaid sessions, changed renewal totals and malformed receipts never fulfill', () => {
  const q = quote(['forehand', 'serve']);
  assert.equal(settledOrderOf(session(q, { amount_total: 1 })), null);
  assert.equal(settledOrderOf(session(q, { payment_status: 'unpaid' })), null);
  assert.equal(settledInvoiceOrderOf({ ...invoice(q), amount_paid: 1 }, 'pi_renewal'), null);
  assert.equal(orderReceiptOf({ ...receipt(q), order_terms: '[[1,1,1,1]]' }), null);
  assert.equal(mapped('checkout.session.completed', session(q, { amount_total: 1 })), null);
});

test('stale price IDs, mixed currencies/intervals and unsupported schedules fail before a provider call', () => {
  assert.throws(() => quote(['forehand'], rows, { items: [{ offer_id: 'forehand', price_option_id: 'missing' }] }), /no longer available/);
  assert.throws(() => quote(['forehand', 'other'], [...rows, row('other', 1000, true, { currency: 'eur' })]), /currencies/);
  assert.throws(() => quote(['forehand', 'other'], [...rows, row('other', 1000, true, { interval: 'year' })]), /intervals/);
  assert.throws(() => quote(['forehand', 'other'], [...rows, row('other', 1000, true, { interval: 'week' })]), /interval/);
  assert.throws(() => quote(['other'], [row('other', 1000, true, { trial_days: 7 })]), /trial or payment schedule/);
  assert.throws(() => quote(['other'], [row('other', 1000, true, { installment_count: 3 })]), /trial or payment schedule/);
});

test('the original provider request owner receives recurring and one-time lines, fresh server receipt and stable retry key', async () => {
  const q = quote(['forehand', 'serve']);
  const { session: intent } = sessionOfOrder(q, urls);
  const sent = [];
  const input = { session: intent, idempotency_key: 'cart-proof-identical-attempt' };
  const context = { send: async request => { sent.push(request); return { id: 'cs_test_cartproof123456', url: 'https://checkout.stripe.com/c/pay/cs_test_cartproof123456' }; } };
  await createHostedSession(input, context);
  await createHostedSession(input, context);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(sent[0].body, sent[1].body);
  assert.equal(sent[0].headers['Idempotency-Key'], sent[1].headers['Idempotency-Key']);
  const body = new URLSearchParams(sent[0].body);
  assert.equal(body.get('mode'), 'subscription');
  assert.equal(body.get('line_items[0][price_data][recurring][interval]'), 'month');
  assert.equal(body.get('line_items[1][price_data][recurring][interval]'), null);
  assert.equal(body.get('line_items[0][price_data][unit_amount]'), '24900');
  assert.equal(body.get('line_items[1][price_data][unit_amount]'), '199900');
  assert.equal(body.get('metadata[order_lines]'), '[["forehand","forehand:price"],["serve","serve:price"]]');
  assert.equal(body.get('subscription_data[metadata][order_terms]'), body.get('metadata[order_terms]'));
  assert.equal(body.get('metadata[order_recurring_cents]'), '24900');
  assert.throws(() => sessionRequestBody({ ...intent, metadata: { order_terms: 'browser-price' } }), /set by the checkout itself/);
  assert.doesNotMatch(JSON.stringify(sent), /Bearer|sk_live|sk_test/);
});

test('only the server receipt field transports the original quote proof to provider metadata and back', () => {
  const q = quote(['forehand', 'serve']);
  const reserved = { attemptId: attempt.checkoutAttemptId, quoteReservationId: `quote-reserved-${attempt.checkoutAttemptId}`,
    subject: `checkout-attempt-${attempt.checkoutAttemptId}`, policyHash: `1f:${'a'.repeat(64)}`, effectsHash: `1f:${'b'.repeat(64)}` };
  const body = sessionRequestBody({ ...sessionOfOrder(q, urls).session, quote_receipt: reserved });
  assert.equal(body.metadata.quote_reservation_id, reserved.quoteReservationId);
  assert.deepEqual(body.subscription_data.metadata.quote_effects_hash, reserved.effectsHash);
  const paid = mapped('checkout.session.completed', { ...session(q), metadata: { ...receipt(q), ...signedQuoteMetadataOf(reserved) } });
  assert.deepEqual(paid.attributes.quote_receipt, reserved);
  assert.equal(signedQuoteReceiptOf({ ...body.metadata, quote_subject: 'buyer@example.com' }), null);
  assert.equal(mapped('checkout.session.completed', { ...session(q), metadata: { ...receipt(q), policy_hash: 'unproved' } }), null);
  assert.throws(() => sessionRequestBody({ ...sessionOfOrder(q, urls).session, metadata: { policy_hash: reserved.policyHash } }), /set by the checkout itself/);
  assert.throws(() => sessionRequestBody({ ...sessionOfOrder(q, urls).session, quote_receipt: { ...reserved, attemptId: 'other-attempt-123456' } }), /different checkout attempt/);
});

test('quantity uses the existing option range and unit curves; a flat option cannot silently multiply', () => {
  const source = [row('seat', 1000, false, { quantity: { minimum: 2, maximum: 4 } })];
  const q = quote(['seat'], source, { items: [{ ...selected(['seat'])[0], quantity: 3 }] });
  assert.equal(String(q.amount), '3000');
  assert.equal(sessionOfOrder(q, urls).session.line_items[0].quantity, 3);
  assert.throws(() => quote(['seat'], source, { items: [{ ...selected(['seat'])[0], quantity: 5 }] }), /quantity/);
  assert.throws(() => quote(['forehand'], rows, { items: [{ ...selected(['forehand'])[0], quantity: 2 }] }), /quantity/);
  const metered = [row('seat', 1000, true, { included_units: 2, additional_unit_amount_cents: 300 })];
  assert.equal(String(quote(['seat'], metered, { items: [{ ...selected(['seat'])[0], unit_count: 4 }] }).amount), '1600');
});

test('a buyer must review both the initial and recurring commitment after a changed price', () => {
  const q = quote(['forehand', 'coaching']);
  const viewed = materialOfOrder(q);
  const review = { reviewedAmountCents: viewed.amountDueTodayCents, reviewedCurrency: viewed.currency,
    reviewedAmountsCents: viewed.lines.map(line => line.amountDueTodayCents), reviewedRecurringAmountCents: viewed.recurringAmountCents, reviewedInterval: viewed.interval };
  assert.doesNotThrow(() => assertReviewedOrder(q, review));
  assert.throws(() => assertReviewedOrder(q, { ...review, reviewedRecurringAmountCents: '1' }), /Review the order/);
  assert.throws(() => assertReviewedOrder(q, { ...review, reviewedAmountsCents: ['1', '124799'] }), /Review the order/);
});

test('existing one-time receipts and ordinary single-sale events keep their old contracts', () => {
  const metadata = { offer_id: 'a', price_option_id: 'a:p', order_lines: '[["a","a:p"],["b","b:p"]]', order_currency: 'usd', validated_amount_cents: '3000' };
  assert.deepEqual(settledOrderOf({ mode: 'payment', payment_status: 'paid', payment_intent: 'pi_old', amount_total: 3000, currency: 'usd', metadata }),
    [{ offer_id: 'a', price_option_id: 'a:p' }, { offer_id: 'b', price_option_id: 'b:p' }]);
  assert.equal(orderFactsFor({ event_kind: 'payment.confirmed', attributes: { offer_id: 'a' } }), null);
});
