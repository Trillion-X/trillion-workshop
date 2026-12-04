// tools/take-payments/read-data/cart-quote.ts
//
// PURPOSE
//   A cart: one to eight items, each an offer and one of its price options, paid in ONE hosted checkout. Each item is priced
//   by the one quote of a single price (checkout-quote.ts, quoteAnOption and the quotes built on it); this file only checks
//   that the items can share one checkout and adds them up. There is no second way to price anything here.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: items and quotes in, items and totals out; nothing is fetched, kept or sent.
//   2. One checkout is either a payment (every item taken once) or a subscription (the repeating items, with any one-time
//      items on its first invoice). The provider bills one subscription on one interval after one trial, so every repeating
//      item repeats on the same interval and starts after the same trial (none, or the same number of days; the one-time
//      items are taken today either way), and one checkout is paid in one currency. A cart that cannot be one checkout is
//      refused by name.
//   3. A cart of one item is exactly the single checkout of that item: none of the rules below that exist only because items
//      share a checkout apply to it (an installment count, a per-unit count stay the single checkout's own).
//   4. Each offer is in a cart once: one price for each different offer.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import type { CheckoutOffer } from '../../funnels-and-offers/read-data/read-offers.ts';
import type { CheckoutCodeAdjustment } from './read-code-adjustments.ts';
import type { OptionQuote, PriceRequest } from './checkout-quote.ts';

/** One item of a cart: an offer, one of its price options and, for a price the buyer picks, the amount they picked. */
export type CartItem = { offerId: string; priceOptionId: string; customerSelectedAmountCents?: number };

/** What a cart takes: the one checkout's mode, its one currency, what is due today and what repeats on its one interval. */
export type CartTotals = {
  currency: string;
  paymentMode: 'payment' | 'subscription';
  /** The interval every repeating item repeats on; null when nothing repeats. */
  interval: string | null;
  /** The days every repeating item waits before its first charge; 0 when none waits. */
  trialDays: number;
  amountDueTodayCents: bigint;
  recurringAmountCents: bigint;
};

const MAX_ITEMS = 8;
// The provider holds a checkout's metadata values to 500 characters and a whole total to eight digits of cents.
const MAX_TOTAL_CENTS = 99_999_999n;
const ID = /^[A-Za-z0-9][A-Za-z0-9:_.@/-]{0,179}$/;

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** A picked amount as whole cents, from a number or the digits a form posts; undefined when none was picked. */
function pickedCents(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const cents = typeof value === 'string' && /^\d{1,12}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isSafeInteger(cents) || (cents as number) < 0) throw new Error('A picked amount is a whole number of cents.');
  return cents as number;
}

/** The cart's items, checked: one to eight, each naming an offer and one of its prices, each offer once. */
export function cartItemsOf(items: unknown): CartItem[] {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS) {
    throw new Error(`A cart holds between one and ${MAX_ITEMS} items.`);
  }
  const offers = new Set<string>();
  return items.map((item) => {
    const offerId = record(item) && typeof item.offerId === 'string' ? item.offerId.trim() : '';
    const priceOptionId = record(item) && typeof item.priceOptionId === 'string' ? item.priceOptionId.trim() : '';
    if (!ID.test(offerId) || !ID.test(priceOptionId)) throw new Error('Each cart item names an offer and one of its prices.');
    if (offers.has(offerId)) throw new Error('A cart holds each offer once: choose one price for each different offer.');
    offers.add(offerId);
    const cents = pickedCents((item as Record<string, unknown>).customerSelectedAmountCents);
    return { offerId, priceOptionId, ...(cents === undefined ? {} : { customerSelectedAmountCents: cents }) };
  });
}

const repeats = (quote: OptionQuote) => quote.paymentMode === 'subscription' || quote.paymentMode === 'installment';

/** Refuse an item that cannot share a checkout with other items, by what it is. */
function assertShareable(quote: OptionQuote) {
  const name = quote.offerLabel;
  if (quote.paymentMode === 'free') throw new Error(`${name} takes no money, so it is not bought in a cart with other items.`);
  if (quote.paymentMode === 'installment') throw new Error(`${name} is paid in installments, so it is bought on its own.`);
  if (quote.unitCount > 1 || quote.chargeDimensions) throw new Error(`${name} is priced per unit, so it is bought on its own.`);
  if (quote.paymentMode === 'one_time') {
    const charges = quote.schedule?.charges ?? [];
    if (quote.schedule?.repeat || charges.length !== 1 || charges[0].daysAfterSignup !== 0 || charges[0].amountCents !== quote.amountDueTodayCents) {
      throw new Error(`${name} is not paid in full today, so it is bought on its own.`);
    }
  }
}

/** Whether the quotes can be one checkout, and what that checkout takes (see invariants 2 and 3). */
export function combineCartQuotes(quotes: readonly OptionQuote[]): CartTotals {
  if (quotes.length === 0) throw new Error('A cart needs at least one item.');
  const [first] = quotes;
  const currencies = [...new Set(quotes.map((quote) => quote.currency))];
  if (currencies.length > 1) throw new Error(`A cart is paid in one currency: ${currencies.join(' and ')} cannot share a checkout.`);
  if (quotes.length > 1) quotes.forEach(assertShareable);
  const intervals = [...new Set(quotes.filter(repeats).map((quote) => quote.cadence))];
  if (intervals.length > 1) {
    throw new Error(`Every repeating item in one checkout repeats on one interval: ${intervals.join(' and ')} cannot share a checkout.`);
  }
  const trials = [...new Set(quotes.filter(repeats).map((quote) => quote.trialDays))];
  if (trials.length > 1) {
    throw new Error(`Every repeating item in one checkout starts after the same trial: ${trials.map((days) => `${days} days`).join(' and ')} cannot share a checkout.`);
  }
  const onceCodes = quotes.filter((quote) => repeats(quote) && quote.appliedAdjustment?.duration === 'once');
  if (onceCodes.length > 1) throw new Error('A code that takes money off the first invoice applies to one item of a cart.');
  const amountDueTodayCents = quotes.reduce((sum, quote) => sum + quote.amountDueTodayCents, 0n);
  if (amountDueTodayCents > MAX_TOTAL_CENTS) throw new Error('This cart exceeds the checkout amount limit.');
  return {
    currency: first.currency,
    paymentMode: intervals.length > 0 ? 'subscription' : 'payment',
    interval: intervals[0] ?? null,
    trialDays: trials[0] ?? 0,
    amountDueTodayCents,
    recurringAmountCents: quotes.reduce((sum, quote) => sum + quote.recurringAmountCents, 0n),
  };
}

/** The fields of a cart request every item's quote shares: its attempt, its code, the buyer's agreement and identity. */
const SHARED_FIELDS = ['checkoutAttemptId', 'checkoutStartedAt', 'checkoutCode', 'consent', 'customer'] as const;

/**
 * Price every item of a cart with `quoteOne` (the single checkout's quote, with or without its attempt and agreement) and
 * check they can be one checkout. The item's request is the cart request's shared fields and the item's own.
 */
export function quoteACart<Q extends OptionQuote, R extends PriceRequest>(
  offers: readonly CheckoutOffer[],
  input: Record<string, unknown>,
  adjustments: readonly CheckoutCodeAdjustment[],
  quoteOne: (offers: readonly CheckoutOffer[], request: R, adjustments: readonly CheckoutCodeAdjustment[]) => Q,
) {
  const items = cartItemsOf(input.items);
  const shared = Object.fromEntries(SHARED_FIELDS.filter((field) => input[field] !== undefined).map((field) => [field, input[field]]));
  const quotes = items.map((item) => quoteOne(offers, { ...shared, ...item } as unknown as R, adjustments));
  return { items, quotes, totals: combineCartQuotes(quotes) };
}
