import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSignedCommerce } from '../do-work/signed-checkout.mjs';

const accountId = 'bitfield-account-' + 'a'.repeat(64);
const emailProofHash = '1f:' + 'b'.repeat(64);
const identity = { accountId, emailProofHash, email: 'buyer@example.com' };
const quoteReceipt = { attemptId: 'attempt-one', quoteReservationId: 'quote-reserved-attempt-one',
  subject: 'checkout-attempt-attempt-one', policyHash: '1f:' + 'c'.repeat(64), effectsHash: '1f:' + 'd'.repeat(64) };
const eventOf = row => ({ event_id: row.event_id, occurred_at: row.occurred_at,
  facts: row.facts ?? [] });

function fixture() {
  const requests = [], reads = [], identities = [];
  const context = { record: { event_id: 'kept-one', event_kind: 'payment.confirmed',
    occurred_at: '2026-12-05T12:00:00Z', attributes: {},
    facts: [{ object: 'offer-one', attributes: { customer_email: 'BUYER@example.com' } }] },
    paymentEvents: [], quoteReceipt };
  const nativeResult = { receivedFromRust: true };
  const runtime = createSignedCommerce({
    nativeCommerce: { run: async request => { requests.push(request); return nativeResult; } },
    readVerifiedPayment: async eventId => { reads.push(eventId); return context; },
  }, {
    eventOfPaymentEvent: async row => eventOf(row),
    resolveIdentity: async email => { identities.push(email); return identity; },
    defaultLifecycle: async () => ({ source: 'existing-persons-lifecycle' }),
  });
  return { runtime, context, nativeResult, requests, reads, identities };
}

// These are transport/owner-boundary tests. The real Rust suites verify
// cryptographic admission, receipt proof checks and entitlement evaluation.
test('the signed path requires the native owner and preserves guest checkout without inventing an account', async () => {
  assert.throws(() => createSignedCommerce({ signer: { admit() {} }, authority: { listEffects() {} } }),
    { code: 'signed_authority_not_configured' });
  const f = fixture();
  const quote = { offerId: 'offer-one', amountDueTodayCents: 24900n };
  const result = await f.runtime.reserveOrder({ order: { lines: [{ quote, quantity: 2, callerField: 'discard' }] },
    attemptId: 'attempt-one', startedAt: '2026-12-05T12:00:00Z' });
  assert.equal(result, f.nativeResult);
  assert.deepEqual(f.requests[0], { operation: 'reserve_order', input: {
    order: { lines: [{ quote, quantity: 2 }] }, attemptId: 'attempt-one', startedAt: '2026-12-05T12:00:00Z',
  } });
  assert.deepEqual(f.identities, []);
  await f.runtime.reserveQuote({ quote, attemptId: 'attempt-two', startedAt: '2026-12-05T12:01:00Z' });
  assert.deepEqual(f.requests[1].input.order.lines, [{ quote, quantity: 1 }]);
});

test('only the existing verified sign-in can select a member identity for a quote or access', async () => {
  const f = fixture();
  const input = { order: { lines: [] }, attemptId: 'attempt-one', startedAt: '2026-12-05T12:00:00Z' };
  await assert.rejects(f.runtime.reserveOrder({ ...input, verifiedIdentity: { email: 'buyer@example.com' } }), /verify/);
  await assert.rejects(f.runtime.admittedAccessFor({ verifiedIdentity: { email: 'buyer@example.com' }, offers: [] }), /verify/);
  assert.deepEqual(f.requests, []);
  await f.runtime.reserveOrder({ ...input, verifiedIdentity: { email: 'buyer@example.com', email_verified: true } });
  assert.deepEqual(f.requests[0].input.identity, { accountId, emailProofHash });
  assert.equal(Object.hasOwn(f.requests[0].input.identity, 'email'), false);
});

test('payment admission reads the canonical keeper by ID and sends only its validated event and resolved buyer', async () => {
  const f = fixture();
  const result = await f.runtime.admitVerifiedPayment({ eventId: 'kept-one', record: { event_id: 'invented' },
    quoteReceipt: { invented: true }, identity: { accountId: 'invented' } });
  assert.equal(result, f.nativeResult);
  assert.deepEqual(f.reads, ['kept-one']);
  assert.deepEqual(f.identities, ['buyer@example.com']);
  assert.equal(f.requests[0].operation, 'admit_verified_payment');
  assert.deepEqual(f.requests[0].input.event, eventOf(f.context.record));
  assert.equal(f.requests[0].input.receipt, quoteReceipt);
  assert.deepEqual(f.requests[0].input.identity, { accountId, emailProofHash });
  assert.deepEqual(f.requests[0].input.relatedPayments, []);
});

test('a terminal guest event resolves one buyer from related kept payments, and conflicting buyers refuse', async () => {
  const f = fixture();
  f.context.record.event_kind = 'subscription.ended';
  f.context.record.facts = [{ object: 'offer-one', attributes: { subscription_id: 'sub_one' } }];
  f.context.paymentEvents = [{ event_id: 'paid-one', event_kind: 'payment.confirmed',
    attributes: { customer_email: 'buyer@example.com' },
    facts: [{ object: 'offer-one', attributes: { customer_email: 'buyer@example.com', subscription_id: 'sub_one' } }] }];
  await f.runtime.admitVerifiedPayment({ eventId: 'kept-one' });
  assert.equal(f.requests[0].input.relatedPayments[0].event_id, 'paid-one');
  f.context.paymentEvents.push({ event_id: 'paid-conflict', event_kind: 'subscription.renewed',
    attributes: { customer_email: 'different@example.com' }, facts: [] });
  await assert.rejects(f.runtime.admitVerifiedPayment({ eventId: 'kept-one' }), /one buyer/);
  assert.equal(f.requests.length, 1);
});

test('an unallocated partial refund preserves the canonical no-item result without manufacturing a revocation', async () => {
  const f = fixture();
  f.context.record.event_kind = 'payment.refunded';
  f.context.record.facts = [];
  f.context.record.attributes = { full_reversal: false, customer_email: 'buyer@example.com' };
  await f.runtime.admitVerifiedPayment({ eventId: 'kept-one' });
  assert.equal(f.requests[0].input.event.no_item_effect, 'unallocated_partial_refund');
  assert.deepEqual(f.requests[0].input.event.facts, []);
  f.context.record.attributes.full_reversal = true;
  await assert.rejects(f.runtime.admitVerifiedPayment({ eventId: 'kept-one' }), /no validated item facts/);
  f.context.record.event_kind = 'payment.confirmed';
  await assert.rejects(f.runtime.admitVerifiedPayment({ eventId: 'kept-one' }), /no validated item facts/);
  assert.equal(f.requests.length, 1);
});

test('a wrong keeper identity or missing buyer refuses before a native request', async () => {
  const f = fixture();
  await assert.rejects(f.runtime.admitVerifiedPayment({ eventId: 'other-id' }), /requested event/);
  f.context.record.facts = [{ object: 'offer-one', attributes: {} }];
  await assert.rejects(f.runtime.admitVerifiedPayment({ eventId: 'kept-one' }), /one buyer/);
  assert.deepEqual(f.requests, []);
});

test('access comes from Rust with existing offers, lifecycle and manual grants, and native receipt refusals propagate', async () => {
  const f = fixture();
  const offers = [{ id: 'offer-one', access_refs: ['course-one'] }];
  const grants = [{ subject: 'buyer@example.com', object: 'manual-course' }];
  const result = await f.runtime.admittedAccessFor({ verifiedIdentity: { email: 'buyer@example.com', email_verified: true },
    nowMs: 1000, offers, grants });
  assert.equal(result, f.nativeResult);
  assert.deepEqual(f.requests[0], { operation: 'held_access', identity: { accountId, emailProofHash },
    access: { nowMs: 1000, offers, grants, lifecycle: { source: 'existing-persons-lifecycle' },
      manualGrantSubject: 'buyer@example.com', includeEffectGrants: true, requireSubjectScope: true } });
  const refused = Object.assign(new Error('The original authority rejected the receipt.'), { code: 'quote_changed' });
  const runtime = createSignedCommerce({ nativeCommerce: { run: async request => {
    assert.deepEqual(request, { operation: 'authenticate_reservation', receipt: quoteReceipt });
    throw refused;
  } } });
  await assert.rejects(runtime.authenticateReservation(quoteReceipt), error => error === refused);
});
