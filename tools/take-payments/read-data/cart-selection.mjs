// Browser cart state contains selections only. The payment owner reads current
// offers and quotes every amount again; no browser price becomes billing truth.
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_.@/-]{0,179}$/.test(value);
export const CART_STORAGE_KEY = 'checkout-cart:selections:v1';
export function cartSelectionOf(value) {
  if (!id(value?.offer_id) || !id(value?.price_option_id)) return null;
  const result = { offer_id: value.offer_id, price_option_id: value.price_option_id };
  for (const field of ['quantity', 'unit_count', 'customer_selected_amount_cents']) {
    if (value[field] === undefined) continue;
    if (!Number.isSafeInteger(value[field]) || value[field] < (field === 'customer_selected_amount_cents' ? 0 : 1)) return null;
    result[field] = value[field];
  }
  return result;
}
export function cartSelectionsFrom(value) {
  if (!Array.isArray(value) || value.length > 8) return [];
  const selected = new Map();
  for (const raw of value) {
    const item = cartSelectionOf(raw);
    if (item) selected.set(item.offer_id, item);
  }
  return [...selected.values()];
}
export function addCartSelection(items, raw) {
  const item = cartSelectionOf(raw);
  if (!item) throw new Error('Choose an available offer and price before adding it.');
  const found = items.findIndex(existing => existing.offer_id === item.offer_id);
  if (found >= 0) return items.map((existing, index) => index === found ? { ...(existing.price_option_id === item.price_option_id ? existing : {}), ...item } : existing);
  if (items.length >= 8) throw new Error('Your cart already has eight different offers.');
  return [...items, item];
}
export function applyCartRecommendation(items, recommendation) {
  if (!['add', 'swap'].includes(recommendation?.action)) throw new Error('This recommendation has no cart action.');
  const remove = new Set(recommendation.action === 'swap' ? recommendation.replacesOfferIds ?? [] : []);
  return addCartSelection(items.filter(item => !remove.has(item.offer_id)), recommendation.selection);
}

/** Stable equality for restored and live selections regardless of object key order. */
export const cartSelectionKey = value => JSON.stringify(cartSelectionOf(value));

/** A presentation check against the published choice; the original quote owner validates it again. */
export function cartAmountAllowed(policy, amount) {
  return !!policy && Number.isSafeInteger(amount) && amount >= 0
    && (amount >= policy.min_cents || amount === 0 && policy.allow_free !== false)
    && (policy.max_cents == null || amount <= policy.max_cents)
    && (policy.allow_custom === true || policy.suggested_cents.includes(amount));
}

/** A plan change takes the server's declared default, retaining only still-valid choices. */
export function cartSelectionForOption(current, option) {
  const next = cartSelectionOf(option?.selection);
  if (!next || next.offer_id !== current.offer_id) throw new Error('Choose an available payment option.');
  if (cartAmountAllowed(option.amountChoice, current.customer_selected_amount_cents)) {
    next.customer_selected_amount_cents = current.customer_selected_amount_cents;
  }
  const range = option.quantityRange;
  if (range && Number.isSafeInteger(current.quantity) && current.quantity >= range.minimum && current.quantity <= range.maximum) {
    next.quantity = current.quantity;
  }
  return next;
}

/** A refused quote needs a fresh attempt; a provider/network retry keeps its original attempt. */
export function cartAttemptFor(current, key, { code, makeId, now } = {}) {
  if (current?.key === key && !['quote_changed', 'checkout_attempt_expired'].includes(code)) return current;
  return { key, checkoutAttemptId: (makeId ?? (() => crypto.randomUUID()))(), checkoutStartedAt: (now ?? (() => new Date()))().toISOString() };
}
