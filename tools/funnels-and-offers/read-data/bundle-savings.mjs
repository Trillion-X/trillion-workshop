// tools/funnels-and-offers/read-data/bundle-savings.mjs
//
// PURPOSE
//   What a bundle saves, computed from the offers rows and never typed. A bundle offer row names the offers it holds in
//   `includes_offer_ids`. For each price option of the bundle, the same kind of option (same `payment_timing`, same `interval`)
//   of every included offer that is for sale is added up; the bundle's saving is that sum less the bundle's own price, as cents
//   and as a whole percent of the sum. A page fills the percent into its words row ("Save {percent}%") and gives the card
//   that line as `saving`.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Never overstate: the percent is rounded DOWN to a whole number (59.97 is 59).
//   2. An option gets no saving (it is left out of the result) when an included offer for sale has no matching option, when a
//      matching option is in another currency than the bundle option's, when no included offer is for sale, or when the sum is
//      not above the bundle's price.
//   3. An included offer that is not for sale (`for_sale: false`) or not among the rows is left out of the sum: a buyer cannot
//      buy it on its own, so it is no price to compare with.
//   4. An included offer with several matching options (two prices of one kind) is no sound comparison: no saving.
//   5. Pure: no database, no payment, no words. Amounts are integer cents; nothing here names a seller, a plan or a price.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
const sameKind = (a, b) => a.payment_timing === b.payment_timing && (a.interval ?? null) === (b.interval ?? null);
const sameCurrency = (a, b) => String(a.currency).toLowerCase() === String(b.currency).toLowerCase();

/** `{ bundle, offers }` -> `[{ price_option_id, saved_cents, saved_percent }]`, one per bundle price option that saves. */
export function bundleSavingsOf({ bundle, offers }) {
  const byId = new Map(offers.map(offer => [offer.id, offer]));
  const included = (bundle.includes_offer_ids ?? []).map(id => byId.get(id)).filter(offer => offer && offer.for_sale !== false);
  if (included.length === 0) return [];
  const savings = [];
  for (const option of bundle.price_options ?? []) {
    let sum = 0;
    let comparable = true;
    for (const offer of included) {
      const matches = (offer.price_options ?? []).filter(other => sameKind(option, other));
      if (matches.length !== 1 || !sameCurrency(option, matches[0])) { comparable = false; break; }
      sum += matches[0].amount_cents;
    }
    if (!comparable || sum <= option.amount_cents) continue;
    const saved_cents = sum - option.amount_cents;
    savings.push({ price_option_id: option.id, saved_cents, saved_percent: Math.floor((saved_cents * 100) / sum) });
  }
  return savings;
}
