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
// Gating mirrors the gating of the funnel and eligibility readers: a target not for sale, a price option the target does not
// have, a target the buyer already holds, and a target of a different offer that would give no access the buyer lacks are
// all left out. Pure and fail-soft: malformed rows are ignored, nothing throws.

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const str = value => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const strings = value => (Array.isArray(value) ? value.flatMap(item => (str(item) ? [str(item)] : [])) : []);

const IN_CART = ['swap', 'add'];

/** One raw leads_to entry as { offer_id, price_option_id|null, relation, shown_when, in_cart }, or null when it names no offer or no moment. */
export function readLeadsTo(raw) {
  if (!isRecord(raw)) return null;
  const offerId = str(raw.offer_id);
  const shownWhen = strings(raw.shown_when);
  if (!offerId || shownWhen.length === 0) return null;
  const inCart = str(raw.in_cart);
  return { offer_id: offerId, price_option_id: str(raw.price_option_id) ?? null, relation: str(raw.relation) ?? null, shown_when: shownWhen, in_cart: IN_CART.includes(inCart) ? inCart : null };
}

/**
 * The links to show at `moment`, in the source row's leads_to order, each once per (offer_id, price_option_id).
 * @param {{ offers: object[], held_offers?: { offer_id: string, price_option_id?: string }[], held_access_refs?: string[], moment: string, from_offer_ids?: string[] }} input
 * @returns {{ from_offer_id: string, offer_id: string, price_option_id: string|null, relation: string|null, in_cart: 'swap'|'add'|null }[]}
 */
export function nextOffersFor({ offers, held_offers: heldOffers = [], held_access_refs: heldAccess = [], moment, from_offer_ids: fromIds } = {}) {
  const rows = (Array.isArray(offers) ? offers : []).filter(row => isRecord(row) && str(row.id));
  const byId = new Map(rows.map(row => [row.id, row]));
  const held = (Array.isArray(heldOffers) ? heldOffers : []).filter(isRecord).flatMap(entry => (str(entry.offer_id) ? [{ offer_id: str(entry.offer_id), price_option_id: str(entry.price_option_id) ?? null }] : []));
  const heldAccessRefs = new Set(strings(heldAccess));
  const sources = Array.isArray(fromIds) ? strings(fromIds) : [...new Set(held.map(entry => entry.offer_id))];
  const seen = new Set();
  const shown = [];
  for (const fromId of sources) {
    const source = byId.get(fromId);
    if (!source || !Array.isArray(source.leads_to)) continue;
    for (const raw of source.leads_to) {
      const link = readLeadsTo(raw);
      if (!link || !link.shown_when.includes(moment)) continue;
      const target = byId.get(link.offer_id);
      if (!target || target.for_sale === false) continue;
      if (link.price_option_id && !(Array.isArray(target.price_options) && target.price_options.some(option => isRecord(option) && option.id === link.price_option_id))) continue;
      if (held.some(entry => entry.offer_id === link.offer_id && (!link.price_option_id || entry.price_option_id === link.price_option_id))) continue;
      const access = strings(target.access_refs);
      if (link.offer_id !== fromId && access.length > 0 && access.every(ref => heldAccessRefs.has(ref))) continue;
      const key = `${link.offer_id}\u0000${link.price_option_id ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      shown.push({ from_offer_id: fromId, offer_id: link.offer_id, price_option_id: link.price_option_id, relation: link.relation, in_cart: link.in_cart });
    }
  }
  return shown;
}
