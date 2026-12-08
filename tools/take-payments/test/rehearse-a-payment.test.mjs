// One payment driven through its life in Stripe test mode, with a stand-in Stripe: a live key is refused before anything is
// built; a payment once is a PaymentIntent on a customer of a new test clock, paid by the card the customer was made with and
// carrying the caller's metadata as given; a repeat is a subscription; a declined card is only rehearsed on a repeat; the
// clock is moved by whole days and the step answers once Stripe has finished moving it; refund, cancel and remove each make
// one request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rehearseAPayment } from '../do-work/rehearse-a-payment.mjs';
import { rehearseAPaymentInTestMode } from '../do-work/take-payments.mjs';

const FROZEN = 1_800_000_000;

function stripeStandIn({ clockStatuses = ['ready'] } = {}) {
  const sent = [];
  const statuses = [...clockStatuses];
  let frozen = FROZEN;
  const send = async request => {
    sent.push(request);
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const body = new URLSearchParams(request.body ?? '');
    const replies = {
      'POST /v1/test_helpers/test_clocks': () => ({ id: 'clock_1', status: 'ready', frozen_time: frozen }),
      'GET /v1/test_helpers/test_clocks/clock_1': () => ({ id: 'clock_1', status: statuses.length > 1 ? statuses.shift() : statuses[0], frozen_time: frozen }),
      'POST /v1/test_helpers/test_clocks/clock_1/advance': () => { frozen = Number(body.get('frozen_time')); return { id: 'clock_1', status: 'advancing', frozen_time: frozen }; },
      'DELETE /v1/test_helpers/test_clocks/clock_1': () => ({ id: 'clock_1', deleted: true }),
      'POST /v1/customers': () => ({ id: 'cus_1', invoice_settings: { default_payment_method: 'pm_attached_1' } }),
      'POST /v1/payment_intents': () => ({ id: 'pi_1', status: 'succeeded' }),
      'POST /v1/products': () => ({ id: 'prod_1' }),
      'POST /v1/prices': () => ({ id: 'price_1' }),
      'POST /v1/subscriptions': () => ({ id: 'sub_1', status: body.get('payment_behavior') === 'allow_incomplete' ? 'active' : 'unexpected' }),
      'POST /v1/refunds': () => ({ id: 're_1', status: 'succeeded', amount: 5000 }),
      'DELETE /v1/subscriptions/sub_1': () => ({ id: 'sub_1', status: 'canceled' }),
    };
    if (!(key in replies)) throw new Error(`unexpected ${key}`);
    return replies[key]();
  };
  return { sent, send };
}

const formOf = request => Object.fromEntries(new URLSearchParams(request.body ?? ''));
const ONCE = { step: 'pay', product_name: 'Sample course', amount_cents: 5000, customer_email: 'buyer@example.test', metadata: { offer_id: 'offer:sample' } };

test('a payment once is a PaymentIntent of a customer on a new clock, paid by its card, with the metadata as given', async () => {
  const { sent, send } = stripeStandIn();
  const answer = await rehearseAPayment(ONCE, send);
  assert.deepEqual(answer, { clock_id: 'clock_1', customer_id: 'cus_1', payment_intent_id: 'pi_1', status: 'succeeded' });
  const [clock, customer, payment] = sent.map(formOf);
  assert.ok(Number(clock.frozen_time) > 0);
  assert.equal(customer.test_clock, 'clock_1');
  assert.equal(customer.payment_method, 'pm_card_visa');
  assert.equal(customer['invoice_settings[default_payment_method]'], 'pm_card_visa');
  assert.equal(customer.email, 'buyer@example.test');
  assert.deepEqual([payment.payment_method, payment.confirm, payment.off_session, payment['metadata[offer_id]'], payment.amount],
    ['pm_attached_1', 'true', 'true', 'offer:sample', '5000']);
  assert.equal(sent.length, 3, 'no product or price for a payment once');
});

test('a repeat is a subscription of a new price, and a declined card is made the customer\'s card', async () => {
  const { sent, send } = stripeStandIn();
  const answer = await rehearseAPayment({ ...ONCE, interval: 'month', card: 'declines' }, send);
  assert.deepEqual(answer, { clock_id: 'clock_1', customer_id: 'cus_1', subscription_id: 'sub_1', status: 'active' });
  const forms = sent.map(formOf);
  assert.equal(forms[1].payment_method, 'pm_card_chargeCustomerFail');
  assert.equal(forms[3]['recurring[interval]'], 'month');
  assert.deepEqual([forms[4].customer, forms[4]['items[0][price]'], forms[4]['metadata[offer_id]']], ['cus_1', 'price_1', 'offer:sample']);
});

test('the clock moves by whole days and the step answers once Stripe has finished moving it', async () => {
  const { sent, send } = stripeStandIn({ clockStatuses: ['ready', 'advancing', 'advancing', 'ready'] });
  const waited = [];
  const answer = await rehearseAPayment({ step: 'advance', clock_id: 'clock_1', days: 31 }, send, { wait: async ms => { waited.push(ms); } });
  assert.deepEqual(answer, { clock_id: 'clock_1', frozen_time: FROZEN + 31 * 86400, status: 'ready' });
  assert.equal(formOf(sent[1]).frozen_time, String(FROZEN + 31 * 86400));
  assert.equal(waited.length, 2);
});

test('refund, cancel and remove each make one request', async () => {
  const { sent, send } = stripeStandIn();
  assert.deepEqual(await rehearseAPayment({ step: 'refund', payment_intent_id: 'pi_1' }, send), { refund_id: 're_1', status: 'succeeded', amount_cents: 5000 });
  assert.equal(formOf(sent[0]).payment_intent, 'pi_1');
  assert.deepEqual(await rehearseAPayment({ step: 'cancel', subscription_id: 'sub_1' }, send), { subscription_id: 'sub_1', status: 'canceled' });
  assert.deepEqual(await rehearseAPayment({ step: 'remove', clock_id: 'clock_1' }, send), { clock_id: 'clock_1', deleted: true });
  assert.equal(sent.length, 3);
});

test('refuses what it cannot rehearse before a request goes out', async () => {
  const { sent, send } = stripeStandIn();
  await assert.rejects(rehearseAPayment({ step: 'spend' }, send), /step must be one of/);
  await assert.rejects(rehearseAPayment({ ...ONCE, card: 'declines' }, send), /declined card is rehearsed on a repeat/);
  await assert.rejects(rehearseAPayment({ ...ONCE, interval: 'fortnight' }, send), /interval must be one of/);
  await assert.rejects(rehearseAPayment({ ...ONCE, amount_cents: 0 }, send), /amount_cents/);
  await assert.rejects(rehearseAPayment({ ...ONCE, metadata: { count: 1 } }, send), /must be text/);
  await assert.rejects(rehearseAPayment({ step: 'advance', clock_id: 'clock_1', days: 0 }, send), /days/);
  await assert.rejects(rehearseAPayment({ step: 'refund' }, send), /payment_intent_id is required/);
  assert.deepEqual(sent, []);
});

test('a key that is not a test key is refused before anything is built', async () => {
  const { sent, send } = stripeStandIn();
  await assert.rejects(rehearseAPaymentInTestMode(ONCE, { key: 'sk_live_made_up_not_real', send }), /not a Stripe test key/);
  assert.deepEqual(sent, []);
  const done = await rehearseAPaymentInTestMode(ONCE, { key: 'sk_test_made_up_sample_key', send });
  assert.equal(done.payment_intent_id, 'pi_1');
});
