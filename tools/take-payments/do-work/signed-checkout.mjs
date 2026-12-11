// Connect the existing quote, verified-payment and account-identity owners to
// the original Rust authority. This file only reads owners and transports data.
// Rust creates and signs facts, authenticates receipts and computes held access.
// This public re-export lets the ordinary copy owner discover the native owner.
export { bindNativeCommerceProcess } from '../../signed-event-effects/do-work/native-commerce-client.mjs';
const text = value => typeof value === 'string' && value.trim() ? value.trim() : '';

async function paymentEventOf(record, related, offers) {
  return (await import('../../paid-access/read-data/payment-effects.mjs')).eventOfPaymentEvent(record, related, offers);
}
async function identityOf(email, sender) {
  const { resolveAccountIdentity } = await import('../../account-identity/do-work/resolve-account-identity.ts');
  const { readMaterializedRoleValue } = await import('../../account-identity/read-data/account-identity-materialization.ts');
  const resolved = await resolveAccountIdentity({ email }, undefined, sender);
  return {
    accountId: readMaterializedRoleValue(resolved, 'identity.subject'),
    email: readMaterializedRoleValue(resolved, 'identity.input.normalized'),
    emailProofHash: readMaterializedRoleValue(resolved, 'identity.proof.email'),
  };
}
async function lifecycleDefault() {
  return (await import('../../paid-access/read-data/take-payments-events.json', { with: { type: 'json' } })).default.lifecycle;
}
function verifiedEmail(identity) {
  if (identity?.email_verified !== true || !text(identity.email)) {
    throw new Error('The current sign-in owner must verify the member email before access is read.');
  }
  return identity.email;
}
function nativeIdentity(identity) {
  return { accountId: identity.accountId, emailProofHash: identity.emailProofHash };
}

export function createSignedCommerce({ nativeCommerce, accountBindingSender, readVerifiedPayment }, dependencies = {}) {
  if (typeof nativeCommerce?.run !== 'function') {
    throw Object.assign(new Error('Bind the original Rust commerce owner before selecting signed checkout.'),
      { code: 'signed_authority_not_configured' });
  }
  const paymentEvent = dependencies.eventOfPaymentEvent ?? paymentEventOf;
  const resolve = dependencies.resolveIdentity ?? (email => identityOf(email, accountBindingSender));
  const defaultLifecycle = dependencies.defaultLifecycle ?? lifecycleDefault;
  async function resolveIdentity(email) {
    const identity = await resolve(email);
    if (!text(identity?.accountId) || !text(identity?.emailProofHash) || !text(identity?.email)) {
      throw new Error('The original identity owner did not resolve an established account subject.');
    }
    return identity;
  }
  async function reserve({ order, attemptId, startedAt, verifiedIdentity }) {
    const identity = verifiedIdentity ? nativeIdentity(await resolveIdentity(verifiedEmail(verifiedIdentity))) : undefined;
    return nativeCommerce.run({ operation: 'reserve_order', input: {
      order: { lines: (order?.lines ?? []).map(({ quote, quantity }) => ({ quote, ...(quantity === undefined ? {} : { quantity }) })) },
      attemptId, startedAt, ...(identity ? { identity } : {}),
    } });
  }
  return Object.freeze({
    reserveOrder: reserve,
    reserveQuote({ quote, attemptId, startedAt, verifiedIdentity }) {
      return reserve({ order: { lines: [{ quote, quantity: 1 }] }, attemptId, startedAt, verifiedIdentity });
    },
    authenticateReservation(receipt) {
      return nativeCommerce.run({ operation: 'authenticate_reservation', receipt });
    },
    async admitVerifiedPayment({ eventId }) {
      if (typeof readVerifiedPayment !== 'function') throw new Error('The canonical verified-payment reader is not bound.');
      // The caller supplies only an ID. Kept signature-checked payment rows and
      // the provider-kept quote receipt come from the established server owner.
      const context = await readVerifiedPayment(eventId);
      if (context?.record?.event_id !== eventId) throw new Error('The verified-payment owner did not return the requested event.');
      let event = await paymentEvent(context.record, context.paymentEvents ?? [], context.offers ?? []);
      if (!Array.isArray(event?.facts)) throw new Error('The verified payment has no validated item facts to admit.');
      let buyers = event.facts.map(fact => fact.attributes?.customer_email);
      const paidRows = (context.paymentEvents ?? []).filter(row => ['payment.confirmed', 'subscription.renewed'].includes(row.event_kind));
      if (['subscription.ended', 'payment.refunded'].includes(context.record.event_kind)) {
        buyers.push(...paidRows.map(row => row.attributes?.customer_email));
      }
      if (!event.facts.length) {
        // This flag is written by the signature-checked provider mapper. It
        // explicitly means a partial reversal; the canonical item owner chose
        // no revocation because the provider did not name the returned item.
        if (context.record.event_kind !== 'payment.refunded' || context.record.attributes?.full_reversal !== false) {
          throw new Error('The verified payment has no validated item facts to admit.');
        }
        event = { ...event, no_item_effect: 'unallocated_partial_refund' };
        buyers = [context.record.attributes.customer_email, ...paidRows.map(row => row.attributes?.customer_email)];
      }
      const emails = [...new Set(buyers.map(email => text(email).toLowerCase()).filter(Boolean))];
      if (emails.length !== 1) throw new Error('The payment owner must resolve one buyer for these item facts.');
      const identity = nativeIdentity(await resolveIdentity(emails[0]));
      return nativeCommerce.run({ operation: 'admit_verified_payment', input: {
        event, receipt: context.quoteReceipt, identity,
        relatedPayments: (await Promise.all(paidRows.map(row => paymentEvent(row, context.paymentEvents ?? [], context.offers ?? [])))).filter(Boolean),
      } });
    },
    async admittedAccessFor({ verifiedIdentity, nowMs, offers, grants = [], lifecycle }) {
      const identity = await resolveIdentity(verifiedEmail(verifiedIdentity));
      // These are the existing person's offer/lifecycle/manual-grant records,
      // not a second catalog. Rust reads the actual admitted effects itself.
      return nativeCommerce.run({ operation: 'held_access', identity: nativeIdentity(identity), access: {
        nowMs, offers, grants, lifecycle: lifecycle ?? await defaultLifecycle(),
        manualGrantSubject: identity.email, includeEffectGrants: true, requireSubjectScope: true,
      } });
    },
  });
}
