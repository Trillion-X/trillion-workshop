// A provider receipt identifies the one-time items paid for by its single payment.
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

export function settledOrderOf(session) {
  const metadata = session?.metadata;
  if (!metadata || !Object.hasOwn(metadata, ORDER_LINES_KEY)) return undefined;
  if (session.mode !== 'payment' || session.payment_status !== 'paid' || !/^pi_[A-Za-z0-9_]+$/.test(session.payment_intent ?? '')) return null;
  const expected = Number(metadata.validated_amount_cents);
  if (!Number.isSafeInteger(expected) || expected <= 0 || expected !== session.amount_total || metadata.order_currency !== session.currency) return null;
  try {
    const lines = readOrderLines(metadata[ORDER_LINES_KEY]);
    if (lines[0].offer_id !== metadata.offer_id || lines[0].price_option_id !== metadata.price_option_id) return null;
    return lines;
  } catch {
    return null;
  }
}
