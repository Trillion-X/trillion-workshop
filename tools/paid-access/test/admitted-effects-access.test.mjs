import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heldAccess, heldAccessFromEffects } from '../read-data/who-holds-access.mjs';

const subject = `bitfield-account-${'a'.repeat(64)}`;
const now = Date.parse('2026-12-05T12:00:00Z');
const offer = { id: 'one', access_refs: ['core', 'time-limited'], price_options: [{ id: 'monthly', amount_cents: 24900, payment_timing: 'recurring', access_lasts_days: { 'time-limited': 1 } }] };
const effect = { effect_id: 'paid', kind: 'payment.confirmed', subject, object: 'one',
  material: { offer_id: 'one', price_option_id: 'monthly', subscription_id: 'sub_1', payment_status: 'paid', occurred_at: '2026-12-03T12:00:00Z' } };

test('admitted effects use the existing expiry clock and manual grants of the same verified account', () => {
  const answer = heldAccessFromEffects({ subject, nowMs: now, offers: [offer], effects: [effect],
    manualGrantSubject: 'buyer@example.com', includeEffectGrants: true,
    grants: [{ kind: 'license_access', subject: 'buyer@example.com', object: 'manual', material: { grant_ref: 'manual-one' } },
      { kind: 'license_access', subject: 'another@example.com', object: 'wrong', material: { grant_ref: 'manual-other' } }] });
  assert.deepEqual(answer.held_access_refs, ['core', 'manual']);
});

test('an admitted revocation ends its original grant and another subject is refused', () => {
  const grant = { kind: 'license_access', subject, object: 'manual', material: { grant_ref: 'g' } };
  const revoke = { kind: 'revoke', subject, object: 'manual', material: { revokes_grant_ref: 'g' } };
  assert.deepEqual(heldAccessFromEffects({ subject, nowMs: now, effects: [grant, revoke], includeEffectGrants: true }).held_access_refs, []);
  assert.throws(() => heldAccessFromEffects({ subject, nowMs: now, effects: [{ ...grant, subject: 'another' }] }), /resolved buyer/);
});

test('the prior payment path still correlates a cancellation that only knows the subscription', () => {
  const events = [
    { event_id: 'paid', event_kind: 'payment.confirmed', occurred_at: '2026-12-03T12:00:00Z', attributes: {
      offer_id: 'one', price_option_id: 'monthly', provider_event_id: 'evt_paid', customer_email: 'buyer@example.com',
      provider_object_ref: 'pi_1', subscription_id: 'sub_1', payment_status: 'paid' } },
    { event_id: 'ended', event_kind: 'subscription.ended', occurred_at: '2026-12-04T12:00:00Z', attributes: {
      provider_event_id: 'evt_ended', provider_object_ref: 'sub_1', subscription_id: 'sub_1' } },
  ];
  assert.deepEqual(heldAccess({ subject: 'buyer@example.com', emailVerified: true, nowMs: now, offers: [offer], paymentEvents: events }).held_access_refs, []);
});
