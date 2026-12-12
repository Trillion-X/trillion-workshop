// tools/take-payments/do-work/ensure-offer-payment-links.mjs
//
// Make Stripe hold one lasting payment link for every priced option of every commercial-offer row, plus the
// plan-management page and any checkout-code-adjustment codes, and return only the public addresses. Offers stay
// DATA: adding an offer or a price option is one row in the seller's `commercial-offer` records, and this module never
// names an offer, a price or an app.
//
// A price option with `quantity` (or `seats`) { minimum, maximum } is sold with a count the buyer picks at checkout
// (Stripe's adjustable quantity); every other option sells one. A subscription option's `trial_days` gives that many
// free days before the first charge, and an offer's `checkout_note` is shown beside the pay button; its `charges` entry
// on day 0 is sold as a one-time item paid at checkout (chargedToday). After paying, the buyer goes to the offer's
// `post_purchase_route_path` read against `afterPaymentUrl` (the address's root when the row names none).
//
// Why payment links: a link is created once, while the caller briefly holds a Stripe key, and then works with
// no key at all. A public address that must never hold a provider key (a fixed redirect) can still sell every
// offer row.
//
// Every call is built by `call` (build-provider-request.mjs) from `read-data/provider-operation-map.json` rows and
// handed to the caller's `send`, which binds the credential and returns the decoded JSON reply (throwing on a non-2xx
// reply). This module holds no secret and makes no network call itself.
//
// Idempotent: a price is found again by its lookup key (the price option id), a link by its metadata, a
// promotion code by its code (one made from a row no row lists any more stops being usable), the billing page by its
// metadata (its features brought up to the offers each setup). The billing page lets a buyer change plan among the
// business's own subscription prices, the same prices the links sell. Webhook endpoints are not made here (README,
// Money rules).
//
//   ensureOfferPaymentLinks({ offers, codeOffers, adjustments, owner, afterPaymentUrl, send, retireLinksWhere, portal, apply })
//   (codeOffers: the offer rows a code may come off, sold or not, so a code keeps working for people already on an offer
//   no longer sold; `offers` when left out)
//   portal: 'keep' (the default) never writes a billing page the business already has; 'reconcile' reads its features and
//   reports the difference, and writes them only when apply is true. A billing page made fresh by this setup gets plan
//   changes; an existing one gets them only through 'reconcile' with apply.
//   → { links: [{ offer_id, price_option_id, url }], retired: [url], portal_url, portal_configuration, portal: { mode, changes, applied }, codes: [{ code, active, used, max }], retired_codes: [code] }
//   ensureOfferCodes({ adjustments, offers, owner, send }) → { codes, retired }: only the codes, for a run that changes nothing else;
//   each code comes off only the products of the offers its row's applies_to.offer_ids (read as scope.offer_ids) names.
import { call } from '../../shared-code/src/build-provider-request.mjs';
import { quantityForCheckout } from './quantity-for-checkout.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import webhookEventMap from '../read-data/webhook-event-map.json' with { type: 'json' };
import { checkoutPaymentIntentMetadata } from './map-webhook-event.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Stripe's interval names for the offer row's `interval`; an unknown interval is refused, never guessed.
const INTERVALS = new Set(['day', 'week', 'month', 'year']);

/** Complete provider pages before reconciling a collection. A repeated/absent cursor is a failure, never completion. */
async function allPages(send, operationId, subject, keep = () => true) {
  const items = new Map();
  const cursors = new Set();
  let after;
  for (;;) {
    const page = await call(send, operationId, { ...subject, ...(after ? { starting_after: after } : {}) });
    if (!Array.isArray(page?.data)) throw new Error('The payment provider collection could not be read.');
    for (const item of page.data) {
      if (typeof item?.id !== 'string' || !item.id) throw new Error('A payment provider collection item has no identity.');
      if (keep(item)) items.set(item.id, item);
    }
    if (page.has_more !== true) return [...items.values()];
    const next = page.data.at(-1)?.id;
    if (!next || cursors.has(next)) throw new Error('The payment provider collection cursor did not advance.');
    cursors.add(next); after = next;
  }
}

/** Every priced option of every offer row, each with the fields Stripe needs; rows without a price are skipped. */
export function pricedOptions(offers) {
  const options = [];
  for (const offer of offers ?? []) {
    if (!object(offer) || typeof offer.id !== 'string') continue;
    for (const option of offer.price_options ?? []) {
      if (!Number.isInteger(option?.amount_cents) || option.amount_cents <= 0) continue;
      if (typeof option.id !== 'string' || typeof option.currency !== 'string') throw new Error(`${offer.id} has a price option without an id or currency.`);
      // Both names a row may give a repeating price ('subscription', and 'recurring' as the checkout quote also reads it).
      const recurring = option.payment_timing === 'subscription' || option.payment_timing === 'recurring';
      if (recurring && !INTERVALS.has(option.interval)) throw new Error(`${option.id} is a subscription without a day, week, month or year interval.`);
      quantityForCheckout(option); // Validate all quantities before any provider call.
      options.push({ offer, option, recurring });
    }
  }
  return options;
}

async function ensurePrice(send, owner, { offer, option, recurring }, productRef = productRefOf(offer)) {
  const found = (await call(send, 'operation:find-prices', { lookup_keys: [option.id], active: true, limit: 1, expand: ['data.product'] })).data?.[0];
  if (found && found.unit_amount === option.amount_cents && found.currency === option.currency.toLowerCase()
    && (found.recurring?.interval ?? null) === (recurring ? option.interval : null)) {
    // The product a buyer sees on the checkout page follows the offer row's words when the row is reworded.
    const shown = { name: offer.label, description: offer.summary || '' };
    if (object(found.product) && (found.product.name !== shown.name || (found.product.description ?? '') !== shown.description)) {
      await call(send, 'operation:update-product', shown, { ref: found.product.id });
    }
    return found;
  }
  // A changed amount gets a new price that takes the lookup key over; buyers already paying keep their old price. The
  // price goes on the product the offer already has (a sibling option's `provider_product_ref`), else on a new one.
  const product = productRef ?? (await call(send, 'operation:create-product', { name: offer.label, description: offer.summary || undefined, metadata: { owner, offer_id: offer.id } })).id;
  return call(send, 'operation:create-price', {
    product,
    unit_amount: option.amount_cents,
    currency: option.currency.toLowerCase(),
    ...(recurring ? { recurring: { interval: option.interval } } : {}),
    lookup_key: option.id,
    transfer_lookup_key: true,
    metadata: { owner, offer_id: offer.id, price_option_id: option.id },
  });
}

/** The provider product an offer's options already name (`provider_product_ref`), or null. */
function productRefOf(offer) {
  const refs = [...new Set((offer.price_options ?? []).map(option => option?.provider_product_ref).filter(ref => typeof ref === 'string' && ref))];
  if (refs.length > 1) throw new Error(`${offer.id} names more than one provider product (${refs.join(', ')}); one offer sells on one product.`);
  return refs[0] ?? null;
}

/**
 * One Stripe price per priced option of every offer row, found again by its lookup key (the option id) or made on the
 * offer's product, keeping that product's name and description in step with the offer (no payment link, billing page or
 * code). The answer is what the caller keeps on each option: `provider_product_ref` and `provider_price_ref`. With
 * `apply` false nothing is written: each option says whether its price is already held or would be made.
 */
export async function ensureOfferPrices({ offers, owner, send, apply = false }) {
  if (typeof owner !== 'string' || !owner) throw new Error('owner names whose Stripe objects these are.');
  if (typeof send !== 'function') throw new Error('send delivers one built request and returns its decoded reply.');
  const prices = [];
  // The product each offer's prices go on: the one its options name, else the one this run made for its first price.
  const productOf = new Map();
  for (const priced of pricedOptions(offers)) {
    const { offer, option, recurring } = priced;
    if (!apply) {
      const found = (await call(send, 'operation:find-prices', { lookup_keys: [option.id], active: true, limit: 1 })).data?.[0];
      const same = found && found.unit_amount === option.amount_cents && found.currency === option.currency.toLowerCase()
        && (found.recurring?.interval ?? null) === (recurring ? option.interval : null);
      prices.push({ offer_id: offer.id, price_option_id: option.id, amount_cents: option.amount_cents, interval: recurring ? option.interval : null, held: Boolean(same), ...(same ? { provider_price_ref: found.id, provider_product_ref: found.product } : {}) });
      continue;
    }
    const price = await ensurePrice(send, owner, priced, productRefOf(offer) ?? productOf.get(offer.id) ?? null);
    const product = typeof price.product === 'string' ? price.product : price.product?.id;
    if (product && !productOf.has(offer.id)) productOf.set(offer.id, product);
    if (price.unit_amount !== option.amount_cents) throw new Error(`Stripe holds ${price.id} at ${price.unit_amount}, not the row's ${option.amount_cents}.`);
    prices.push({ offer_id: offer.id, price_option_id: option.id, amount_cents: option.amount_cents, interval: recurring ? option.interval : null, held: true, provider_price_ref: price.id, provider_product_ref: product });
  }
  return { prices };
}

/** The recurring prices of each product the offers sell, for the billing page's plan change (keyed by product id). */
function addPlanPrice(planPrices, price) {
  const product = typeof price.product === 'string' ? price.product : price.product?.id;
  if (!product) throw new Error(`Price ${price.id} has no product to change a plan within.`);
  planPrices.set(product, [...(planPrices.get(product) ?? []), price.id]);
}

/** The billing page's plan change: each product's own recurring prices, or off when the business sells no subscription. */
function planChanges(planPrices) {
  if (!planPrices.size) return { enabled: false };
  return {
    enabled: true,
    default_allowed_updates: ['price'],
    proration_behavior: 'create_prorations',
    products: [...planPrices].map(([product, prices]) => ({ product, prices: [...new Set(prices)].sort() })),
  };
}

// Stripe's billing page changes a subscription among at most this many products (Stripe's API reference for the
// portal's subscription_update feature). Checked only where this setup would write plan changes.
const PLAN_CHANGE_PRODUCT_LIMIT = 10;

// The billing page's features as this setup wants them.
const billingPageFeatures = planPrices => ({
  subscription_cancel: { enabled: true, mode: 'at_period_end' },
  payment_method_update: { enabled: true },
  invoice_history: { enabled: true },
  subscription_update: planChanges(planPrices),
});

// The features as Stripe holds them, flattened to the fields this setup sets, so two configurations compare field by field.
function flatFeatures(features = {}) {
  const plan = features.subscription_update ?? {};
  const flat = {
    'subscription_cancel.enabled': features.subscription_cancel?.enabled === true,
    'subscription_cancel.mode': features.subscription_cancel?.mode ?? null,
    'payment_method_update.enabled': features.payment_method_update?.enabled === true,
    'invoice_history.enabled': features.invoice_history?.enabled === true,
    'subscription_update.enabled': plan.enabled === true,
  };
  if (plan.enabled === true) {
    flat['subscription_update.products'] = (plan.products ?? []).map(item => `${item.product}:${[...(item.prices ?? [])].sort().join(',')}`).sort();
    flat['subscription_update.default_allowed_updates'] = [...(plan.default_allowed_updates ?? [])].sort();
    flat['subscription_update.proration_behavior'] = plan.proration_behavior ?? null;
  }
  return flat;
}

/** Each field that differs between the configuration Stripe holds and the one this setup wants: { field, from, to }. */
export function featureChanges(current, wanted) {
  const now = flatFeatures(current);
  const want = flatFeatures(wanted);
  return Object.keys(want)
    .filter(field => JSON.stringify(now[field] ?? null) !== JSON.stringify(want[field]))
    .map(field => ({ field, from: now[field] ?? null, to: want[field] }));
}

/**
 * The owner's billing page, by the portal mode: a page made fresh gets the features; an existing one is kept as it is
 * unless 'reconcile' is asked, and then it is written only when apply is true.
 * → { url, configuration, portal: { mode, changes, applied } }
 */
async function billingPage({ portals, portal, apply, features, owner, send }) {
  const [existing] = portals;
  if (!existing) {
    const made = await call(send, 'operation:create-portal-configuration', { features, login_page: { enabled: true }, metadata: { owner } });
    return { url: made.login_page?.url ?? null, configuration: made.id, portal: { mode: 'created', changes: [], applied: true } };
  }
  if (portal !== 'reconcile') return { url: existing.login_page?.url ?? null, configuration: existing.id, portal: { mode: 'kept', changes: [], applied: false } };
  const current = await call(send, 'operation:read-portal-configuration', {}, { ref: existing.id });
  const changes = featureChanges(current.features, features);
  if (!apply || !changes.length) return { url: current.login_page?.url ?? null, configuration: existing.id, portal: { mode: 'reconciled', changes, applied: false } };
  const updated = await call(send, 'operation:update-portal-configuration', { features }, { ref: existing.id });
  return { url: updated.login_page?.url ?? null, configuration: existing.id, portal: { mode: 'reconciled', changes, applied: true } };
}

/** What a subscription option takes at checkout before its trial ends (`charges` entry on day 0), in cents, or 0. */
export function chargedToday(option) {
  const today = (option?.charges ?? []).find(charge => charge?.days_after_signup === 0);
  return option?.payment_timing === 'subscription' && Number.isInteger(today?.amount_cents) && today.amount_cents > 0 ? today.amount_cents : 0;
}

async function ensureLink(send, owner, afterPaymentUrl, priced, price, existing) {
  const { offer, option, recurring } = priced;
  const quantity = quantityForCheckout(option);
  const quantityShape = quantity ? JSON.stringify(quantity) : null;
  // A subscription whose `charges` take something on the day it starts sells that amount as a second, one-time item,
  // paid at checkout while the trial runs; taking it off the first renewal is the follow-up's (README).
  const today = recurring ? chargedToday(option) : 0;
  const todayPrice = today ? await ensurePrice(send, owner, { offer, option: { id: `${option.id}:today`, amount_cents: today, currency: option.currency }, recurring: false }) : null;
  const metadata = { owner, offer_id: offer.id, price_option_id: option.id, price: price.id, ...(quantityShape ? { quantity_shape: quantityShape } : {}), ...(todayPrice ? { today_price: todayPrice.id } : {}) };
  // A subscription option with `trial_days` starts with that many free days; an offer's `checkout_note` is the line
  // the buyer reads beside the pay button (what they agree to by paying).
  const trial = recurring && Number.isInteger(option.trial_days) && option.trial_days > 0 ? { trial_period_days: option.trial_days } : {};
  const note = typeof offer.checkout_note === 'string' && offer.checkout_note ? { custom_text: { submit: { message: offer.checkout_note } } } : {};
  const settings = {
    allow_promotion_codes: true,
    ...note,
    // The offer catalog can include in-person services. Stripe Managed Payments accepts only
    // eligible automated digital products, so these links use ordinary Stripe Payments.
    managed_payments: { enabled: false },
    after_completion: { type: 'redirect', redirect: { url: new URL(offer.post_purchase_route_path || '/', afterPaymentUrl).href } },
    // Collect a card even when a trial or promotion makes today's total zero, so the subscription can renew; one-time
    // payments always make a customer so a refund can be traced back to the buyer.
    ...(recurring
      ? { payment_method_collection: 'always', subscription_data: { ...trial, metadata: { owner, offer_id: offer.id, price_option_id: option.id } } }
      : { customer_creation: 'always', payment_intent_data: { metadata: { owner, offer_id: offer.id, price_option_id: option.id, ...checkoutPaymentIntentMetadata(webhookEventMap) } } }),
  };
  const found = existing.find(link => link.metadata?.owner === owner && link.metadata?.price === price.id);
  if (found && ((found.metadata?.quantity_shape ?? null) === quantityShape) && (found.metadata?.today_price ?? null) === (todayPrice?.id ?? null)) {
    return call(send, 'operation:update-payment-link', {
      allow_promotion_codes: settings.allow_promotion_codes, after_completion: settings.after_completion, ...note,
      ...(recurring ? { payment_method_collection: 'always' } : {}),
      ...(recurring && trial.trial_period_days ? { subscription_data: { trial_period_days: trial.trial_period_days } } : {}),
    }, { ref: found.id });
  }
  // A price option that sells a quantity lets the buyer pick how many at checkout.
  const adjustable = quantity ? { adjustable_quantity: { enabled: true, ...quantity } } : {};
  return call(send, 'operation:create-payment-link', { line_items: [{ price: price.id, quantity: quantity?.minimum ?? 1, ...adjustable }, ...(todayPrice ? [{ price: todayPrice.id, quantity: 1 }] : [])], metadata, ...settings });
}

// What a code adjustment (as read-data/read-code-adjustments.ts reads its row) takes off, as Stripe coupon fields:
// `{ kind: 'percent', percent }` (1 to 100) or `{ kind: 'amount_cents', amount_cents, currency }` (a fixed amount in the
// currency's smallest unit).
const COUPON_FIELDS = {
  percent: ({ percent }) => (percent > 0 && percent <= 100 ? { percent_off: percent } : null),
  amount_cents: ({ amount_cents: cents, currency }) => (Number.isInteger(cents) && cents > 0 && typeof currency === 'string' && currency ? { amount_off: cents, currency: currency.toLowerCase() } : null),
};

const sameSet = (a, b) => Array.isArray(a) && a.length === b.length && [...a].sort().every((item, index) => item === b[index]);
const stableJson = value => Array.isArray(value) ? `[${value.map(stableJson).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
    : JSON.stringify(value);
const idempotencyKey = value => `1f:${makeHashCodeHexFromBytes(new TextEncoder().encode(stableJson(value)))}`;

function normalizeRestrictions(value, provider = false) {
  if (value !== undefined && !object(value)) throw new Error('Code restrictions must be an object.');
  const restrictions = value ?? {};
  if (restrictions.first_time_transaction !== undefined && typeof restrictions.first_time_transaction !== 'boolean' && !(provider && ['true', 'false'].includes(restrictions.first_time_transaction))) throw new Error('first_time_transaction must be true or false.');
  const amount = restrictions.minimum_amount;
  if (amount !== undefined && amount !== null && (!Number.isSafeInteger(Number(amount)) || Number(amount) < 0)) throw new Error('minimum_amount must be a nonnegative whole amount.');
  const currency = restrictions.minimum_amount_currency;
  if ((amount !== undefined && amount !== null && Number(amount) > 0) && (typeof currency !== 'string' || !currency)) throw new Error('minimum_amount_currency is required with minimum_amount.');
  return {
    compare: {
      first_time_transaction: restrictions.first_time_transaction === true || provider && restrictions.first_time_transaction === 'true',
      minimum_amount: amount == null ? null : Number(amount),
      minimum_amount_currency: amount == null || Number(amount) === 0 ? null : currency.toLowerCase(),
    },
    payload: {
      ...(restrictions.first_time_transaction === true ? { first_time_transaction: true } : {}),
      ...(amount != null && Number(amount) > 0 ? { minimum_amount: Number(amount), minimum_amount_currency: currency.toLowerCase() } : {}),
    },
  };
}

function validCouponTerms(adjustment) {
  const duration = adjustment.duration ?? 'forever';
  if (!['forever', 'once', 'repeating'].includes(duration)) throw new Error(`Code ${adjustment.code} has an unsupported coupon duration.`);
  if (duration === 'repeating' && (!Number.isInteger(adjustment.duration_in_months) || adjustment.duration_in_months < 1)) {
    throw new Error(`Code ${adjustment.code} needs duration_in_months as a positive whole month count for a repeating coupon.`);
  }
  if (duration !== 'repeating' && adjustment.duration_in_months !== undefined) throw new Error(`Code ${adjustment.code} may set duration_in_months only for a repeating coupon.`);
  if (adjustment.max_redemptions !== undefined && (!Number.isSafeInteger(adjustment.max_redemptions) || adjustment.max_redemptions < 1)) {
    throw new Error(`Code ${adjustment.code} needs a positive whole max_redemptions value.`);
  }
  return duration;
}

// The products a row's code may take money off: those of the offers its `scope.offer_ids` (the row's applies_to) names, found by their
// price options' lookup keys. A Stripe coupon with no products comes off everything a checkout sells, so a 100% code
// meant for one offer made every other offer free; a row that names no offer, or offers with no price on sale, is refused.
// Stripe's reusable promotion code can target products, not individual prices or access refs.
// A narrower internal scope cannot safely be projected onto that provider object.
function assertRepresentableCodeScopes(adjustments) {
  for (const adjustment of adjustments) {
    if (adjustment.scope?.price_option_ids?.length || adjustment.scope?.access_refs?.length) {
      throw new Error(`Code ${adjustment.code} has a price-option or access scope that Stripe reusable promotion codes cannot enforce. Use a scoped hosted checkout instead.`);
    }
  }
}

async function productsFor(send, offers, adjustment) {
  const ids = adjustment.scope?.offer_ids;
  if (!Array.isArray(ids) || !ids.length) throw new Error(`Code ${adjustment.code} names no offer in applies_to.offer_ids, so it would come off every offer.`);
  const keys = pricedOptions((offers ?? []).filter(offer => ids.includes(offer?.id))).map(row => row.option.id);
  const products = new Set();
  for (let at = 0; at < keys.length; at += 10) {
    for (const price of (await call(send, 'operation:find-prices', { lookup_keys: keys.slice(at, at + 10), active: true, limit: 10 })).data ?? []) {
      products.add(typeof price.product === 'string' ? price.product : price.product?.id);
    }
  }
  if (!products.size) throw new Error(`Code ${adjustment.code} names offers with no price on sale: ${ids.join(', ')}.`);
  return [...products].sort();
}

async function ensureCode(send, owner, adjustment, offers) {
  const off = COUPON_FIELDS[adjustment.adjustment?.kind]?.(adjustment.adjustment) ?? null;
  if (!off) throw new Error(`Code ${adjustment.code} needs a percent adjustment between 1 and 100, or an amount_cents adjustment with a whole positive amount_cents and a currency.`);
  const duration = validCouponTerms(adjustment);
  const restrictions = normalizeRestrictions(adjustment.restrictions);
  const desiredMax = Number.isInteger(adjustment.max_redemptions) ? adjustment.max_redemptions : null;
  const products = await productsFor(send, offers, adjustment);
  const matches = await allPages(send, 'operation:find-promotion-codes', { code: adjustment.code, limit: 100, expand: ['data.promotion.coupon.applies_to'] });
  if (matches.some(code => code.active && code.metadata?.owner !== owner)) throw new Error(`Code ${adjustment.code} is active under another Stripe integration.`);
  const owned = matches.filter(code => code.metadata?.owner === owner && code.metadata?.adjustment_id === adjustment.id);
  if (matches.some(code => code.metadata?.owner === owner && code.metadata?.adjustment_id && code.metadata.adjustment_id !== adjustment.id)) throw new Error(`Code ${adjustment.code} is assigned to another adjustment in this integration.`);
  const newestFirst = [...owned].sort((a, b) => Number(b.metadata?.generation ?? 0) - Number(a.metadata?.generation ?? 0)
    || Number(b.created ?? 0) - Number(a.created ?? 0) || String(b.id).localeCompare(String(a.id)));
  const found = newestFirst.find(code => code.active) ?? newestFirst[0];
  const coupon = found?.promotion?.coupon;
  const foundMax = Number.isInteger(found?.max_redemptions) ? found.max_redemptions : null;
  const carriedUses = Number(found?.metadata?.redemptions_carried ?? 0);
  let used = carriedUses + Number(found?.times_redeemed ?? 0);
  const couponMatches = coupon && (coupon.percent_off == null ? null : Number(coupon.percent_off)) === (off.percent_off ?? null)
    && (coupon.amount_off == null ? null : Number(coupon.amount_off)) === (off.amount_off ?? null)
    && (coupon.currency ?? null) === (off.currency ?? null)
    && coupon.duration === duration
    && (coupon.duration_in_months == null ? null : Number(coupon.duration_in_months)) === (adjustment.duration_in_months ?? null)
    && (coupon.name ?? null) === (adjustment.label ?? adjustment.code)
    && sameSet(coupon.applies_to?.products, products);
  const codeMatches = found && couponMatches
    && normalizeRestrictions(found.restrictions, true).compare.first_time_transaction === restrictions.compare.first_time_transaction
    && normalizeRestrictions(found.restrictions, true).compare.minimum_amount === restrictions.compare.minimum_amount
    && normalizeRestrictions(found.restrictions, true).compare.minimum_amount_currency === restrictions.compare.minimum_amount_currency
    && (desiredMax === null ? foundMax === null : foundMax === Math.max(0, desiredMax - carriedUses));
  if (found && codeMatches) {
    const expired = Number.isFinite(found.expires_at) && found.expires_at > 0 && found.expires_at * 1000 <= Date.now();
    const exhausted = foundMax !== null && Number(found.times_redeemed ?? 0) >= foundMax || desiredMax !== null && used >= desiredMax;
    if (expired || exhausted) {
      if (found.active) await call(send, 'operation:update-promotion-code', { active: false }, { ref: found.id });
      return { ...found, active: false };
    }
    // A still-valid code this owner retired earlier comes back when its row lists it again.
    return found.active === false ? call(send, 'operation:update-promotion-code', { active: true }, { ref: found.id }) : found;
  }
  // A code whose coupon comes off other products (made before codes were scoped, or before the row's offers changed)
  // stops, and a code scoped to the row's offers takes its place with the uses it had left.
  if (found?.active) {
    const retired = await call(send, 'operation:update-promotion-code', { active: false }, { ref: found.id });
    if (retired.active !== false || !Number.isSafeInteger(retired.times_redeemed) || retired.times_redeemed < 0) throw new Error('The retired code redemption count could not be confirmed.');
    used = carriedUses + retired.times_redeemed;
  }
  const left = desiredMax === null ? null : desiredMax - used;
  if (left !== null && left < 1) return { ...found, active: false };
  const generation = Number(found?.metadata?.generation ?? 0) + 1;
  const predecessor = found?.id ?? 'initial';
  const terms = { ...off, duration, ...(duration === 'repeating' ? { duration_in_months: adjustment.duration_in_months } : {}), name: adjustment.label ?? adjustment.code, applies_to: { products }, restrictions: restrictions.compare, max_redemptions: desiredMax };
  const termsKey = { owner, adjustment_id: adjustment.id, predecessor, generation, terms };
  const madeCoupon = await call(send, 'operation:create-coupon', { ...off, duration, ...(duration === 'repeating' ? { duration_in_months: adjustment.duration_in_months } : {}), name: adjustment.label ?? adjustment.code, applies_to: { products }, metadata: { owner, adjustment_id: adjustment.id, generation: String(generation) } }, { idempotencyKey: idempotencyKey({ ...termsKey, object: 'coupon' }) });
  return call(send, 'operation:create-promotion-code', {
    promotion: { type: 'coupon', coupon: madeCoupon.id },
    code: adjustment.code,
    ...(left !== null ? { max_redemptions: left } : {}),
    // Stripe's own limits on who may use the code, as the row states them (first_time_transaction, minimum_amount).
    ...(Object.keys(restrictions.payload).length ? { restrictions: restrictions.payload } : {}),
    metadata: { owner, adjustment_id: adjustment.id, redemptions_carried: String(used), generation: String(generation), predecessor },
  }, { idempotencyKey: idempotencyKey({ ...termsKey, coupon: madeCoupon.id, object: 'promotion-code' }) });
}

/**
 * Stripe holds exactly the codes the rows list: each row's code is made (or brought back), coming off only the products
 * of the offers its row names (`offers` are the offer rows it may name), and a code this owner made from a row (its
 * metadata names an adjustment_id) that no row lists any more stops being usable. Codes made some other way (no
 * adjustment_id) are never touched.
 * → { codes: [{ code, active, used, max }], retired: [code] }
 */
export async function ensureOfferCodes({ adjustments = [], offers = [], owner, send }) {
  assertRepresentableCodeScopes(adjustments);
  const codes = [];
  for (const adjustment of adjustments) {
    const code = await ensureCode(send, owner, adjustment, offers);
    codes.push({ code: code.code, active: code.active, used: code.times_redeemed, max: code.max_redemptions });
  }
  const listed = new Set(adjustments.map(adjustment => adjustment.id));
  const retired = [];
  for (const code of await allPages(send, 'operation:find-promotion-codes', { active: true, limit: 100 }, code => code.metadata?.owner === owner && code.metadata?.adjustment_id && !listed.has(code.metadata.adjustment_id))) {
    await call(send, 'operation:update-promotion-code', { active: false }, { ref: code.id });
    retired.push(code.code);
  }
  return { codes, retired };
}

export async function ensureOfferPaymentLinks({ offers, codeOffers = offers, adjustments = [], owner, afterPaymentUrl, send, retireLinksWhere = [], portal = 'keep', apply = false }) {
  if (typeof owner !== 'string' || !owner) throw new Error('owner names whose Stripe objects these are.');
  if (typeof send !== 'function') throw new Error('send delivers one built request and returns its decoded reply.');
  if (portal !== 'keep' && portal !== 'reconcile') throw new Error('portal must be keep or reconcile.');
  assertRepresentableCodeScopes(adjustments);
  const options = pricedOptions(offers);
  const recurringOptions = options.filter(option => option.recurring).length;
  const portals = await allPages(send, 'operation:find-portal-configurations', { active: true, limit: 100 }, item => item.metadata?.owner === owner);
  // Refused before any Stripe call, and only where this setup would write plan changes: a fresh billing page, or an
  // existing one brought up by 'reconcile' with apply.
  if ((!portals[0] || (portal === 'reconcile' && apply)) && recurringOptions > PLAN_CHANGE_PRODUCT_LIMIT) {
    throw new Error(`Stripe's billing page changes plans among at most ${PLAN_CHANGE_PRODUCT_LIMIT} subscription prices; these offers sell ${recurringOptions}.`);
  }
  const retiredPattern = link => retireLinksWhere.some(pattern => Object.entries(pattern).every(([key, value]) => link.metadata?.[key] === value));
  const existingLinks = await allPages(send, 'operation:find-payment-links', { active: true, limit: 100 }, link => link.metadata?.owner === owner || retiredPattern(link));
  const links = [];
  const planPrices = new Map();
  for (const priced of options) {
    const price = await ensurePrice(send, owner, priced);
    const link = await ensureLink(send, owner, afterPaymentUrl, priced, price, existingLinks);
    links.push({ offer_id: priced.offer.id, price_option_id: priced.option.id, url: link.url, id: link.id });
    if (priced.recurring) addPlanPrice(planPrices, price);
  }
  // A link this owner made for an option no offer row has any more stops taking payments, as does any link matching
  // a `retireLinksWhere` metadata pattern (links an earlier setup made under other metadata). Past buyers keep what
  // they paid for; nobody new can pay through a link whose offer is gone.
  const current = new Set(links.map(link => link.id));
  const retired = [];
  for (const link of existingLinks) {
    if (current.has(link.id)) continue;
    await call(send, 'operation:update-payment-link', { active: false }, { ref: link.id });
    retired.push(link.url);
  }

  const { codes, retired: retiredCodes } = await ensureOfferCodes({ adjustments, offers: codeOffers, owner, send });

  const billing = await billingPage({ portals, portal, apply, features: billingPageFeatures(planPrices), owner, send });

  return { links: links.map(({ id, ...link }) => link), retired, portal_url: billing.url, portal_configuration: billing.configuration, portal: billing.portal, codes, retired_codes: retiredCodes };
}
