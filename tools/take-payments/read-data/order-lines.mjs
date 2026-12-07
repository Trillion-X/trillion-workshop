// A provider receipt identifies every selected offer paid for by one payment.
// IDs remain the original compact tuples. Version-two terms add the immutable,
// owner-quoted initial/recurring amounts and quantities without another catalog.
export const ORDER_LINES_KEY = 'order_lines';
export const ORDER_TERMS_KEY = 'order_terms';
const MAX_LINES = 8;
const MAX_METADATA_LENGTH = 500;

const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_.@/-]{0,179}$/.test(value);

export function orderItemsOf(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_LINES) throw new Error('A cart holds between one and eight different offers.');
  const offers = new Set();
  return items.map(item => {
    const { offer_id, price_option_id } = item ?? {};
    if (!id(offer_id) || !id(price_option_id) || offers.has(offer_id)) throw new Error('Choose one price for each different offer.');
    offers.add(offer_id);
    return { offer_id, price_option_id,
      ...(item.quantity === undefined ? {} : { quantity: item.quantity }),
      ...(item.unit_count === undefined ? {} : { unit_count: item.unit_count }),
      ...(item.customer_selected_amount_cents === undefined ? {} : { customer_selected_amount_cents: item.customer_selected_amount_cents }),
    };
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

const whole = (value, minimum = 0) => Number.isSafeInteger(value) && value >= minimum && value <= 99_999_999;

export function writeOrderTerms(lines) {
  const tuples = lines.map(line => [Number(line.amount_due_today_cents), Number(line.recurring_amount_cents), line.quantity ?? 1, line.unit_count ?? 1]);
  if (tuples.some(row => !whole(row[0], 1) || !whole(row[1]) || !whole(row[2], 1) || !whole(row[3], 1))) throw new Error('Each order item needs valid quoted amounts and quantities.');
  const value = JSON.stringify(tuples);
  if (value.length > MAX_METADATA_LENGTH) throw new Error('This order is too long to include in a payment receipt.');
  return value;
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
function settledLegacyOrderOf(session) {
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
  const metadata = invoice?.parent?.subscription_details?.metadata ?? invoice?.subscription_details?.metadata;
  if (!metadata || !Object.hasOwn(metadata, ORDER_LINES_KEY)) return undefined;
  if (metadata.order_currency !== invoice.currency) return null;
  if (invoice.billing_reason === 'subscription_create' && checkedTotalOf(metadata) !== invoice.amount_paid) return null;
  return linesOfReceipt(metadata);
}

const hasVersionedTerms = metadata => Object.hasOwn(metadata, 'order_version') || Object.hasOwn(metadata, ORDER_TERMS_KEY) || Object.hasOwn(metadata, 'order_recurring_cents');

/** A receipt is provider-held evidence, not a value accepted from a buyer's browser. */
export function orderReceiptOf(metadata) {
  if (!metadata || !Object.hasOwn(metadata, ORDER_LINES_KEY)) return undefined;
  try {
    const items = readOrderLines(metadata[ORDER_LINES_KEY]);
    const total = checkedTotalOf(metadata);
    if (total === null || !whole(total) || !/^[a-z]{3}$/.test(metadata.order_currency ?? '')) return null;
    if (items[0].offer_id !== metadata.offer_id || items[0].price_option_id !== metadata.price_option_id) return null;
    if (!hasVersionedTerms(metadata)) return { lines: items, total, recurring: 0, currency: metadata.order_currency, version: 1 };
    if (!whole(total, 1) || !Object.hasOwn(metadata, ORDER_TERMS_KEY)) return null;
    if (metadata.order_version !== '2' || typeof metadata[ORDER_TERMS_KEY] !== 'string' || metadata[ORDER_TERMS_KEY].length > MAX_METADATA_LENGTH) return null;
    const terms = JSON.parse(metadata[ORDER_TERMS_KEY]);
    if (!Array.isArray(terms) || terms.length !== items.length
      || terms.some(row => !Array.isArray(row) || row.length !== 4 || !whole(row[0], 1) || !whole(row[1]) || !whole(row[2], 1) || !whole(row[3], 1))) return null;
    const recurring = terms.reduce((sum, row) => sum + row[1], 0);
    if (terms.reduce((sum, row) => sum + row[0], 0) !== total || String(recurring) !== metadata.order_recurring_cents
      || (recurring > 0 && !['month', 'year'].includes(metadata.cadence))) return null;
    return {
      version: 2, total, recurring, currency: metadata.order_currency,
      lines: items.map((item, index) => ({ ...item,
        amount_due_today_cents: String(terms[index][0]), recurring_amount_cents: String(terms[index][1]),
        quantity: terms[index][2], unit_count: terms[index][3],
      })),
    };
  } catch { return null; }
}

export function settledOrderOf(session, paymentIntent = null) {
  const metadata = session?.metadata;
  if (metadata && Object.hasOwn(metadata, ORDER_LINES_KEY) && !hasVersionedTerms(metadata)) return settledLegacyOrderOf(session);
  const receipt = orderReceiptOf(metadata);
  if (receipt === undefined || receipt === null) return receipt;
  const mode = receipt.recurring > 0 ? 'subscription' : 'payment';
  if (session.mode !== mode || session.payment_status !== 'paid'
    || !/^pi_[A-Za-z0-9_]+$/.test(session.payment_intent ?? paymentIntent ?? '')
    || (mode === 'subscription' && !/^sub_[A-Za-z0-9_]+$/.test(session.subscription ?? ''))
    || receipt.total !== session.amount_total || receipt.currency !== session.currency) return null;
  return receipt.lines;
}

/** Initial invoices fulfill all items; renewal invoices fulfill only their recurring items. */
export function settledInvoiceOrderOf(invoice, paymentIntent) {
  const metadata = invoice?.parent?.subscription_details?.metadata ?? invoice?.subscription_details?.metadata;
  if (metadata && Object.hasOwn(metadata, ORDER_LINES_KEY) && !hasVersionedTerms(metadata)) return invoicedOrderOf(invoice);
  const receipt = orderReceiptOf(metadata);
  if (receipt === undefined || receipt === null) return receipt;
  if (receipt.version !== 2 || receipt.recurring <= 0 || !/^pi_[A-Za-z0-9_]+$/.test(paymentIntent ?? '') || !subscriptionOfInvoice(invoice)) return null;
  const initial = invoice.billing_reason === 'subscription_create';
  if (!initial && invoice.billing_reason !== 'subscription_cycle') return null;
  if (invoice.status !== 'paid' || invoice.amount_paid !== (initial ? receipt.total : receipt.recurring) || invoice.currency !== receipt.currency) return null;
  return receipt.lines.filter(line => initial || Number(line.recurring_amount_cents) > 0)
    .map(line => initial ? line : { ...line, amount_due_today_cents: line.recurring_amount_cents });
}

/** Both documented invoice shapes name the same provider subscription owner. */
export function subscriptionOfInvoice(invoice) {
  const value = invoice?.parent?.subscription_details?.subscription ?? invoice?.subscription;
  const id = typeof value === 'string' ? value : value?.id;
  return /^sub_[A-Za-z0-9_]+$/.test(id ?? '') ? id : null;
}

/** A subscription ending cannot end a lifetime item bought on its initial invoice. */
export function endedSubscriptionOrderOf(subscription) {
  const receipt = orderReceiptOf(subscription?.metadata);
  if (receipt === undefined || receipt === null) return receipt;
  // Legacy receipts do not identify recurring lines; the existing effects owner
  // derives them from the exact historical purchased options and related payment.
  return receipt.version === 2 ? receipt.lines.filter(line => Number(line.recurring_amount_cents) > 0) : undefined;
}

