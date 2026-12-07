// tools/funnels-and-offers/read-data/next-offers.mjs
//
// Which offers a buyer is shown next, read from the offers' own rows. An offer row may carry `leads_to`, an array of
//   { offer_id, price_option_id?, relation, shown_when: [moment, ...], in_cart?: "swap" | "add" }
// `relation` ("upsell", "cross-sell", "downsell", anything a person names) is a label the page's words key on; it never
// changes what is shown. WHEN a link is shown is only `shown_when`: the moment the page asks for ("after-purchase",
// "holding", "declined", "in-cart", anything a person names). A link may also say what taking it does to a cart, `in_cart`:
// "swap" (it replaces the item it leads from) or "add" (it goes in beside it); read by read-data/cart.mjs, carried here as
// written and null when absent or anything else. Nothing here names an offer, a price or a relation.
//
// The entries are read by the one funnel transition reader (funnel-flow.mjs readTransition, through offerLinksAt): an
// offer row's leads_to is its funnel transitions. What stays here is the gate: a target not for sale, a price option the
// target does not have, a target the buyer already holds, and a target of a different offer that would give no access the
// buyer lacks are all left out. Pure and fail-soft: malformed rows are ignored, nothing throws.
import { offerLinksAt } from './funnel-flow.mjs';

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const str = value => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const strings = value => (Array.isArray(value) ? value.flatMap(item => (str(item) ? [str(item)] : [])) : []);

/**
 * The links to show at `moment`, in the source row's leads_to order, each once per (offer_id, price_option_id). The links
 * are read by the one reader, funnel-flow.mjs offerLinksAt; this keeps the ones the buyer may be shown.
 * @param {{ offers: object[], held_offers?: { offer_id: string, price_option_id?: string }[], held_access_refs?: string[], moment: string, from_offer_ids?: string[] }} input
 * @returns {{ from_offer_id: string, offer_id: string, price_option_id: string|null, relation: string|null, in_cart: 'swap'|'add'|null }[]}
 */
export function nextOffersFor({ offers, held_offers: heldOffers = [], held_access_refs: heldAccess = [], moment, from_offer_ids: fromIds } = {}) {
  const rows = (Array.isArray(offers) ? offers : []).filter(row => isRecord(row) && str(row.id));
  const byId = new Map(rows.map(row => [row.id, row]));
  const held = (Array.isArray(heldOffers) ? heldOffers : []).filter(isRecord).flatMap(entry => (str(entry.offer_id) ? [{ offer_id: str(entry.offer_id), price_option_id: str(entry.price_option_id) ?? null }] : []));
  const heldAccessRefs = new Set(strings(heldAccess));
  const sources = Array.isArray(fromIds) ? strings(fromIds) : [...new Set(held.map(entry => entry.offer_id))];
  return offerLinksAt({ offers: rows, from_offer_ids: sources, moment }, link => {
    const target = byId.get(link.offer_id);
    if (!target || target.for_sale === false) return false;
    if (link.price_option_id && !(Array.isArray(target.price_options) && target.price_options.some(option => isRecord(option) && option.id === link.price_option_id))) return false;
    if (held.some(entry => entry.offer_id === link.offer_id && (!link.price_option_id || entry.price_option_id === link.price_option_id))) return false;
    const access = strings(target.access_refs);
    return !(link.offer_id !== link.from_offer_id && access.length > 0 && access.every(ref => heldAccessRefs.has(ref)));
  });
}
