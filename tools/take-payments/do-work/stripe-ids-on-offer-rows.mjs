// tools/take-payments/do-work/stripe-ids-on-offer-rows.mjs
//
// tool:put-stripe-ids-on-offer-rows: the offer rows to write after Stripe answered, so the rows keep the ids Stripe holds.
//
// PURPOSE
//   tool:set-up-stripe-prices answers one Stripe price per priced option. The offer rows keep it: each option's
//   provider_price_ref and provider_product_ref, which a checkout charges. This answers only the rows that change, in the
//   shape tool:write-offer-rows takes ({ id, price_options }), so writing them again after a second setup changes nothing and
//   a workflow that a changed offer starts ends there instead of starting itself again. A payment link is never written on
//   the row: an offer's link_url is where its call to action sends a buyer (a seller's own pricing page, Dec 4 2026), which a
//   Stripe link must not replace.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: no Stripe call and no database here. The offers and prices come in the request.
//   2. Only an id Stripe answered as held is kept; a dry answer (held false) changes nothing.
//   3. An option keeps every field it has; only its two provider refs are set. Options with no answer stay as they are.
//   4. A row is answered only when something on it changes.
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {{ offers: object[], prices?: object[] }} input
 * @returns {{ offers: { id: string, price_options: object[] }[], unchanged: number }}
 */
export function stripeIdsOnOfferRows(input) {
  if (!object(input) || !Array.isArray(input.offers)) throw new Error('Give offers: the offer rows Stripe was set up from.');
  const key = (offerId, optionId) => `${offerId}\u0000${optionId}`;
  const priceOf = new Map((input.prices ?? []).filter(price => object(price) && price.held === true && price.provider_price_ref)
    .map(price => [key(price.offer_id, price.price_option_id), price]));
  const changed = [];
  let unchanged = 0;
  for (const offer of input.offers) {
    if (!object(offer) || typeof offer.id !== 'string') continue;
    const options = Array.isArray(offer.price_options) ? offer.price_options : [];
    let optionsChanged = false;
    const kept = options.map(option => {
      const price = object(option) ? priceOf.get(key(offer.id, option.id)) : undefined;
      if (!price) return option;
      const refs = { provider_price_ref: price.provider_price_ref, ...(price.provider_product_ref ? { provider_product_ref: price.provider_product_ref } : {}) };
      if (Object.entries(refs).every(([field, value]) => option[field] === value)) return option;
      optionsChanged = true;
      return { ...option, ...refs };
    });
    if (optionsChanged) changed.push({ id: offer.id, price_options: kept });
    else unchanged += 1;
  }
  return { offers: changed, unchanged };
}
