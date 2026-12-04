import test from 'node:test';
import assert from 'node:assert/strict';
import { stripeReadPlan } from '../read-data/stripe-price-and-customer-reads.mjs';

test('the plan reads only customers from Stripe: offers are the pursuit\'s own offer rows', () => {
  const plan = stripeReadPlan();
  assert.deepEqual(plan.map(read => read.id), ['stripe-customers']);
  assert.deepEqual(plan.map(read => read.group), ['customers']);
});

test('each read runs its own list tool under the stripe connection, with an empty input', () => {
  const [customers] = stripeReadPlan();
  assert.deepEqual(customers.run, { tool_id: 'tool:stripe-events-list_customers', input: {} });
  assert.equal(customers.connection, 'stripe');
  assert.deepEqual(customers.items, ['data']);
});

test('the plan is a copy: changing it does not change the next plan', () => {
  stripeReadPlan()[0].run.input.changed = true;
  assert.deepEqual(stripeReadPlan()[0].run.input, {});
});
