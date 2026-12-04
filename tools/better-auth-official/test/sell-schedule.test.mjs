// tools/better-auth-official/test/sell-schedule.test.mjs
//
// An offer sold on a payment schedule (sell.mjs, offer.schedule): "$10 today and $90 next week, then $100 a month" on a $100/month
// plan. The buy makes one Checkout with the plan's price, 7 days before the first renewal, and a one-time $10 line taken at signup;
// the checked checkout.session.completed event puts a $10 credit on that subscription's next invoice once, so the first renewal is
// $90 and every later one is the plan's own $100. A 7-day offer on the same plan keeps exactly its old Checkout. An unknown, off or
// malformed offer is 404 before Stripe; a Stripe refusal is 502; a credit Stripe refuses refuses the event, so Stripe sends it again.
// Stripe is a stand-in HTTP server here (settings.sell.stripe_api), and every event is signed with Stripe's own scheme.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Stripe from 'stripe';
import { startStore } from '../test-fixtures/embedded-store.mjs';

const PLAN = 'example';
const PRICE = 'price_example_monthly';
const PRODUCT = 'prod_example';
const WEBHOOK_SECRET = 'whsec_a_scratch_secret_for_this_test_only';
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const TEN_TODAY = { offer_id: 'offer:example-ten-today', plan: PLAN, trial_days: 7, schedule: { charges: [{ amount_cents: 1000, days_after_signup: 0 }, { amount_cents: 9000, days_after_signup: 7 }], repeat: { amount_cents: 10000, interval: 'month' } } };
const FIVE_TODAY = { ...TEN_TODAY, offer_id: 'offer:example-five-today', schedule: { ...TEN_TODAY.schedule, charges: [{ amount_cents: 500, days_after_signup: 0 }, { amount_cents: 9500, days_after_signup: 7 }] } };
const OFF_TODAY = { ...TEN_TODAY, offer_id: 'offer:example-off-today', on: false };
const SEVEN_DAY = { offer_id: 'offer:example', plan: PLAN, trial_days: 7 };

// The stand-in Stripe, every request it was sent, and switches that make it refuse.
const sent = [];
const stripeState = { subscription: null, sessions: [], invoiceItems: [], refuseCheckout: false, refuseInvoiceItem: false };
const subscriptionObject = changes => ({
  id: 'sub_example_1', object: 'subscription', customer: 'cus_example_1', status: 'trialing', cancel_at_period_end: false, cancel_at: null, canceled_at: null, ended_at: null,
  trial_start: NOW, trial_end: NOW + 7 * DAY, schedule: null, metadata: {},
  items: { object: 'list', data: [{ id: 'si_example_1', quantity: 1, current_period_start: NOW, current_period_end: NOW + 7 * DAY, price: { id: PRICE, recurring: { interval: 'month' } } }] },
  ...changes,
});
const metadataOf = form => Object.fromEntries([...form].filter(([key]) => key.startsWith('metadata[')).map(([key, value]) => [key.slice(9, -1), value]));
const json = (response, status, body) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const refused = response => json(response, 400, { error: { type: 'invalid_request_error', message: 'the stand-in refuses this on purpose' } });
const stand = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const url = new URL(request.url, 'http://stripe.test');
  const form = new URLSearchParams(body);
  sent.push({ method: request.method, path: url.pathname, form, query: url.searchParams, headers: request.headers });
  if (request.method === 'GET' && url.pathname === '/v1/customers/search') return json(response, 200, { object: 'search_result', data: [], has_more: false });
  if (request.method === 'POST' && url.pathname === '/v1/customers') return json(response, 200, { id: 'cus_example_1', object: 'customer', email: form.get('email'), metadata: {} });
  if (request.method === 'GET' && url.pathname === '/v1/subscriptions') return json(response, 200, { object: 'list', data: stripeState.subscription ? [stripeState.subscription] : [], has_more: false });
  if (request.method === 'GET' && url.pathname === '/v1/subscriptions/sub_example_1') return json(response, 200, stripeState.subscription);
  if (request.method === 'POST' && url.pathname === '/v1/checkout/sessions') {
    if (stripeState.refuseCheckout) return refused(response);
    const id = `cs_test_schedule${stripeState.sessions.length + 1}`;
    const session = { id, object: 'checkout.session', mode: 'subscription', url: `https://checkout.stripe.test/c/pay/${id}`, client_reference_id: form.get('client_reference_id'), metadata: metadataOf(form) };
    stripeState.sessions.push(session);
    return json(response, 200, session);
  }
  if (request.method === 'GET' && url.pathname === '/v1/invoiceitems') return json(response, 200, { object: 'list', data: stripeState.invoiceItems.filter(item => item.customer === url.searchParams.get('customer') && (url.searchParams.get('pending') !== 'true' || item.invoice == null)), has_more: false, url: '/v1/invoiceitems' });
  if (request.method === 'POST' && url.pathname === '/v1/invoiceitems') {
    if (stripeState.refuseInvoiceItem) return refused(response);
    const item = { id: `ii_example_${stripeState.invoiceItems.length + 1}`, object: 'invoiceitem', customer: form.get('customer'), subscription: form.get('subscription'), amount: Number(form.get('amount')), currency: form.get('currency'), metadata: metadataOf(form) };
    stripeState.invoiceItems.push(item);
    return json(response, 200, item);
  }
  return json(response, 404, { error: { message: `the stand-in has no ${request.method} ${url.pathname}` } });
}).listen(0, '127.0.0.1');
await new Promise(done => stand.once('listening', done));

const dir = mkdtempSync(join(tmpdir(), 'sell-schedule-'));
const shipped = JSON.parse(readFileSync(new URL('../settings.json', import.meta.url), 'utf8'));
const settings = {
  ...shipped, email_password: { require_verification: false }, disabled_paths: [], rate_limit: { ...shipped.rate_limit, enabled: false },
  sell: {
    ...shipped.sell, enabled: true, success_path: '/welcome', cancel_path: '/',
    plans: [{ plan: PLAN, price_id: PRICE, product_id: PRODUCT, amount_cents: 10000 }],
    offers: [SEVEN_DAY, TEN_TODAY, FIVE_TODAY, OFF_TODAY],
    stripe_api: { host: '127.0.0.1', port: stand.address().port, protocol: 'http' }, stripe_retries: 0,
  },
};
writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
process.env.BETTER_AUTH_SETTINGS = join(dir, 'settings.json');
const store = await startStore();
process.env.BETTER_AUTH_STORE_CONNECTION = await store.database();
process.env.BETTER_AUTH_SECRET = 'a-scratch-secret-for-this-test-only-0123456789';
process.env[settings.sell.stripe_key_env] = 'sk_test_a_scratch_key_for_this_test_only';
process.env[settings.sell.webhook_secret_env] = WEBHOOK_SECRET;
const { auth, pool } = await import('../auth.mjs');
const { buyAnswer, checkSell, plansOf, CREDIT_KEY } = await import('../sell.mjs');
store.hold(pool);
test.after(async () => { stand.close(); await store.stop(); rmSync(dir, { recursive: true, force: true }); });
const { getMigrations } = await import('better-auth/db/migration');
await (await getMigrations(auth.options)).runMigrations();

const ORIGIN = settings.base_url;
const API = `${ORIGIN}${settings.base_path}`;
const post = (path, body) => auth.handler(new Request(`${API}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify(body) }));
async function signedIn(email) {
  assert.equal((await post('/sign-up/email', { email, password: 'scratch-password-123', name: 'Scratch Person' })).status, 200);
  await pool.query('update "user" set "emailVerified" = true where email = $1', [email]);
  const token = (await post('/sign-in/email', { email, password: 'scratch-password-123' })).headers.get('set-auth-token');
  const { rows: [user] } = await pool.query('select id from "user" where email = $1', [email]);
  return { headers: new Headers({ authorization: `Bearer ${token}` }), id: user.id };
}
const logged = [];
const buy = (path, headers = new Headers()) => buyAnswer(auth, settings.sell, new URL(path, ORIGIN), headers, line => logged.push(line));
const stripeSigner = new Stripe('sk_test_signer_only');
function event(type, object, id = `evt_${type}`) {
  const payload = JSON.stringify({ id, object: 'event', type, created: NOW, data: { object } });
  return auth.handler(new Request(`${API}/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': stripeSigner.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }) }, body: payload }));
}
const checkouts = () => sent.filter(request => request.method === 'POST' && request.path === '/v1/checkout/sessions');
const plans = async headers => (await auth.api.listActiveSubscriptions({ headers })).map(row => `${row.plan} ${row.status}`);

test('an unknown, off or malformed scheduled offer is 404 and nothing reaches Stripe', async () => {
  const person = await signedIn('nothing@example.test');
  const before = sent.length;
  for (const path of ['/buy/offer%3Aexample-ninety-today', '/buy/offer%3Aexample-off-today', '/buy/offer%3Aexample-ten-today%E0%A4%A', '/buy/%E0%A4%A', '/buy/']) {
    assert.equal((await buy(path, person.headers)).status, 404, path);
  }
  assert.equal(sent.length, before);
});

test('a 7-day offer on the same plan keeps exactly its old Checkout: the price, 7 free days, no line taken today', async () => {
  const person = await signedIn('seven@example.test');
  assert.equal((await buy('/buy/offer%3Aexample', person.headers)).status, 303);
  const made = checkouts().at(-1).form;
  assert.equal(made.get('line_items[0][price]'), PRICE);
  assert.equal(made.get('line_items[1][price_data][unit_amount]'), null, 'no charge at signup');
  assert.equal(made.get('subscription_data[trial_period_days]'), '7');
  assert.equal(made.get('metadata[offer_id]'), 'offer:example');
  assert.deepEqual((await pool.query('select plan from subscription where "referenceId" = $1', [person.id])).rows.map(row => row.plan), [PLAN]);
});

test('a signed-out buyer of a scheduled offer goes to sign-in, which comes back to the same address', async () => {
  const before = sent.length;
  const answer = await buy('/buy/offer%3Aexample-ten-today?utm_source=home');
  assert.equal(answer.status, 303);
  const next = new URL(answer.headers.location, ORIGIN);
  assert.equal(next.pathname, settings.sell.sign_in_path);
  assert.equal(next.searchParams.get('next'), '/buy/offer%3Aexample-ten-today?utm_source=home');
  assert.equal(sent.length, before);
});

test('$10 today and $90 next week, then $100 a month: $10 in Checkout, 7 days to the first renewal, a $10 credit on it once', async () => {
  const person = await signedIn('ten@example.test');
  stripeState.subscription = null;
  const answer = await buy('/buy/offer%3Aexample-ten-today?utm_source=home', person.headers);
  assert.equal(answer.status, 303);
  assert.match(answer.headers.location, /^https:\/\/checkout\.stripe\.test\/c\/pay\/cs_test_schedule/);
  const made = checkouts().at(-1).form;
  assert.equal(made.get('mode'), 'subscription');
  assert.equal(made.get('line_items[0][price]'), PRICE, 'the plan\'s own $100 a month');
  assert.equal(made.get('line_items[0][quantity]'), '1');
  assert.equal(made.get('line_items[1][price_data][unit_amount]'), '1000', '$10 taken at signup');
  assert.equal(made.get('line_items[1][price_data][currency]'), 'usd');
  assert.equal(made.get('line_items[1][price_data][product]'), PRODUCT);
  assert.equal(made.get('line_items[1][price_data][recurring][interval]'), null, 'the charge at signup is one-time');
  assert.equal(made.get('line_items[1][quantity]'), '1');
  assert.equal(made.get('line_items[2][price]'), null);
  assert.equal(made.get('subscription_data[trial_period_days]'), '7', 'the first renewal is next week');
  assert.equal(made.get('payment_method_collection'), 'always');
  assert.equal(made.get('metadata[offer_id]'), TEN_TODAY.offer_id);
  assert.equal(made.get('metadata[utm_source]'), 'home');
  assert.equal(made.get('client_reference_id'), person.id);

  // Stripe says the checkout completed and the $10 was paid: the account holds the plan itself, and the first renewal gets -$10.
  const session = stripeState.sessions.at(-1);
  stripeState.subscription = subscriptionObject({ metadata: { offer_id: TEN_TODAY.offer_id } });
  const completed = { ...session, subscription: 'sub_example_1', customer: 'cus_example_1', payment_status: 'paid', status: 'complete', amount_total: 1000 };
  assert.equal((await event('checkout.session.completed', completed)).status, 200);
  assert.deepEqual(await plans(person.headers), [`${PLAN} trialing`], 'held as the plan, the same as its 7-day offers');
  assert.deepEqual(stripeState.invoiceItems.map(item => [item.customer, item.subscription, item.amount, item.currency, item.metadata[CREDIT_KEY], item.metadata.offer_id]),
    [['cus_example_1', 'sub_example_1', -1000, 'usd', session.id, TEN_TODAY.offer_id]]);
  const createCredit = sent.filter(request => request.method === 'POST' && request.path === '/v1/invoiceitems').at(-1);
  assert.equal(createCredit.headers['idempotency-key'], `${CREDIT_KEY}:${session.id}`);
  // The $100 first renewal less the $10 credit is $90 next week; later renewals have no credit left and are $100.
  assert.equal(10000 + stripeState.invoiceItems.reduce((sum, item) => sum + item.amount, 0), 9000);

  // The same event again: no second credit.
  assert.equal((await event('checkout.session.completed', completed)).status, 200);
  assert.equal(stripeState.invoiceItems.length, 1);

  // After its first invoice consumes the credit, Stripe no longer returns it as pending.
  // Replays may arrive after the provider's idempotency cache has expired; the permanent
  // invoice item, including an invoiced one, is the evidence that money was already credited.
  stripeState.invoiceItems[0].invoice = 'in_first_renewal';
  const afterRenewal = stripeState.invoiceItems.length;
  assert.equal((await event('checkout.session.completed', completed, 'evt_late_replay')).status, 200);
  assert.equal(stripeState.invoiceItems.length, afterRenewal, 'a consumed credit must not be created again');

  // Buying it again while held goes to the success page with no second Checkout.
  const before = checkouts().length;
  assert.equal((await buy('/buy/offer%3Aexample-ten-today', person.headers)).headers.location, '/welcome');
  assert.equal(checkouts().length, before);
});

test('a completed checkout of a 7-day offer, or one not paid, gets no credit', async () => {
  const before = stripeState.invoiceItems.length;
  stripeState.subscription = subscriptionObject({});
  const base = { id: 'cs_test_other', object: 'checkout.session', mode: 'subscription', subscription: 'sub_example_1', customer: 'cus_example_1', status: 'complete', client_reference_id: 'nobody' };
  assert.equal((await event('checkout.session.completed', { ...base, metadata: { offer_id: 'offer:example' }, payment_status: 'no_payment_required' }, 'evt_seven')).status, 200);
  assert.equal((await event('checkout.session.completed', { ...base, id: 'cs_test_unpaid', metadata: { offer_id: TEN_TODAY.offer_id }, payment_status: 'unpaid' }, 'evt_unpaid')).status, 200);
  assert.equal(stripeState.invoiceItems.length, before);
});

test('a credit Stripe refuses refuses the event, so Stripe sends it again, and the retry makes it once', async () => {
  const person = await signedIn('five@example.test');
  stripeState.subscription = null;
  assert.equal((await buy('/buy/offer%3Aexample-five-today', person.headers)).status, 303);
  assert.equal(checkouts().at(-1).form.get('line_items[1][price_data][unit_amount]'), '500');
  stripeState.subscription = subscriptionObject({ customer: 'cus_example_5' });
  const session = stripeState.sessions.at(-1);
  const completed = { ...session, client_reference_id: person.id, subscription: 'sub_example_1', customer: 'cus_example_5', payment_status: 'paid', status: 'complete' };
  stripeState.refuseInvoiceItem = true;
  assert.equal((await event('checkout.session.completed', completed, 'evt_five')).status, 400);
  stripeState.refuseInvoiceItem = false;
  assert.equal((await event('checkout.session.completed', completed, 'evt_five')).status, 200);
  assert.deepEqual(stripeState.invoiceItems.filter(item => item.customer === 'cus_example_5').map(item => item.amount), [-500]);
});

test('a Stripe refusal at Checkout is a 502 that names no key', async () => {
  const person = await signedIn('refused@example.test');
  stripeState.subscription = null;
  stripeState.refuseCheckout = true;
  const answer = await buy('/buy/offer%3Aexample-ten-today', person.headers);
  stripeState.refuseCheckout = false;
  assert.equal(answer.status, 502);
  assert.doesNotMatch(logged.join('\n'), /sk_test_|whsec_/);
});

test('settings refuse a schedule that is not exactly a charge at signup, the first renewal, then the plan price', () => {
  const sell = settings.sell;
  const plan = sell.plans[0];
  const withOffer = (offer, plans = sell.plans) => ({ ...sell, plans, offers: [SEVEN_DAY, offer] });
  assert.doesNotThrow(() => checkSell(withOffer(TEN_TODAY)));
  const schedule = TEN_TODAY.schedule;
  for (const [offer, plans, refusal] of [
    [{ ...TEN_TODAY, schedule: { ...schedule, charges: [schedule.charges[0]] } }, undefined, /two charges/],
    [{ ...TEN_TODAY, schedule: { ...schedule, charges: [{ amount_cents: 1000, days_after_signup: 1 }, schedule.charges[1]] } }, undefined, /at days_after_signup 0/],
    [{ ...TEN_TODAY, schedule: { ...schedule, charges: [{ amount_cents: 10.5, days_after_signup: 0 }, schedule.charges[1]] } }, undefined, /whole number of cents/],
    [{ ...TEN_TODAY, schedule: { ...schedule, charges: [schedule.charges[0], { amount_cents: 9000, days_after_signup: 0 }] } }, undefined, /later whole day/],
    [{ ...TEN_TODAY, trial_days: 14 }, undefined, /trial_days is the day of the second charge/],
    [{ ...TEN_TODAY, schedule: { ...schedule, repeat: { amount_cents: 10000, interval: 'week' } } }, undefined, /a month/],
    [{ ...TEN_TODAY, schedule: { ...schedule, charges: [schedule.charges[0], { amount_cents: 9500, days_after_signup: 7 }] } }, undefined, /add up/],
    [TEN_TODAY, [{ ...plan, amount_cents: 15000 }], /own amount_cents/],
    [TEN_TODAY, [{ ...plan, product_id: undefined }], /product_id/],
    [{ ...TEN_TODAY, payment_method_collection: 'if_required' }, undefined, /payment_method_collection is always/],
    [{ ...TEN_TODAY, schedule: null }, undefined, /two charges/],
    [{ ...SEVEN_DAY }, undefined, /two offers have one offer_id/],
  ]) assert.throws(() => checkSell(withOffer(offer, plans)), refusal);
});

test('the plugin plans list the plan first, so a subscription bought on a schedule is read as the plan itself', () => {
  const listed = plansOf(settings.sell.plans, settings.sell.offers);
  assert.deepEqual(listed.map(row => [row.name, row.priceId]), [[PLAN, PRICE], [`${PLAN}/${TEN_TODAY.offer_id}`, PRICE], [`${PLAN}/${FIVE_TODAY.offer_id}`, PRICE], [`${PLAN}/${OFF_TODAY.offer_id}`, PRICE]]);
  assert.equal(listed.find(row => row.priceId === PRICE).name, PLAN);
  assert.deepEqual(plansOf(settings.sell.plans), [{ name: PLAN, priceId: PRICE }], 'without offers, the plans are as before');
});
