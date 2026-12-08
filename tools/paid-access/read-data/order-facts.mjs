// Fan out a validated payment owner's order receipt into facts, not revenue rows.
// A monthly item follows its subscription; a one-time item follows the payment.
// The normal lifecycle owns state transitions through the opaque order_episode_ref.
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const attributesOf = record => record?.attributes && typeof record.attributes === 'object' ? record.attributes : {};
const purchase = record => ['payment.confirmed', 'subscription.renewed'].includes(record?.event_kind);
const keysOf = value => [value.subscription_id, value.payment_intent_ref, value.provider_object_ref, value.completion_ref].map(text).filter(Boolean);

function linesOf(value) {
  if (!Array.isArray(value) || !value.length) return null;
  const seen = new Set();
  for (const line of value) {
    if (!text(line?.offer_id) || !text(line?.price_option_id) || seen.has(line.offer_id)) return null;
    seen.add(line.offer_id);
  }
  return value;
}

// Old provider-verified line receipts held just the offer and price IDs.
// Use the actual purchased option, including retired options, only when the
// receipt does not already carry its own recurring amount. Unknown is not once.
function lineRecurs(line, offers) {
  if (line.recurring_amount_cents !== undefined && line.recurring_amount_cents !== null) {
    const value = line.recurring_amount_cents;
    return (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      || (typeof value === 'string' && /^\d+$/.test(value))
      ? BigInt(value) > 0n : null;
  }
  const offer = offers.find(row => row?.id === line.offer_id);
  const options = [...(Array.isArray(offer?.price_options) ? offer.price_options : []),
    ...(Array.isArray(offer?.retired_price_options) ? offer.retired_price_options : [])];
  const matches = options.filter(option => option?.id === line.price_option_id);
  if (matches.length !== 1) return null;
  const timing = String(matches[0].payment_timing ?? '').trim().toLowerCase();
  if (['one_time', 'one-time', 'free'].includes(timing)) return false;
  if (['subscription', 'recurring', 'installment'].includes(timing)) return true;
  return null;
}

function factFor(record, line, paidAttributes, eventAttributes = paidAttributes, offers = []) {
  const recurring = lineRecurs(line, offers);
  if (recurring === null || (!recurring && ['subscription.renewed', 'subscription.ended'].includes(record.event_kind))) return null;
  const base = recurring ? text(paidAttributes.subscription_id)
    : text(paidAttributes.payment_intent_ref) ?? text(paidAttributes.provider_object_ref);
  if (!base) return null;
  const item = JSON.stringify([line.offer_id, line.price_option_id]);
  const attributes = {
    ...eventAttributes, ...line,
    // Neither an unverified return nor a cart selection enters this function.
    // The base and buyer come from the validated provider payment record.
    customer_email: paidAttributes.customer_email ?? eventAttributes.customer_email,
    order_episode_ref: `order-item:${JSON.stringify([base, line.offer_id, line.price_option_id])}`,
    order_line_key: item,
  };
  delete attributes.order_lines;
  return { fact_id: `${record.event_id}:item:${item}`, relation: record.event_kind,
    object: line.offer_id, subject: '', attributes };
}

function provenLineBuyer(record, line, paymentEvents) {
  const attributes = attributesOf(record);
  if (purchase(record)) return attributes;
  const refs = new Set(keysOf(attributes));
  const related = paymentEvents.filter(purchase).map(attributesOf)
    .filter(other => keysOf(other).some(ref => refs.has(ref)))
    .filter(other => linesOf(other.order_lines)?.some(item => item.offer_id === line.offer_id && item.price_option_id === line.price_option_id));
  const buyers = [...new Set(related.map(other => text(other.customer_email)?.toLowerCase()).filter(Boolean))];
  if (buyers.length > 1) return null;
  const proven = related.find(other => text(other.customer_email)?.toLowerCase() === buyers[0]);
  return proven ? { ...proven, customer_email: buyers[0] } : attributes;
}

/** null means an ordinary single-offer event; [] means an order event with no safe item-level effect. */
export function orderFactsFor(record, paymentEvents = [], offers = []) {
  const attributes = attributesOf(record);
  if (Object.hasOwn(attributes, 'order_lines')) {
    const lines = linesOf(attributes.order_lines);
    if (!lines) return [];
    return lines.map(line => {
      const proven = provenLineBuyer(record, line, paymentEvents);
      return proven ? factFor(record, line, proven, attributes, offers) : null;
    }).filter(Boolean);
  }
  if (!['payment.refunded', 'subscription.ended'].includes(record?.event_kind)) return null;
  const refs = new Set(keysOf(attributes));
  const related = paymentEvents.filter(purchase).filter(other => keysOf(attributesOf(other)).some(ref => refs.has(ref)))
    .filter(other => Object.hasOwn(attributesOf(other), 'order_lines'));
  if (!related.length) return null;
  const facts = new Map();
  for (const paid of related) {
    const original = attributesOf(paid);
    const lines = linesOf(original.order_lines);
    if (!lines) continue;
    if (record.event_kind === 'payment.refunded') {
      const refunded = Number(attributes.amount_due_today_cents);
      const paidAmount = Number(original.amount_due_today_cents);
      const full = attributes.full_reversal === true || (attributes.full_reversal !== false
        && Number.isSafeInteger(refunded) && paidAmount > 0 && refunded >= paidAmount);
      // A partial refund does not identify which item was returned. Never guess that all were.
      if (!full) continue;
    }
    for (const line of lines) {
      const terminal = record.event_kind === 'payment.refunded' ? { ...attributes, full_reversal: true } : attributes;
      const fact = factFor(record, line, original, terminal, offers);
      if (fact) facts.set(fact.attributes.order_episode_ref, fact);
    }
  }
  return [...facts.values()];
}
