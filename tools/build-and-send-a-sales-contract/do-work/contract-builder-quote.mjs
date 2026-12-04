// tools/build-and-send-a-sales-contract/do-work/contract-builder-quote.mjs
//
// Pure: a private deal's price lines, its total, and the message the customer gets. The builder screen (web/src/workspace)
// draws these and the person edits them on the spot; nothing here reads a database or sends.
//
// A deal is priced from the offer's own rows, read by the offers owner (funnels-and-offers): the offer row through
// readCheckoutOffers, and its priced parts (offer_price_parts) through quotePriceParts. An offer with priced parts is
// quoted part by part (one chosen option per piece); an offer with none is quoted at the price option the deal names.
// Nothing here keeps a price of its own: an amount the seller changes on the spot is that deal's own value laid over the
// offer's part, and the owner's quote counts it.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Nothing here names a piece, option, label or word: they are the rows' own text, and the template's words are DATA.
//   2. A line with no amount yet is unpriced, never zero: the total is null and the quote says so.
//   3. Money is whole cents everywhere; the owner's quote rounds a percent line once, to the nearest cent.
//   4. One pricer: the offers owner's readers. A second copy of the part arithmetic or of an offer's price is never kept here.
import { readCheckoutOffers, findCheckoutOfferBySelector } from '#tools/funnels-and-offers/read-data/read-offers.ts';
import { quotePriceParts } from '#tools/funnels-and-offers/read-data/offer-price-parts.mjs';

const isCents = value => Number.isSafeInteger(value) && value >= 0;

/**
 * The deal's quote from the offer rows.
 * offers: the pursuit's offer rows; parts: the offer_price_parts rows of the deal's offer (empty when it has none);
 * offer_id: the offer the deal sells; choices: { [piece]: { option, quantity?, amount_cents? } } for an offer with parts;
 * option_id: the price option, for an offer with no parts (its only option when absent).
 * → { offer_id, offer_label, currency, lines: [{ piece, option, label, unit, basis, quantity, amount_cents }], total_cents, status }
 */
export function quoteADeal({ offers, parts = [], offer_id: offerId, choices = {}, option_id: optionId }) {
  const read = readCheckoutOffers(offers.map(row => ({ kind: 'commercial-offer', ...row })), { includeSuperseded: true });
  const offer = findCheckoutOfferBySelector(read, offerId);
  if (!offer) throw new Error(`${offerId} is not an offer row.`);
  const own = parts.filter(part => part.offer === undefined || part.offer === offer.id);
  if (own.length) return { offer_id: offer.id, offer_label: offer.label, currency: 'usd', ...partsQuote(own, choices) };
  const options = offer.price_options;
  const option = optionId ? options.find(item => item.id === optionId) : options.length === 1 ? options[0] : undefined;
  if (!option) throw new Error(optionId ? `${offer.id} has no price option ${optionId}.` : `${offer.id} has ${options.length} price options; name the one the deal sells.`);
  const amount = isCents(option.amount_cents) ? option.amount_cents : null;
  return {
    offer_id: offer.id,
    offer_label: offer.label,
    currency: option.currency ?? 'usd',
    lines: [{ piece: null, option: option.id, label: option.label, unit: option.interval ?? null, basis: 'flat', quantity: 1, amount_cents: amount }],
    total_cents: amount,
    status: amount === null ? 'ask' : 'priced',
  };
}

/** The owner's part quote, with an amount changed on the spot laid over the chosen part, and each line's basis. */
function partsQuote(parts, choices) {
  const chosen = part => choices[part.piece]?.option === part.option_key;
  const priced = parts.map(part => (chosen(part) && choices[part.piece].amount_cents !== undefined ? { ...part, amount_cents: choices[part.piece].amount_cents } : part));
  const basisOf = new Map(priced.map(part => [`${part.piece}\u0000${part.option_key}`, part.basis]));
  const asked = Object.fromEntries(Object.entries(choices).map(([piece, choice]) => {
    const part = priced.find(row => row.piece === piece && row.option_key === choice?.option);
    return [piece, part?.basis === 'per_unit' ? { option: choice.option, quantity: choice.quantity ?? 1 } : { option: choice?.option }];
  }));
  const quote = quotePriceParts({ parts: priced, choices: asked, view: 'owner' });
  return {
    lines: quote.lines.map(line => ({ piece: line.piece, option: line.option, label: line.label, unit: line.unit, basis: basisOf.get(`${line.piece}\u0000${line.option}`), quantity: line.quantity, amount_cents: line.amount_cents })),
    total_cents: quote.total_cents,
    status: quote.status,
  };
}

/** The template's words with its placeholders filled. `words` names the text shown where a value is not set. */
export function fillTemplate(text, values) {
  return text.replace(/\{(\w+)\}/g, (whole, key) => (key in values ? values[key] : whole));
}

/** The lines as the customer reads them, one per line of text. Amounts are formatted by the caller's `money`. */
export function linesText(lines, money, words) {
  return lines.map(line => {
    const amount = line.basis === 'at_cost' ? words.at_cost : line.amount_cents === null ? words.unpriced : money(line.amount_cents);
    const count = line.basis === 'per_unit' ? `${line.quantity} × ` : '';
    return `${line.label} — ${count}${amount}`;
  }).join('\n');
}

/** The message the customer gets: from the pursuit's sender row, to the customer, the template's subject and body. */
export function composeMessage({ sender, customer, template, offerLabel, lines, total_cents, link, money, words }) {
  const values = {
    name: customer.name || customer.email,
    offer: offerLabel,
    lines: linesText(lines, money, words),
    total: total_cents === null ? words.unpriced : money(total_cents),
    link: link ?? words.link_not_yet,
    payment: words.payment_not_set_up,
    signature: sender.name,
  };
  return {
    from: sender.from_address,
    reply_to: sender.reply_to ?? null,
    to: customer.email,
    subject: fillTemplate(template.subject, values),
    body: fillTemplate(template.body, values),
    footer: sender.mailing_address ?? null,
  };
}
