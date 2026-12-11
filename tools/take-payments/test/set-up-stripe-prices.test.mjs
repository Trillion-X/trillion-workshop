// tool:set-up-stripe-prices runs setUpStripePrices: one Stripe price per priced option of the offers in the request, found
// by its lookup key (the option id). Without apply nothing is written; with apply a missing price is made on the offer's
// product, and the answer carries the ids to keep on each option.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setUpStripePrices } from '../do-work/take-payments.mjs';

const row = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'))
  .records.map(record => record.payload).find(payload => payload.id === 'tool:set-up-stripe-prices');
const offers = [{ kind: 'commercial-offer', id: 'offer:box', label: 'Bread box', price_options: [{ id: 'price:box:monthly', label: 'Monthly', amount_cents: 1200, currency: 'usd', payment_timing: 'subscription', interval: 'month' }] }];

/** A stand-in Stripe: answers by method and path, and records every request. */
function stripe(prices = []) {
  const sent = [];
  const send = async request => {
    sent.push(request);
    const url = String(request.url ?? request.path ?? '');
    const method = (request.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.includes('/v1/prices')) return { object: 'list', data: prices };
    if (method === 'POST' && url.includes('/v1/products')) return { id: 'prod_made', object: 'product' };
    if (method === 'POST' && url.includes('/v1/prices')) return { id: 'price_made', object: 'price', product: 'prod_made', unit_amount: 1200, currency: 'usd', recurring: { interval: 'month' } };
    return {};
  };
  return { sent, send };
}

test('the row runs setUpStripePrices and asks for owner and offers, with apply and one key source (secret_name or seller_connection, as tool:set-up-stripe-payment-links)', () => {
  assert.ok(row, 'tool:set-up-stripe-prices is a row');
  assert.ok(row.invoke.run.includes('setUpStripePrices'));
  assert.deepEqual(row.input_schema.required, ['owner', 'offers']);
  assert.deepEqual(Object.keys(row.input_schema.properties), ['owner', 'offers', 'apply', 'secret_name', 'seller_connection']);
  assert.equal(row.result_selector, '$.result');
});

test('without apply nothing is written: each option says it would be made', async () => {
  const { sent, send } = stripe();
  const answer = await setUpStripePrices({ owner: 'shop', offers }, { send });
  assert.deepEqual(answer.prices, [{ offer_id: 'offer:box', price_option_id: 'price:box:monthly', amount_cents: 1200, interval: 'month', held: false }]);
  assert.ok(sent.every(request => (request.method ?? 'GET').toUpperCase() === 'GET'), 'a dry run only reads');
});

test('with apply a missing price is made and its ids come back to keep on the option', async () => {
  const { sent, send } = stripe();
  const answer = await setUpStripePrices({ owner: 'shop', offers, apply: true }, { send });
  assert.equal(answer.prices[0].provider_price_ref, 'price_made');
  assert.equal(answer.prices[0].provider_product_ref, 'prod_made');
  assert.ok(sent.some(request => (request.method ?? '').toUpperCase() === 'POST'));
});

test('a price Stripe already holds at the same amount is found, not made again', async () => {
  const { sent, send } = stripe([{ id: 'price_kept', product: 'prod_kept', unit_amount: 1200, currency: 'usd', recurring: { interval: 'month' } }]);
  const answer = await setUpStripePrices({ owner: 'shop', offers, apply: true }, { send });
  assert.deepEqual([answer.prices[0].provider_price_ref, answer.prices[0].held], ['price_kept', true]);
  assert.ok(sent.every(request => (request.method ?? 'GET').toUpperCase() === 'GET'));
});

test('a call that names no Stripe key is refused before anything is sent', async () => {
  await assert.rejects(setUpStripePrices({ owner: 'shop', offers }, {}), /No Stripe key was named/);
});
