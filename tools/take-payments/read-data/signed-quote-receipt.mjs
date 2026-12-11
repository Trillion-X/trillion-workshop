// Provider transport for the original authority's receipt. Parsing is not proof
// verification: fulfillment re-reads the admitted effects through signed-checkout.
export const SIGNED_QUOTE_METADATA_KEYS = ['quote_reservation_id', 'policy_hash', 'quote_effects_hash', 'quote_subject'];
const hash = value => typeof value === 'string' && /^1f:[0-9a-f]{64}$/.test(value);

export function signedQuoteReceiptOf(metadata) {
  if (!metadata || !SIGNED_QUOTE_METADATA_KEYS.some(key => Object.hasOwn(metadata, key))) return undefined;
  const attemptId = metadata.checkout_attempt_id;
  const subject = metadata.quote_subject;
  if (typeof attemptId !== 'string' || !/^[A-Za-z0-9_-]{12,96}$/.test(attemptId)
    || metadata.quote_reservation_id !== `quote-reserved-${attemptId}`
    || !hash(metadata.policy_hash) || !hash(metadata.quote_effects_hash)
    || !(subject === `checkout-attempt-${attemptId}` || typeof subject === 'string' && /^bitfield-account-[0-9a-f]{64}$/.test(subject))) return null;
  return { attemptId, quoteReservationId: metadata.quote_reservation_id, policyHash: metadata.policy_hash,
    effectsHash: metadata.quote_effects_hash, subject };
}

export function signedQuoteMetadataOf(receipt) {
  const metadata = { checkout_attempt_id: receipt?.attemptId, quote_reservation_id: receipt?.quoteReservationId,
    policy_hash: receipt?.policyHash, quote_effects_hash: receipt?.effectsHash, quote_subject: receipt?.subject };
  if (!signedQuoteReceiptOf(metadata)) throw new Error('The admitted quote receipt cannot be transported to checkout.');
  return metadata;
}

/** Keep only the provider-held quote fields, including malformed ones for fail-closed decoding. */
export function quoteMetadataFrom(metadata) {
  if (!metadata || !SIGNED_QUOTE_METADATA_KEYS.some(key => Object.hasOwn(metadata, key))) return undefined;
  return Object.fromEntries(['checkout_attempt_id', ...SIGNED_QUOTE_METADATA_KEYS].map(key => [key, metadata[key]]));
}
