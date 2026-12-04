// tools/funnels-and-offers/read-data/cart.mjs
//
// PURPOSE
//   What a cart page shows before the buyer goes to pay: the lines of what they picked, the choices that change it, and what
//   it all takes (due today, and what repeats on its one interval), read from the person's offer rows.
//
//   readACart({ offers, items, held_offers?, held_access_refs?, suggestions? })
//     -> { lines, choices, totals, refused }
//
//   items      [{ offerId, priceOptionId, customerSelectedAmountCents? }], what was picked: the same items the cart checkout
//              (tools/take-payments startAStripeCartCheckout) is started with.
//   lines      one per item: { offer_id, price_option_id, label, option_label, cadence, amount_due_today_cents, repeats, without }
//              (`repeats` { interval, amount_cents } or null; `without` the items with this line taken out).
//   choices    the offers the picked offers lead to at the moment "in-cart" (next-offers.mjs), each
//              { in_cart, relation, from_offer_id, offer_id, price_option_id, label, option_label, cadence,
//                amount_due_today_cents, repeats, replaces, items, totals }: `items` is the cart once the choice is taken,
//              `replaces` the line a swap takes out (null for an add).
//   totals     { currency, payment_mode, interval, trial_days, amount_due_today_cents, recurring_amount_cents }, null when refused.
//   refused    why these items cannot be one checkout (an offer not for sale, two intervals, ...), else null. An empty
//              cart is not refused: it has no lines, no choices and no totals.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Whether a choice swaps or adds is DATA: the leads_to entry's own `in_cart` ("swap" replaces the item it leads from,
//      "add" goes in beside it). A link with no `in_cart` is not a cart choice. Nothing here reads `relation` to decide it;
//      relation is only the label the page's words key on.
//   2. Every amount comes from the one quote of a price (tools/take-payments read-data/checkout-quote.ts quoteAnOption) and
//      every rule about what can share a checkout from the one cart rule (read-data/cart-quote.ts combineCartQuotes), the
//      same the checkout itself runs. There is no second way to price here.
//   3. A choice is offered only when the cart it makes is one the checkout takes: a swap or add that would mix intervals or
//      currencies, put one offer in twice, or add an offer whose access the cart already gives for good (access a price
//      option gives only for some days, its access_lasts_days, is not for good), is left out. A link that names
//      no price option takes the first of the target's prices, in its row's order, that makes such a cart.
//   4. Pure: no fetch, no clock, no store. Amounts are whole cents written as text.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { nextOffersFor } from './next-offers.mjs';
import { readCheckoutOffers } from './read-offers.ts';
import { suggestionListsFrom } from '../../take-payments/read-data/suggestion-lists.mjs';
import { quoteAnOption } from '../../take-payments/read-data/checkout-quote.ts';
import { cartItemsOf, combineCartQuotes } from '../../take-payments/read-data/cart-quote.ts';

/** The moment a cart asks its picked offers' leads_to for. */
export const IN_CART_MOMENT = 'in-cart';

const repeatsOf = quote => (quote.paymentMode === 'subscription' || quote.paymentMode === 'installment'
  ? { interval: quote.cadence, amount_cents: String(quote.recurringAmountCents) }
  : null);

const priceOf = quote => ({
  label: quote.offerLabel,
  option_label: quote.priceLabel,
  cadence: quote.cadence,
  amount_due_today_cents: String(quote.amountDueTodayCents),
  repeats: repeatsOf(quote),
});

const totalsOf = totals => ({
  currency: totals.currency,
  payment_mode: totals.paymentMode,
  interval: totals.interval,
  trial_days: totals.trialDays,
  amount_due_today_cents: String(totals.amountDueTodayCents),
  recurring_amount_cents: String(totals.recurringAmountCents),
});

/** Price a cart's items and check they can be one checkout: { items, quotes, totals } or { refused, items?, quotes? }. */
function priceTheCart(offers, items) {
  let checked;
  try {
    checked = cartItemsOf(items);
  } catch (error) {
    return { refused: error.message, items: [], quotes: [] };
  }
  let refused = null;
  const quotes = checked.map(item => {
    try {
      return quoteAnOption(offers, item);
    } catch (error) {
      refused ??= error.message;
      return null;
    }
  });
  if (refused) return { refused, items: checked, quotes };
  try {
    return { items: checked, quotes, totals: combineCartQuotes(quotes) };
  } catch (error) {
    return { refused: error.message, items: checked, quotes };
  }
}

/** The cart a choice makes: the item it leads from replaced (swap), or the target put in beside the rest (add). */
function itemsAfter(items, link, target) {
  if (link.in_cart === 'add') return [...items, target];
  return items.map(item => (item.offerId === link.from_offer_id ? target : item));
}

/**
 * @param {{ offers: object[], items: object[], held_offers?: object[], held_access_refs?: string[], suggestions?: object[] }} input
 */
export function readACart({ offers: rows, items, held_offers: heldOffers = [], held_access_refs: heldAccessRefs = [], suggestions = [] } = {}) {
  const raw = (Array.isArray(rows) ? rows : []).map(row => ({ kind: 'commercial-offer', ...row }));
  const offers = readCheckoutOffers(raw, { suggestionLists: suggestionListsFrom(raw, suggestions) });
  // An empty cart (the buyer took everything out) is a cart with nothing in it, not a refusal.
  if (Array.isArray(items) && items.length === 0) return { lines: [], choices: [], totals: null, refused: null };
  const cart = priceTheCart(offers, items);
  const lines = cart.items.flatMap((item, index) => {
    const quote = cart.quotes[index];
    return quote ? [{
      offer_id: item.offerId,
      price_option_id: item.priceOptionId,
      ...priceOf(quote),
      without: cart.items.filter(other => other !== item),
    }] : [];
  });
  if (cart.refused) return { lines, choices: [], totals: null, refused: cart.refused };

  const byId = new Map(offers.map(offer => [offer.id, offer]));
  const inCart = cart.items.map(item => ({ offer_id: item.offerId, price_option_id: item.priceOptionId }));
  // What the cart gives for good: each line's offer's access, less what its price option gives only for some days
  // (access_lasts_days), which an add-on may carry on after.
  const cartAccess = new Set(cart.items.flatMap(item => {
    const offer = byId.get(item.offerId);
    const lasts = offer?.price_options.find(option => option.id === item.priceOptionId)?.access_lasts_days ?? {};
    return (offer?.access_refs ?? []).filter(ref => !Object.hasOwn(lasts, ref));
  }));
  const links = nextOffersFor({
    offers: raw,
    held_offers: [...(Array.isArray(heldOffers) ? heldOffers : []), ...inCart],
    held_access_refs: heldAccessRefs,
    moment: IN_CART_MOMENT,
    from_offer_ids: cart.items.map(item => item.offerId),
  });
  const choices = links.flatMap(link => {
    const target = byId.get(link.offer_id);
    if (!link.in_cart || !target) return [];
    if (link.in_cart === 'add' && target.access_refs.length > 0 && target.access_refs.every(ref => cartAccess.has(ref))) return [];
    const optionIds = link.price_option_id ? [link.price_option_id] : target.price_options.map(option => option.id);
    for (const priceOptionId of optionIds) {
      const after = priceTheCart(offers, itemsAfter(cart.items, link, { offerId: link.offer_id, priceOptionId }));
      if (after.refused) continue;
      const replaced = link.in_cart === 'swap' ? inCart.find(line => line.offer_id === link.from_offer_id) : null;
      const quote = after.quotes[after.items.findIndex(item => item.offerId === link.offer_id)];
      return [{
        in_cart: link.in_cart,
        relation: link.relation,
        from_offer_id: link.from_offer_id,
        offer_id: link.offer_id,
        price_option_id: priceOptionId,
        ...priceOf(quote),
        replaces: replaced ?? null,
        items: after.items,
        totals: totalsOf(after.totals),
      }];
    }
    return [];
  });
  return { lines, choices, totals: totalsOf(cart.totals), refused: null };
}
