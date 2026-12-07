// Provider transport tests. No provider network calls or real signing keys.
// The existing Rust suite tests signatures/admission. This proves the canonical
// checkout entry points call that owner with validated quotes, before any send.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startAStripeCheckout, startAStripeCartCheckout, startAStripeOrder, priceAnOrder, listCompletedCheckoutsAsPaymentEvents } from '../do-work/take-payments.mjs';
import { createSignedCommerce } from '../do-work/signed-checkout.mjs';
import { mapStripeWebhookEvent } from '../do-work/map-webhook-event.mjs';
import { signedQuoteMetadataOf } from '../read-data/signed-quote-receipt.mjs';
import eventMap from '../read-data/webhook-event-map.json' with { type: 'json' };
const attemptId = 'attempt-000000000001';
const startedAt = '2026-12-05T12:00:00Z';
const receipt = { attemptId, quoteReservationId: 'quote-reserved-'+attemptId, subject: 'checkout-attempt-'+attemptId,
  policyHash: '1f:'+'a'.repeat(64), effectsHash: '1f:'+'b'.repeat(64) };
const offers = ['one','two'].map(id => ({
  id: 'offer:'+id, label: id, for_sale: true, access_refs: ['access:'+id],
  price_options: [{ id: 'price:'+id, label:'Lifetime', amount_cents: 12000, currency:'usd', payment_timing:'one_time' }]
}));
const input = { offers, checkoutAttemptId: attemptId, checkoutStartedAt: startedAt, consent: { billing:true, legal:true },
  success_url:'https://example.test/success', cancel_url:'https://example.test/cancel' };
const item = id => ({ offerId:'offer:'+id, priceOptionId:'price:'+id });
const metadata = signedQuoteMetadataOf(receipt);
function fixture(result = receipt) {
  const calls = [];
  const signedCommerce = createSignedCommerce({ nativeCommerce: { run: async req => {
    calls.push({ owner:'native', req }); return result;
  } } });
  const send = async req => { calls.push({ owner:'stripe', req }); return { id:'cs_test_fixture', url:'https://checkout.stripe.test/fixture' }; };
  return { calls, signedCommerce, send };
}
test('single and one-item cart reserve the same server quote before the provider, with the same key and receipt', async () => {
  const a = fixture(), b = fixture();
  await startAStripeCheckout({ ...input, ...item('one') }, a);
  await startAStripeCartCheckout({ ...input, items:[item('one')] }, b);
  assert.deepEqual(a.calls, b.calls);
  assert.deepEqual(a.calls.map(c=>c.owner), ['native','stripe']);
  const req = a.calls[0].req;
  assert.equal(req.operation, 'reserve_order');
  assert.equal(req.input.attemptId, attemptId);
  assert.equal(req.input.startedAt, startedAt);
  assert.equal(req.input.order.lines[0].quantity, 1);
  assert.equal(req.input.order.lines[0].quote.amountDueTodayCents, 12000n);
  const form = new URLSearchParams(a.calls[1].req.body);
  for (const [key, value] of Object.entries(metadata)) assert.equal(form.get('metadata['+key+']'),value);
});
test('a mixed cart reserves every actual line once, not an invented request amount', async () => {
  const f = fixture();
  const mixedOffers = structuredClone(offers);
  mixedOffers[1].price_options[0] = { ...mixedOffers[1].price_options[0], label:'Monthly', payment_timing:'subscription',interval:'month' };
  await startAStripeCartCheckout({ ...input, offers:mixedOffers, items:[item('one'),item('two')], amountDueTodayCents:1 }, f);
  const quotes = f.calls[0].req.input.order.lines.map(l=>l.quote);
  assert.deepEqual(quotes.map(q=>q.offerId), ['offer:one','offer:two']);
  assert.equal(quotes.reduce((sum,q)=>sum+q.amountDueTodayCents,0n),24000n);
  const form = new URLSearchParams(f.calls[1].req.body);
  for (const [key,value] of Object.entries(metadata)) assert.equal(form.get('subscription_data[metadata]['+key+']'),value);
});
test('invalid native receipt, wrong attempt and buyer forged metadata stop before provider checkout', async () => {
  for (const result of [null, { ...receipt, attemptId:'attempt-000000000002',quoteReservationId:'quote-reserved-attempt-000000000002',subject:'checkout-attempt-attempt-000000000002' }]) {
    const f=fixture(result);
    await assert.rejects(startAStripeCheckout({ ...input,...item('one') }, f), /receipt|different checkout attempt/);
    assert.deepEqual(f.calls.map(c=>c.owner),['native']);
  }
  const f=fixture();
  await assert.rejects(startAStripeCheckout({ ...input,...item('one'),metadata:{quote_subject:'invented'} },{send:f.send}),/metadata quote_subject/);
  assert.equal(f.calls.length,0);
});
const completed = { id:'cs_test_fixture',created:1796472000,mode:'payment',payment_intent:'pi_test_fixture',
  customer_details:{email:'buyer@example.test'},payment_status:'paid',status:'complete',amount_total:12000,currency:'usd',
  metadata:{offer_id:'offer:one',price_option_id:'price:one',...metadata} };
test('a verified event preserves the receipt; malformed and unpaid signed checkouts cannot grant access',()=>{
  const event = { id:'evt_test_fixture',type:'checkout.session.completed',created:completed.created,data:{object:completed} };
  assert.deepEqual(mapStripeWebhookEvent(event,eventMap).attributes.quote_receipt,receipt);
  const wrong = structuredClone(event); wrong.data.object.metadata.quote_effects_hash='bad';
  assert.equal(mapStripeWebhookEvent(wrong,eventMap),null);
  const unpaid=structuredClone(event); unpaid.data.object.payment_status='unpaid';
  assert.equal(mapStripeWebhookEvent(unpaid,eventMap),null);
});
test('completed-session recovery keeps the same receipt and the provider payment status',async()=>{
  const recover = session => listCompletedCheckoutsAsPaymentEvents({created_after_unix:0,offers},{send:async()=>({data:[session],has_more:false})});
  const paid=await recover(completed);
  assert.equal(paid.events.length,1);
  assert.deepEqual(paid.events[0].attributes.quote_receipt,receipt);
  const unpaid=await recover({...completed,payment_status:'unpaid'});
  assert.equal(unpaid.events.length,0);
});


test('live order contract reserves exact quantities before provider send and retains the existing provider key', async () => {
  const f = fixture();
  const source = structuredClone(offers);
  source[0].price_options[0].quantity = { minimum: 2, maximum: 4 };
  source[1].price_options[0] = { ...source[1].price_options[0], payment_timing: 'subscription', interval: 'month' };
  const chosen = { ...input, offers: source, items: [
    { offer_id: 'offer:one', price_option_id: 'price:one', quantity: 3 },
    { offer_id: 'offer:two', price_option_id: 'price:two' },
  ] };
  const view = priceAnOrder(chosen);
  const reviewed = { ...chosen, reviewedAmountCents: view.amountDueTodayCents,
    reviewedCurrency: view.currency, reviewedAmountsCents: view.lines.map(line => line.amountDueTodayCents),
    reviewedRecurringAmountCents: view.recurringAmountCents, reviewedInterval: view.interval };
  await startAStripeOrder(reviewed, f);
  assert.deepEqual(f.calls.map(c => c.owner), ['native', 'stripe']);
  assert.deepEqual(f.calls[0].req.input.order.lines.map(line => line.quantity), [3, 1]);
  assert.equal(view.amountDueTodayCents, '48000');
  assert.equal(view.recurringAmountCents, '12000');
  const request = f.calls[1].req;
  const form = new URLSearchParams(request.body);
  assert.equal(form.get('metadata[order_version]'), '2');
  assert.equal(form.get('metadata[order_terms]'), '[[36000,0,3,1],[12000,12000,1,1]]');
  assert.equal(form.get('metadata[quote_effects_hash]'), receipt.effectsHash);
  const unsigned = fixture();
  await startAStripeOrder(reviewed, { send: unsigned.send });
  assert.equal(request.headers['Idempotency-Key'], unsigned.calls[0].req.headers['Idempotency-Key']);
  const refused = fixture(null);
  await assert.rejects(startAStripeOrder(reviewed, refused), /receipt/);
  assert.deepEqual(refused.calls.map(c => c.owner), ['native']);
  const changed = fixture();
  await assert.rejects(startAStripeOrder({ ...reviewed, reviewedAmountCents: '1' }, changed), /Review the order/);
  assert.equal(changed.calls.length, 0);
});
