// tools/take-payments/do-work/take-payments.mjs
//
// The functions the take-payments rows run, one per job. Each is `(input, { send, secrets }) => result`, run the
// way the workflows function runner runs a function:
//
//   node /opt/workflows/do-work/run-a-function.mjs /opt/take-payments/do-work/take-payments.mjs <function> < input.json
//
//   The tools keep nothing and open no door: the person's offers, code adjustments, eligibility rules and
//   suggested-amount rows are rows the caller's AI reads from its store and passes in the request (`offers`,
//   `adjustments`, `rules`, `suggestions`).
//   send     delivers one built Stripe request. By default it is made from the person's own Stripe key, which the row
//            mounts on descriptor 4 from exactly one of the inputs `secret_name` (the key's vault name, as it is), `account`
//            (the account whose key is held as <account>-stripe-secret-key) or `seller_connection` (a field of the seller's
//            connection); tests pass a stand-in.
//   secrets  { webhookSecret }: the signing secret the row mounts on descriptor 5 (the connection's `webhook_secret`).
//   readKey  how a held value is read from its descriptor (tests pass a stand-in; the default reads the descriptor).
//
// Nothing here prices anything, names a product, or holds a key. A request is built from the person's offer rows and
// goes to Stripe only through `send`; with no key the function refuses before building a request that could be sent.
import webhookEventMap from '../read-data/webhook-event-map.json' with { type: 'json' };
import { openBillingPage, readBillingPage } from './billing-portal.mjs';
import { readCheckoutOffers } from '../../funnels-and-offers/read-data/read-offers.ts';
import { suggestionListsFrom } from '../read-data/suggestion-lists.mjs';
import { readCheckoutCodeAdjustments } from '../read-data/read-code-adjustments.ts';
import { buildCheckoutMaterialQuote, buildCheckoutQuote } from '../read-data/checkout-quote.ts';
import { applyOfferEligibility } from '../read-data/offer-eligibility.ts';
import { assertPaidAmountMatchesOffer, paidAmountMatchesSignedQuote, normalizePaidCurrency } from '../read-data/verify-paid-amount.ts';
import { cartSessionIntentFromQuotes, checkoutMaterialFromQuote, serializeQuote, sessionIntentFromQuote } from './session-intent.ts';
import { quoteACart } from '../read-data/cart-quote.ts';
import { assertReviewedOrder, buildOrderQuote, materialOfOrder, sessionOfOrder } from '../read-data/order-quote.ts';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { signedQuoteMetadataOf } from '../read-data/signed-quote-receipt.mjs';
import {
  advanceInstallment,
  cancelSubscription,
  createHostedSession,
  createSubscriptionSchedule,
  findCompletedHostedSession,
  listCompletedHostedSessions,
  listEndedSubscriptions,
  readHostedSession,
  updateSubscriptionMetadata,
} from './hosted-session.ts';
import { ensureOfferPaymentLinks, ensureOfferPrices } from './ensure-offer-payment-links.mjs';
import { destinationCheckoutSubject, onboardingLinkSubject, payeeAccountSubject, payeeReadiness, shareTransferSubject } from './connect-payees.mjs';
import { call } from '../../shared-code/src/build-provider-request.mjs';
import { verifyStripeWebhookSignature } from './admit-a-webhook.mjs';
import { invoiceNeedingPaymentIntent, mapStripeWebhookEvent, paymentEventNamedBy } from './map-webhook-event.mjs';
import { invoicePaymentIntent } from './invoice-payment-intent.mjs';
import { listStripeEvents } from './list-stripe-events.mjs';
import { heldKey, makeStripeSender, StripeError } from './stripe-send.mjs';
import { assertTestKey, rehearseAPaymentSchedule } from './rehearse-a-payment-schedule.mjs';
import { rehearseABillingPage } from './rehearse-a-billing-page.mjs';
import { rehearseAPayment } from './rehearse-a-payment.mjs';
import { readStripeObjects } from './read-stripe-objects.mjs';
export { manageUsagePricing, priceResourceUsage, keepResourceUsageObservation, settleSharedResourceCost, correctResourceUsageSettlement, readResourceUsageSettlement } from './resource-usage.mjs';


// The descriptor numbers the rows mount things on: 4 is the person's Stripe key, 5 the signing secret for webhooks.
const STRIPE_KEY_DESCRIPTOR = 4;
const WEBHOOK_SECRET_DESCRIPTOR = 5;

/** A request's rows of one kind: the array it carries under `field`, each taking `kind` when its value names none (a row made in
 *  a list itself carries no `kind`). The tools read no store, so a request without the rows is refused by name. */
function rowsIn(input, field, kind) {
  if (!Array.isArray(input[field])) throw new Error(`Pass your ${field} in the request as an array of rows: this tool reads no store.`);
  return input[field].map(row => ({ kind, ...row }));
}

/** The offers: the request's own `offers` rows, with the suggested-amount rows its `suggestions` carry. */
function offersOf(input, options) {
  const rows = rowsIn(input, 'offers', 'commercial-offer');
  return readCheckoutOffers(rows, { ...options, suggestionLists: suggestionListsFrom(rows, input.suggestions ?? []) });
}

/** The code adjustments: the request's own `adjustments` rows (none when it carries none: no code changes a price). */
function adjustmentsOf(input) {
  return readCheckoutCodeAdjustments((input.adjustments ?? []).map(row => ({ kind: 'checkout-code-adjustment', ...row })));
}

// The inputs a row mounts the Stripe key for (the row's `key` entries are each `only_when` one of them is present). With
// none of them the row mounts nothing on descriptor 4, and reading an unmounted descriptor can wait forever on whatever the
// host left there, so a call that names no key is refused here before any descriptor is read.
const KEY_SOURCE_INPUTS = ['secret_name', 'account', 'seller_connection'];

function sender(context, input) {
  if (!context.send && !context.readKey && !KEY_SOURCE_INPUTS.some(name => typeof input?.[name] === 'string' && input[name].trim())) {
    throw new StripeError(`No Stripe key was named: give exactly one of ${KEY_SOURCE_INPUTS.join(', ')} so the run can mount the key.`, 400);
  }
  return context.send ?? makeStripeSender({ key: heldKey(STRIPE_KEY_DESCRIPTOR, context.readKey), fetchImpl: context.fetch });
}

// The sender of a test-mode tool: the person's held test key, and anything that is not a test key is refused before a
// request is built.
function testSender(context) {
  const key = context.key ?? heldKey(STRIPE_KEY_DESCRIPTOR, context.readKey);
  assertTestKey(key);
  return context.send ?? makeStripeSender({ key });
}

/** What the buyer would pay for the offer and price they chose: the amount due today, what repeats, and when. */
export function priceASale(input) {
  const offers = offersOf(input);
  const adjustments = adjustmentsOf(input);
  const quote = buildCheckoutMaterialQuote(offers, input, adjustments);
  const serialized = serializeQuote(quote);
  return { quote: serialized, material: checkoutMaterialFromQuote(serialized) };
}

/** A cart's items priced by `quoteOne` (the single checkout's quote) and checked to share one checkout (read-data/cart-quote.ts). */
function cartOf(input, quoteOne) {
  const { quotes, totals } = quoteACart(offersOf(input), input, adjustmentsOf(input), quoteOne);
  return {
    rawQuotes: quotes,
    quotes: quotes.map(serializeQuote),
    totals: {
      currency: totals.currency, paymentMode: totals.paymentMode, interval: totals.interval, trialDays: totals.trialDays,
      amountDueTodayCents: String(totals.amountDueTodayCents), recurringAmountCents: String(totals.recurringAmountCents),
    },
  };
}

/** What a cart's items cost together, as one checkout would take it: the totals and each item's own quote. */
function cartMaterial({ quotes, totals }) {
  return {
    ...totals,
    lines: quotes.map(quote => ({
      offerId: quote.offerId, offerLabel: quote.offerLabel, priceOptionId: quote.priceOptionId, priceLabel: quote.priceLabel,
      cadence: quote.cadence, paymentMode: quote.paymentMode,
      amountDueTodayCents: quote.amountDueTodayCents, recurringAmountCents: quote.recurringAmountCents,
      ...(quote.codeNotice ? { codeNotice: quote.codeNotice } : {}),
    })),
  };
}

/**
 * What a buyer would pay for a cart: `items` ([{ offerId, priceOptionId, customerSelectedAmountCents? }], one to eight, each
 * offer once), each priced as price-a-sale prices it, and what the one checkout takes: its mode, currency, the amount due
 * today and what repeats on its one interval. A cart that cannot be one checkout is refused by name.
 */
export function priceACart(input) {
  return cartMaterial(cartOf(input, buildCheckoutMaterialQuote));
}

/** Reserve exactly the already-validated checkout in the original authority.
 * Only trusted server context can bind the native commerce owner. The request
 * cannot select a signer, invent a receipt or supply a second set of amounts.
 * Keep the original Stripe idempotency key: switching modes or changing receipt
 * metadata must never create a second session for the same provider request.
 */
async function withSignedOrderReservation(intent, lines, input, context) {
  if (context.signedCommerce === undefined) return intent;
  if (typeof context.signedCommerce?.reserveOrder !== 'function') {
    throw Object.assign(new Error('Bind the original signed commerce owner before starting checkout.'), { code: 'signed_authority_not_configured' });
  }
  const attemptId = intent.session.client_reference_id;
  const quoteReceipt = await context.signedCommerce.reserveOrder({
    order: { lines: lines.map(({ quote, quantity }) => ({ quote, quantity })) },
    attemptId,
    startedAt: input.checkoutStartedAt,
    verifiedIdentity: context.verifiedIdentity,
  });
  // A refusal or malformed receipt stops before even a coupon can be created.
  signedQuoteMetadataOf(quoteReceipt);
  if (quoteReceipt.attemptId !== attemptId) throw new Error('The admitted quote belongs to a different checkout attempt.');
  return { ...intent, session: { ...intent.session, quote_receipt: quoteReceipt } };
}

async function withSignedReservation(intent, quotes, input, context) {
  return withSignedOrderReservation(intent, quotes.map(quote => ({ quote, quantity: 1 })), input, context);
}

/** The same order owner used by the live cart: exact quantities and commitments. */
export function priceAnOrder(input) {
  return materialOfOrder(buildOrderQuote(offersOf(input), input, adjustmentsOf(input)));
}

/** Reserve the reviewed order with the native authority before any provider effect. */
export async function startAStripeOrder(input, context = {}) {
  const order = buildOrderQuote(offersOf(input), input, adjustmentsOf(input), true);
  assertReviewedOrder(order, input);
  const { session, firstInvoiceDiscount: discount } = sessionOfOrder(order, input);
  const reserved = await withSignedOrderReservation({ session }, order.lines, input, context);
  const send = sender(context, input);
  if (discount) reserved.session.discounts = [{ coupon: (await call(send, 'operation:create-coupon', {
    amount_off: discount.amount_cents, currency: discount.currency, duration: 'once',
    metadata: { adjustment_id: discount.adjustment_id },
  }, { idempotencyKey: `checkout-coupon:${discount.adjustment_id}:${discount.amount_cents}:${discount.currency}` })).id }];
  // Keep the existing unsigned order key stable across authority selection.
  // A retry of an earlier attempt must never create a second provider session.
  const { quote_receipt: _receipt, ...keyMaterial } = reserved.session;
  const idempotency_key = `checkout-order:create:${order.lines[0].quote.checkoutAttemptId}:${makeHashCodeHexFromJson(keyMaterial)}`;
  const made = await createHostedSession({ session: reserved.session, idempotency_key }, { send });
  return { providerSessionId: made.provider_session_id, redirectUrl: made.url };
}

/** The coupon a code of duration once is taken off the first invoice by (the same amount the quote took off), on the intent. */
async function withFirstInvoiceCoupon(intent, send) {
  const discount = intent.session.first_invoice_discount;
  if (!discount) return intent;
  const coupon = await call(send, 'operation:create-coupon', {
    amount_off: discount.amount_cents,
    currency: discount.currency,
    duration: 'once',
    metadata: { adjustment_id: discount.adjustment_id },
  }, { idempotencyKey: `checkout-coupon:${discount.adjustment_id}:${discount.amount_cents}:${discount.currency}` });
  return { ...intent, session: { ...intent.session, discounts: [{ coupon: coupon.id }] } };
}

/**
 * Start ONE hosted Stripe Checkout Session for a whole cart (see priceACart for `items`), with the buyer's agreement in
 * `consent`. A cart of one item is exactly startAStripeCheckout of that item. A cart of more is a payment when nothing
 * repeats, else a subscription on the cart's one interval with the one-time items on its first invoice; every item keeps its
 * single checkout's line (its provider price when the line is that price's amount). The session names every item, so the
 * paid events grant each one (read-data/order-lines.mjs).
 */
export async function startAStripeCartCheckout(input, context = {}) {
  const cart = cartOf(input, buildCheckoutQuote);
  const send = sender(context, input);
  const reserved = await withSignedReservation(
    cartSessionIntentFromQuotes(cart.quotes, cart.totals, { success_url: input.success_url, cancel_url: input.cancel_url }, input.metadata),
    cart.rawQuotes, input, context,
  );
  const intent = await withFirstInvoiceCoupon(reserved, send);
  const session = await createHostedSession(intent, { send });
  return { ...cartMaterial(cart), providerSessionId: session.provider_session_id, redirectUrl: session.url };
}

/**
 * Price the sale and make the hosted Stripe Checkout Session the buyer is sent to. Needs the buyer's agreement to the
 * billing and legal terms in `consent`. Success and cancel addresses only say where the browser lands; access follows
 * the checked payment event. `metadata` (text keys and values) is carried onto the session and its subscription. A code of
 * duration once is taken off the first invoice by a coupon made for it (the same amount the quote took off).
 */
export async function startAStripeCheckout(input, context = {}) {
  const offers = offersOf(input);
  const adjustments = adjustmentsOf(input);
  const rawQuote = buildCheckoutQuote(offers, input, adjustments);
  const quote = serializeQuote(rawQuote);
  const send = sender(context, input);
  const reserved = await withSignedReservation(
    sessionIntentFromQuote(quote, { success_url: input.success_url, cancel_url: input.cancel_url }, input.metadata),
    [rawQuote], input, context,
  );
  const intent = await withFirstInvoiceCoupon(reserved, send);
  const session = await createHostedSession(intent, { send });
  return { ...checkoutMaterialFromQuote(quote), providerSessionId: session.provider_session_id, redirectUrl: session.url };
}

/**
 * Give a customer a credit on their next invoice: a negative balance transaction, which Stripe takes off the customer's next
 * invoices by itself. One credit per idempotency key, through the one send seam. Refuses before sending when the request is
 * malformed, and refuses the answer when Stripe did not book the credit asked for.
 */
export async function giveACustomerCredit(input, context = {}) {
  const { customer, amount_cents: amount, currency, description, idempotency_key: key } = input ?? {};
  if (typeof customer !== 'string' || !customer.trim()) throw new Error('customer names the Stripe customer the credit is for.');
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('amount_cents must be a whole number of cents above 0.');
  if (typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency)) throw new Error('currency must be a three-letter code.');
  if (typeof description !== 'string' || !description.trim() || description.length > 350) throw new Error('description says what the credit is for, in up to 350 characters.');
  if (typeof key !== 'string' || !key.trim() || key.length > 255) throw new Error('idempotency_key is required, up to 255 characters, so a repeated ask makes one credit.');
  const booked = await call(sender(context, input), 'operation:create-customer-balance-transaction', {
    amount: -amount,
    currency: currency.toLowerCase(),
    description: description.trim(),
  }, { ref: customer.trim(), idempotencyKey: key.trim() });
  if (booked.amount !== -amount) throw new Error(`Stripe booked ${booked.amount} for this credit, not ${-amount}.`);
  return { balance_transaction: booked.id, customer: customer.trim(), credit_cents: amount, currency: booked.currency, ending_balance: booked.ending_balance };
}

/** A hosted checkout whose money goes to someone the person pays, with the person's fee kept back. */
export async function startAPayeeCheckout(input, context = {}) {
  const offers = offersOf(input);
  const offer = offers.find(item => item.id === input.offer_id);
  if (!offer) throw new Error(`Offer ${input.offer_id} is not one of your offers.`);
  const option = offer.price_options.find(item => item.id === input.price_option_id);
  if (!option) throw new Error(`Price ${input.price_option_id} is not one of ${offer.id}'s prices.`);
  const subject = destinationCheckoutSubject({
    offer, option, payee_account: input.payee_account ?? null, fee: input.fee ?? null,
    payer_ref: input.payer_ref, success_url: input.success_url, cancel_url: input.cancel_url, metadata: input.metadata ?? {},
  });
  const session = await call(sender(context, input), 'operation:create-session', subject, { idempotencyKey: input.idempotency_key });
  return { providerSessionId: session.id, redirectUrl: session.url, platform_fee_cents: subject.metadata.platform_fee_cents ?? '0' };
}

export const lookUpAStripeCheckout = async (input, context = {}) => readHostedSession(input, { send: sender(context, input) });
export const findACompletedStripeCheckout = async (input, context = {}) => findCompletedHostedSession(input, { send: sender(context, input) });
export const scheduleLaterPayments = async (input, context = {}) => createSubscriptionSchedule(input, { send: sender(context, input) });
export const countAPaidInstallment = async (input, context = {}) => advanceInstallment(input, { send: sender(context, input) });
export const cancelAStripeSubscription = async (input, context = {}) => cancelSubscription(input, { send: sender(context, input) });
export const openABillingPage = async (input, context = {}) => openBillingPage(input, { send: sender(context, input) });
export const showOnePurchaseBilling = async (input, context = {}) => readBillingPage(input, { send: sender(context, input) });
/** Every completed checkout since a time, and every subscription that ended since a time: what a seller follows up. */
export const listCompletedStripeCheckouts = async (input, context = {}) => listCompletedHostedSessions(input, { send: sender(context, input) });
export const listEndedStripeSubscriptions = async (input, context = {}) => listEndedSubscriptions(input, { send: sender(context, input) });

/**
 * Stripe events of the kinds the event map names, from a time, as the payment rows the webhook check would keep for the
 * same events (see list-stripe-events.mjs). Nothing is kept here; the caller keeps each row once by its id.
 */
export const listStripeEventsAsPaymentEvents = async (input, context = {}) => listStripeEvents(input, {
  send: sender(context, input),
  eventMap: input.event_map ?? webhookEventMap,
});
export const tagAStripeSubscription = async (input, context = {}) => updateSubscriptionMetadata(input, { send: sender(context, input) });

/** One lasting payment link per priced option of every offer, the plan-management page, and the percent-off codes. */
export async function setUpStripePaymentLinks(input, context = {}) {
  const offers = offersOf(input);
  const adjustments = adjustmentsOf(input);
  return ensureOfferPaymentLinks({
    offers,
    adjustments: adjustments.filter(adjustment => adjustment.state === 'active'),
    owner: input.owner,
    afterPaymentUrl: input.after_payment_url,
    retireLinksWhere: input.retire_links_where ?? [],
    portal: input.portal ?? 'keep',
    apply: input.apply === true,
    send: sender(context, input),
  });
}

/** One Stripe price per priced option of every offer, on the offer's product, and nothing else; dry unless `apply`. */
export async function setUpStripePrices(input, context = {}) {
  return ensureOfferPrices({ offers: offersOf(input), owner: input.owner, apply: input.apply === true, send: sender(context, input) });
}

/**
 * Check a Stripe webhook the way Stripe documents it (the replay window and the signature, with the person's signing
 * secret) and read it as payment events. Nothing unchecked is kept: an event that fails any step comes back with its
 * reason and no records. A paid invoice is read for its PaymentIntent only after its signature is verified; a failed read
 * throws, so the webhook answers with an error and Stripe sends it again.
 */
export async function checkAStripeEvent(input, context = {}) {
  const secret = context.secrets?.webhookSecret ?? heldKey(WEBHOOK_SECRET_DESCRIPTOR, context.readKey);
  const checked = verifyStripeWebhookSignature({
    payload: input.payload,
    header: input.signature_header,
    secret,
    toleranceSeconds: input.tolerance_seconds,
    nowSeconds: input.now_seconds,
  });
  if (!checked.admitted) return { admitted: false, reason: checked.reason, payment_event: null };
  const invoice = invoiceNeedingPaymentIntent(checked.stripeEvent);
  const paymentIntent = invoice ? await invoicePaymentIntent(invoice, sender(context, input)) : null;
  const mapped = mapStripeWebhookEvent(checked.stripeEvent, input.event_map ?? webhookEventMap, paymentIntent);
  if (!mapped) return { admitted: false, reason: 'unmapped-event-type', payment_event: null };
  return {
    admitted: true,
    event_kind: mapped.event_kind,
    payment_event: paymentEventNamedBy(mapped),
  };
}

/**
 * A completed checkout as the Stripe event it stands for: the same `checkout.session.completed` shape the webhook check
 * maps, so the one DATA map (webhook-event-map.json) is the only place that knows Stripe's words. Its id comes
 * from the checkout, so reading the same checkout again names the same record.
 */
function checkoutAsStripeEvent(checkout) {
  return {
    id: `checkout:${checkout.provider_session_id}`,
    type: 'checkout.session.completed',
    created: checkout.created,
    data: { object: {
      id: checkout.provider_session_id,
      mode: checkout.payment_mode,
      payment_intent: checkout.payment_intent,
      invoice: checkout.invoice_id,
      amount_total: checkout.amount_total_cents,
      currency: checkout.currency,
      // A listed session is a completed one: it holds money when it charged anything, and none is owed when it charged 0.
      payment_status: checkout.quote_metadata ? checkout.payment_status : checkout.order_receipt ? checkout.order_receipt.payment_status : checkout.amount_total_cents > 0 ? 'paid' : 'no_payment_required',
      subscription: checkout.subscription_id,
      customer_details: { email: checkout.customer_email },
      metadata: {
        ...checkout.order_receipt,
        ...checkout.quote_metadata,
        offer_id: checkout.offer_id,
        ...(checkout.price_option_id ? { price_option_id: checkout.price_option_id } : {}),
        ...(checkout.journey_visitor ? { journey_visitor: checkout.journey_visitor } : {}),
      },
    } },
  };
}

/**
 * Every completed Stripe checkout since a time, as the payment events it stands for, returned in the answer (nothing is
 * kept here: the caller's AI keeps them where it keeps its records, and paid-access folds payment events into held
 * access by the buyer's email). An event's id comes from the checkout, so reading the same checkout again names the same
 * event. A checkout with no buyer email or no offer is left out, with the reason counted. Each event carries the
 * `pursuit_ids` of the offer it was bought under (the request's `offers` rows, matched by id or `earlier_ids`).
 */
export async function listCompletedCheckoutsAsPaymentEvents(input, context = {}) {
  const listed = await listCompletedHostedSessions(input, { send: sender(context, input) });
  const eventMap = input.event_map ?? webhookEventMap;
  const offerRows = input.offers ?? [];
  const pursuitsOf = new Map(offerRows.filter(row => Array.isArray(row.pursuit_ids) && row.pursuit_ids.length)
    .flatMap(row => [row.id, ...(Array.isArray(row.earlier_ids) ? row.earlier_ids : [])].map(id => [id, row.pursuit_ids])));
  const left = { no_buyer_email: 0, no_offer: 0, not_mapped: 0 };
  const events = new Map();
  for (const checkout of listed.checkouts) {
    if (!checkout.customer_email) { left.no_buyer_email += 1; continue; }
    if (!checkout.offer_id) { left.no_offer += 1; continue; }
    const event = checkoutAsStripeEvent(checkout);
    // A subscription Checkout that charged is keyed by its first invoice's PaymentIntent, read here; a failed read throws.
    const invoice = invoiceNeedingPaymentIntent(event);
    const mapped = mapStripeWebhookEvent(event, eventMap, invoice ? await invoicePaymentIntent(invoice, sender(context, input)) : null);
    if (!mapped) { left.not_mapped += 1; continue; }
    const paidOffers = mapped.attributes.order_lines?.map(line => line.offer_id) ?? [checkout.offer_id];
    const pursuits = [...new Set(paidOffers.flatMap(offerId => pursuitsOf.get(offerId) ?? []))];
    const row = paymentEventNamedBy(mapped);
    events.set(row.id, { ...row, ...(pursuits.length ? { pursuit_ids: pursuits } : {}) });
  }
  return { events: [...events.values()], left_out: left, complete: listed.complete, next_created_after_unix: listed.next_created_after_unix };
}

/** Whether the money a buyer actually paid is a price the offer declares (and, when given, the quoted one). */
export function checkWhatWasPaid(input) {
  const offers = offersOf(input, { includeSuperseded: true });
  const offer = offers.find(item => item.id === input.offer_id);
  if (!offer) throw new Error(`Offer ${input.offer_id} is not one of your offers.`);
  const paid = { amountCents: input.paid?.amountCents, currency: input.paid?.currency };
  try {
    assertPaidAmountMatchesOffer(offer, paid);
  } catch (error) {
    return { matches: false, reason: error.message };
  }
  if (input.quoted && !paidAmountMatchesSignedQuote(offer, paid, input.quoted)) {
    return { matches: false, reason: `Paid ${paid.amountCents} ${normalizePaidCurrency(paid.currency)} does not match the quoted ${input.quoted.amountCents}.` };
  }
  return { matches: true, reason: '' };
}

/** The offers a buyer may see, given the access they already hold and the person's eligibility rules. */
export function showOffersForABuyer(input) {
  const offers = offersOf(input);
  const rules = (input.rules ?? []).map(row => ({ kind: 'offer-eligibility-rule', ...row }));
  const { offers: visible, decisions } = applyOfferEligibility(offers, input.held_access_refs ?? [], rules);
  return { offers: visible, decisions };
}

/** A person to pay through Stripe: their account (made when none is named), what Stripe still needs, and the onboarding page. */
export async function setUpSomeoneIPay(input, context = {}) {
  const send = sender(context, input);
  const account = input.account
    ? await call(send, 'operation:read-connected-account', null, { ref: input.account })
    : await call(send, 'operation:create-connected-account', payeeAccountSubject({
      settings: input.settings, email: input.email, owner: input.owner, payee_ref: input.payee_ref,
    }), { idempotencyKey: input.idempotency_key });
  const link = await call(send, 'operation:create-account-link', onboardingLinkSubject({
    account: account.id, refresh_url: input.refresh_url, return_url: input.return_url,
  }));
  return { account: account.id, readiness: payeeReadiness(account), onboarding_url: link.url };
}

/**
 * Pay a share on from the person's own Stripe balance to someone they pay. This moves money, so it needs the person's
 * explicit `confirm_moves_money: true` in the same request, and the key.
 */
export async function paySomeoneAShare(input, context = {}) {
  if (input.confirm_moves_money !== true) {
    throw new Error('This pays real money out of your Stripe balance. Send confirm_moves_money: true to go ahead.');
  }
  const transfer = await call(sender(context, input), 'operation:create-transfer', shareTransferSubject(input), { idempotencyKey: input.idempotency_key });
  return { transfer: transfer.id, amount_cents: transfer.amount, currency: transfer.currency, destination: transfer.destination };
}

/**
 * Build the later payments of a schedule at Stripe in TEST MODE and report what Stripe says it will charge and when.
 * The key is the person's held test key; anything that is not a test key is refused before a request is built.
 */
export async function rehearseASchedule(input, context = {}) {
  return rehearseAPaymentSchedule(input, testSender(context));
}

/**
 * Make a subscription in Stripe TEST MODE and open its billing page, to see that the billing page comes back for a real
 * subscription at Stripe. The key is the person's held test key; anything that is not a test key is refused first.
 */
export async function rehearseABillingPageInTestMode(input, context = {}) {
  return rehearseABillingPage(input, testSender(context));
}

/**
 * Drive one payment through its life in Stripe TEST MODE, one step per run (pay, advance the clock, refund, cancel,
 * remove), so the seller's own webhook can be watched at each step. The key is the person's held test key; anything that
 * is not a test key is refused first.
 */
export async function rehearseAPaymentInTestMode(input, context = {}) {
  return rehearseAPayment(input, testSender(context));
}

// `seller_connection` and `secret_name` are the engine's: they name the key the row mounts, and are not inputs of the read,
// which refuses any input its row of read-data/stripe-read-shapes.json does not name.
const readInputOf = ({ seller_connection: _connection, secret_name: _named, ...input }) => input;

/** The promotion codes of the account (one by its code, or those active or not), with the coupon each gives. Reads only. */
export const readStripePromotionCodes = async (input, context = {}) => readStripeObjects('read:promotion-codes', readInputOf(input), { send: sender(context, input) });
/** The same read against the person's Stripe test account; a key that is not a test key is refused first. */
export const readStripePromotionCodesInTestMode = async (input, context = {}) => readStripeObjects('read:promotion-codes', readInputOf(input), { send: testSender(context) });

export { observeLiveUsage } from './live-usage.mjs';
export { reportResourceUsage, readResourceUsageReport, reconcileResourceUsageReport, cancelPreparedResourceUsageReport } from './resource-usage-reporting.mjs';
