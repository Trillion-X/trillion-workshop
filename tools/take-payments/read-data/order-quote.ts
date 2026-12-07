// A cart is a list of selections from the existing offer reader, never a second price catalog.
// Each line uses the ordinary quote, quantity limits and session intent. Only combinations
// whose whole payment schedule fits one hosted checkout are accepted here.
import type { CheckoutOffer, CommercialPriceOption } from '../../funnels-and-offers/read-data/read-offers.ts';
import type { CheckoutStartPayload } from './checkout-contract.ts';
import type { CheckoutCodeAdjustment } from './read-code-adjustments.ts';
import { buildCheckoutMaterialQuote, buildCheckoutQuote, type CheckoutQuote } from './checkout-quote.ts';
import { orderItemsOf, writeOrderLines, writeOrderTerms } from './order-lines.mjs';
import { quantityForCheckout } from '../do-work/quantity-for-checkout.mjs';
import { serializeQuote, sessionIntentFromQuote } from '../do-work/session-intent.ts';

type Selected = {
  offer_id: string; price_option_id: string; quantity?: number; unit_count?: number;
  customer_selected_amount_cents?: number;
};
type Input = Partial<CheckoutStartPayload> & { items: Selected[] };
export type OrderLineQuote = { item: Selected; quantity: number; quote: CheckoutQuote; price: CommercialPriceOption };

function quantityOf(price: CommercialPriceOption, item: Selected): number {
  const range = quantityForCheckout(price);
  const quantity = item.quantity ?? range?.minimum ?? 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || (!range && quantity !== 1)
    || (range && (quantity < range.minimum || quantity > range.maximum))) {
    throw new Error('Choose a quantity within this price option’s available range.');
  }
  if (quantity > 1 && (price.included_units || price.charge_dimensions?.length || price.voluntary_amount_policy)) {
    throw new Error('This price uses its own units or contribution amount and cannot also multiply a product quantity.');
  }
  if (item.unit_count !== undefined && (!Number.isSafeInteger(item.unit_count) || item.unit_count < 1 || !price.included_units)) {
    throw new Error('This price does not accept that unit count.');
  }
  return quantity;
}

/** The caller supplies authoritative offer rows; the browser supplies only selected IDs and permitted quantities. */
export function buildOrderQuote(offers: readonly CheckoutOffer[], input: Input, adjustments: readonly CheckoutCodeAdjustment[] = [], consented = false) {
  const items = orderItemsOf(input.items) as Selected[];
  const lines: OrderLineQuote[] = items.map((item, index) => {
    const offer = offers.find(row => row.id === item.offer_id);
    const price = offer?.price_options.find(row => row.id === item.price_option_id);
    if (!offer || !price) throw new Error('An item or its selected price is no longer available. Remove it and choose an available option.');
    const quantity = quantityOf(price, item);
    const request = {
      checkoutAttemptId: input.checkoutAttemptId, checkoutStartedAt: input.checkoutStartedAt,
      // Preserve the existing order contract: a supplied code applies to the first selected offer.
      checkoutCode: index === 0 ? input.checkoutCode : undefined,
      consent: input.consent, customer: input.customer,
      offerId: item.offer_id, priceOptionId: item.price_option_id,
      unitCount: item.unit_count, customerSelectedAmountCents: item.customer_selected_amount_cents,
    } as CheckoutStartPayload;
    const quote = consented ? buildCheckoutQuote(offers, request, adjustments) : buildCheckoutMaterialQuote(offers, request, adjustments);
    if (quantity > 1 && quote.appliedAdjustment) throw new Error('A checkout code on a quantity purchase needs its own checkout.');
    const charge = quote.schedule?.charges[0];
    const recurring = quote.recurringAmountCents > 0n;
    if (recurring && price.interval && !['month', 'monthly', 'year', 'yearly'].includes(price.interval)) {
      throw new Error('This subscription billing interval needs its own checkout.');
    }
    const repeatInterval = quote.schedule?.repeat?.interval;
    const normalizedRepeat = repeatInterval === 'monthly' ? 'month' : repeatInterval === 'yearly' ? 'year' : repeatInterval;
    if (quote.amountDueTodayCents <= 0n || quote.trialDays > 0 || quote.installmentCount || quote.chargeDimensions || Array.isArray(price.charges)
      || quote.schedule?.charges.length !== 1 || charge?.daysAfterSignup !== 0
      || charge?.amountCents !== quote.amountDueTodayCents
      || (!recurring && quote.paymentMode !== 'one_time')
      || (recurring && (quote.paymentMode !== 'subscription' || normalizedRepeat !== quote.cadence || quote.schedule?.repeat?.amountCents !== quote.recurringAmountCents))) {
      throw new Error('This combination includes a trial or payment schedule that needs its own checkout. Remove that item to continue with the others.');
    }
    return { item, quantity, quote, price };
  });
  const currency = lines[0].quote.currency;
  const recurring = lines.filter(line => line.quote.recurringAmountCents > 0n);
  const interval = recurring[0]?.quote.cadence;
  if (lines.some(line => line.quote.currency !== currency)) throw new Error('Items in different currencies need separate checkouts.');
  if (recurring.some(line => line.quote.cadence !== interval) || (interval && !['month', 'year'].includes(interval))) {
    throw new Error('Subscriptions with different billing intervals need separate checkouts.');
  }
  const amount = lines.reduce((sum, line) => sum + line.quote.amountDueTodayCents * BigInt(line.quantity), 0n);
  const repeating = lines.reduce((sum, line) => sum + line.quote.recurringAmountCents * BigInt(line.quantity), 0n);
  if (amount > 99_999_999n || repeating > 99_999_999n) throw new Error('This order exceeds the checkout amount limit.');
  // Check the provider receipt limits before showing a checkout button, not after the buyer agrees.
  writeOrderLines(items);
  writeOrderTerms(lines.map(({ quote, quantity }) => ({
    amount_due_today_cents: String(quote.amountDueTodayCents * BigInt(quantity)),
    recurring_amount_cents: String(quote.recurringAmountCents * BigInt(quantity)),
    quantity, unit_count: quote.unitCount,
  })));
  return { items, lines, amount, recurringAmount: repeating, currency, interval: interval ?? null };
}

export type OrderQuote = ReturnType<typeof buildOrderQuote>;

/** Refuse a changed total, item amount, currency or renewal commitment before any provider request. */
export function assertReviewedOrder(order: OrderQuote, input: Record<string, unknown>) {
  const reviewed = input.reviewedAmountsCents;
  if (input.reviewedAmountCents !== String(order.amount) || input.reviewedCurrency !== order.currency
    || !Array.isArray(reviewed) || reviewed.length !== order.lines.length
    || order.lines.some(({ quote, quantity }, index) => reviewed[index] !== String(quote.amountDueTodayCents * BigInt(quantity)))
    || (order.interval && (input.reviewedRecurringAmountCents !== String(order.recurringAmount) || input.reviewedInterval !== order.interval))) {
    throw Object.assign(new Error('The order price changed. Review the order again.'), { code: 'quote_changed' });
  }
}

/** All money shown by a cart is this owner's answer, including what will recur after today. */
export function materialOfOrder(order: OrderQuote) {
  return {
    currency: order.currency, amountDueTodayCents: String(order.amount),
    recurringAmountCents: String(order.recurringAmount), interval: order.interval,
    lines: order.lines.map(({ item, quote, quantity, price }) => ({
      offerId: quote.offerId, offerLabel: quote.offerLabel, priceOptionId: quote.priceOptionId, priceLabel: quote.priceLabel,
      amountDueTodayCents: String(quote.amountDueTodayCents * BigInt(quantity)),
      recurringAmountCents: String(quote.recurringAmountCents * BigInt(quantity)),
      quantity, unitCount: quote.unitCount, quantityRange: quantityForCheckout(price),
      ...(item.customer_selected_amount_cents === undefined ? {} : { customerSelectedAmountCents: item.customer_selected_amount_cents }),
      ...(quote.codeNotice ? { codeNotice: quote.codeNotice } : {}),
    })),
  };
}

/** Compose already quoted lines through the existing single-sale session intent; no price is recalculated here. */
export function sessionOfOrder(order: OrderQuote, input: { success_url: string; cancel_url: string; metadata?: Record<string, string> }) {
  const sessions = order.lines.map(({ quote, quantity }) => {
    const session = sessionIntentFromQuote(serializeQuote(quote), input).session;
    return { session, quantity };
  });
  const first = order.lines[0].quote;
  const discount = sessions.find(({ session }) => session.first_invoice_discount)?.session.first_invoice_discount;
  if (discount && sessions[0].quantity !== 1) throw new Error('A checkout code on a quantity purchase needs its own checkout.');
  return {
    session: {
      currency: order.currency, payment_mode: order.interval ? 'subscription' : 'payment', interval: order.interval ?? undefined,
      client_reference_id: first.checkoutAttemptId, customer_email: first.customer?.email,
      offer_id: first.offerId, price_option_id: first.priceOptionId,
      cadence: order.interval ?? 'one_time', validated_amount_cents: Number(order.amount),
      initial_amount_cents: order.interval ? Number(order.amount) : undefined,
      order_lines: writeOrderLines(order.items),
      order_terms: writeOrderTerms(order.lines.map(({ quote, quantity }) => ({
        amount_due_today_cents: String(quote.amountDueTodayCents * BigInt(quantity)),
        recurring_amount_cents: String(quote.recurringAmountCents * BigInt(quantity)), quantity, unit_count: quote.unitCount,
      }))),
      order_recurring_cents: String(order.recurringAmount),
      success_url: input.success_url, cancel_url: input.cancel_url, metadata: input.metadata,
      line_items: sessions.flatMap(({ session, quantity }) => session.line_items.map(line => ({ ...line, quantity: line.quantity * quantity }))),
    },
    firstInvoiceDiscount: discount,
  };
}
