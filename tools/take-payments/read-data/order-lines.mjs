// A provider receipt names every item one payment paid for: the items of a cart (one-time, or repeating on one interval with
// one-time items on its first invoice), written into the checkout's metadata and read back from the paid events.
export const ORDER_LINES_KEY = 'order_lines';
const MAX_LINES = 8;
const MAX_METADATA_LENGTH = 500;

const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_.@/-]{0,179}$/.test(value);

export function orderItemsOf(items) {
  if (!Array.isArray(items) || items.length < 2 || items.length > MAX_LINES) throw new Error('An order requires between two and eight items.');
  const offers = new Set();
  return items.map(item => {
    const { offer_id, price_option_id } = item ?? {};
    if (!id(offer_id) || !id(price_option_id) || offers.has(offer_id)) throw new Error('Choose one price for each different offer.');
    offers.add(offer_id);
    return { offer_id, price_option_id };
  });
}

export function writeOrderLines(items) {
  const value = JSON.stringify(orderItemsOf(items).map(({ offer_id, price_option_id }) => [offer_id, price_option_id]));
  if (value.length > MAX_METADATA_LENGTH) throw new Error('This order is too long to include in a payment receipt.');
  return value;
}

export function readOrderLines(value) {
  if (typeof value !== 'string' || value.length > MAX_METADATA_LENGTH) throw new Error('The payment receipt cannot name its order items.');
  const tuple = JSON.parse(value);
  if (!Array.isArray(tuple) || tuple.some(line => !Array.isArray(line) || line.length !== 2)) throw new Error('The payment receipt cannot name its order items.');
  return orderItemsOf(tuple.map(([offer_id, price_option_id]) => ({ offer_id, price_option_id })));
}

/** The lines a receipt's metadata names, when its first line is the offer and price the metadata names; null otherwise. */
function linesOfReceipt(metadata) {
  try {
    const lines = readOrderLines(metadata[ORDER_LINES_KEY]);
    if (lines[0].offer_id !== metadata.offer_id || lines[0].price_option_id !== metadata.price_option_id) return null;
    return lines;
  } catch {
    return null;
  }
}

/** The exact total a receipt's metadata says was checked before it was sent: 0 when it names none (a cart whose repeating
 *  items all start after a trial and that holds nothing taken today), null when what it names is not a total. */
function checkedTotalOf(metadata) {
  if (metadata.validated_amount_cents === undefined) return 0;
  const expected = Number(metadata.validated_amount_cents);
  return Number.isSafeInteger(expected) && expected > 0 ? expected : null;
}

/**
 * The lines a completed checkout paid for: undefined when it names no order, null when it names one it did not pay exactly.
 * A one-time order is paid by its PaymentIntent; an order that repeats is paid by the subscription its checkout made (the
 * first invoice's PaymentIntent names that payment's row, see map-webhook-event.mjs).
 */
export function settledOrderOf(session) {
  const metadata = session?.metadata;
  if (!metadata || !Object.hasOwn(metadata, ORDER_LINES_KEY)) return undefined;
  const paidBy = session.mode === 'payment' ? /^pi_[A-Za-z0-9_]+$/.test(session.payment_intent ?? '')
    : session.mode === 'subscription' && /^sub_[A-Za-z0-9_]+$/.test(session.subscription ?? '');
  const expected = checkedTotalOf(metadata);
  if (!paidBy || expected === null || expected !== session.amount_total || metadata.order_currency !== session.currency) return null;
  // Money taken today is paid; a subscription cart that takes nothing today (every item after its trial) owes nothing yet.
  if (session.payment_status !== (expected > 0 ? 'paid' : 'no_payment_required') || (expected === 0 && session.mode !== 'subscription')) return null;
  return linesOfReceipt(metadata);
}

/**
 * The lines a paid invoice of an order that repeats names, from the metadata its subscription carries (the checkout copies
 * its own there): undefined when it names no order, null when the receipt is not its own. The first invoice is the order's
 * payment, so it must be the exact checked total; a later invoice repeats only the repeating lines and names the same order.
 */
export function invoicedOrderOf(invoice) {
  const metadata = invoice?.parent?.subscription_details?.metadata;
  if (!metadata || !Object.hasOwn(metadata, ORDER_LINES_KEY)) return undefined;
  if (metadata.order_currency !== invoice.currency) return null;
  if (invoice.billing_reason === 'subscription_create' && checkedTotalOf(metadata) !== invoice.amount_paid) return null;
  return linesOfReceipt(metadata);
}
