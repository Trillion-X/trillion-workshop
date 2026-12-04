// tools/traffic-attribution/do-work/journey.mjs
//
// The journey kit: what a client site's server uses to follow a visitor from a tracked link to a booking, a checkout and
// a paid sale, and to write each step to the pursuit's journey_steps table (read-data/journey-steps.sql). Every name and
// limit comes from read-data/journey.json and read-data/ad-return.json. The functions that touch the database take
// `query(sql, params)`, any pg-style client that resolves to { rows } (or the write's rowCount), so the site brings its own.
// A step is one plain object: visitor, touch_id, step, source, ref, joined_by, email_key, offer_id, value_cents.
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import settings from '../read-data/journey.json' with { type: 'json' };
import adReturn from '../read-data/ad-return.json' with { type: 'json' };
import consentSettings from '../read-data/consent.json' with { type: 'json' };

const CONSENT_COOKIE_NAME = new RegExp(consentSettings.cookie_name_pattern);
/** A caller names its site's consent cookie. The kit has no default name, so a missing one fails loudly. */
function requireConsentCookieName(name) {
  if (typeof name !== 'string' || !CONSENT_COOKIE_NAME.test(name)) throw new TypeError("consentCookieName is required: pass your site's consent cookie name");
}

const KEPT = new Set([...settings.kept_params, ...adReturn.click_ids]);
const COOKIE_VALUE = new RegExp(settings.cookie.value_pattern);
const REFERENCE = new RegExp(settings.stripe.client_reference_id.pattern);
const SHORT_ID_BYTES = 9;
const MAX_PARAM_LENGTH = 256;

const text = value => (typeof value === 'string' ? value.trim() : '');
const stepOf = fields => ({ visitor: null, touch_id: null, source: null, ref: null, joined_by: null, email_key: null, offer_id: null, value_cents: null, ...fields });
const webUrl = (value, message) => {
  let url;
  try { url = new URL(value); } catch { throw new TypeError(message); }
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw new TypeError(message);
  return url;
};
const hostOf = referer => {
  try { return referer ? new URL(referer).hostname : null; } catch { return null; }
};
const isCheckSource = source => source?.[settings.check.key] === settings.check.value;
const isProofSource = source => source?.[settings.proof.key] === settings.proof.value || settings.proof.sources.includes(source?.utm_source);
const pickKept = source => Object.fromEntries(Object.entries(source ?? {}).filter(([key, value]) => KEPT.has(key) && text(value)));

function cookieValue(cookieHeader, name) {
  for (const part of String(cookieHeader ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

function cookieString(visitor, cookie) {
  return [
    `${cookie.name}=${visitor}`,
    `Max-Age=${cookie.max_age_days * 86_400}`,
    `Path=${cookie.path}`,
    `SameSite=${cookie.same_site}`,
    cookie.http_only && 'HttpOnly',
    cookie.secure && 'Secure',
  ].filter(Boolean).join('; ');
}

/**
 * Whether the site's consent cookie says analytics consent was granted. The caller names the cookie (a site's own consent DATA);
 * without a name the default in read-data/consent.json applies. No cookie, or a denial, is no consent.
 */
export function consentGrantedOf(cookieHeader, consentCookieName) {
  requireConsentCookieName(consentCookieName);
  return cookieValue(cookieHeader, consentCookieName) === consentSettings.granted;
}

/**
 * The visitor's id from the request's cookie, kept as it is when it is well formed; otherwise a new id and its Set-Cookie.
 * Without consent (consentGrantedOf: the site's consent cookie, read-data/consent.json) there is no id and no cookie:
 * { visitor: null, setCookie: null }. The caller may pass consent to decide it instead.
 */
export function visitorOf(cookieHeader, cookie = settings.cookie, { consentCookieName, consent = consentGrantedOf(cookieHeader, consentCookieName) } = {}) {
  requireConsentCookieName(consentCookieName);
  if (!consent) return { visitor: null, setCookie: null };
  const kept = cookieValue(cookieHeader, cookie.name);
  if (kept && COOKIE_VALUE.test(kept)) return { visitor: kept, setCookie: null };
  const visitor = globalThis.crypto.randomUUID();
  return { visitor, setCookie: cookieString(visitor, cookie) };
}

/** The kept parameters of a page's address as its source, with the referrer's host and the landing path; {} when the address carries none. */
export function sourceOf(url, refererHeader) {
  let address;
  try { address = new URL(url, 'https://site.invalid'); } catch { return {}; }
  const source = {};
  for (const [key, value] of address.searchParams) {
    const clean = text(value);
    if (KEPT.has(key) && clean && clean.length <= MAX_PARAM_LENGTH) source[key] = clean;
  }
  if (Object.keys(source).length === 0) return {};
  const host = hostOf(refererHeader);
  if (host) source.referrer_host = host;
  source.landing_path = address.pathname;
  return source;
}

/** The visit step of a page request that came with a source, or null for a page reached with none. */
export function visitStep({ url, refererHeader, visitor = null }) {
  const source = sourceOf(url, refererHeader);
  if (Object.keys(source).length === 0 || isCheckSource(source)) return null;
  const touchId = text(source[settings.touch_param]) || null;
  return stepOf({ visitor, touch_id: touchId, step: 'visit', source, joined_by: touchId ? 'touch' : visitor ? 'cookie' : null });
}

/**
 * The visit step of one page view a person's browser told the site about (the beacon script, which says page_view and never
 * runs under an automated browser): a tracked view is its visit step as above, and an untracked view is still a visit,
 * kept with its landing path and the referring host, so a site can count every view and work out its sign-up rate. A page
 * read by a server, a watch or a crawler never runs the script, so it stays no visit (visitStep). A page check keeps nothing.
 * The visitor is whatever the caller read with consent (visitorOf): null without it.
 */
export function pageViewStep({ url, refererHeader, visitor = null }) {
  const source = sourceOf(url, refererHeader);
  if (Object.keys(source).length > 0) return visitStep({ url, refererHeader, visitor });
  let address;
  try { address = new URL(url, 'https://site.invalid'); } catch { return null; }
  const host = hostOf(refererHeader);
  return stepOf({ visitor, step: 'visit', source: { landing_path: address.pathname, ...(host ? { referrer_host: host } : {}) }, joined_by: visitor ? 'cookie' : null });
}

/**
 * Writes one step. A step with a ref already kept is not inserted again, but a field the kept step still lacks (email_key,
 * visitor, touch_id, offer_id, a source key) is filled from this one: a step kept from an incomplete source row joins its
 * person once the source is fixed. A value already set is never overwritten, and at and step never change. A ref in
 * journey_excluded_refs is never kept. A step is a proof's (is_proof) when its own source is a proof's, or when the database
 * already holds a proof step of the same visitor or the same email_key: a proof's later lead or sale is part of the proof.
 * Resolves to { kept }: true when a row was inserted or a field filled.
 */
export async function keepStep(query, step) {
  if (!Object.hasOwn(settings.steps, step?.step)) throw new TypeError('A step needs a kind that read-data/journey.json names.');
  if (isCheckSource(step.source)) return { kept: false };
  const row = stepOf(step);
  const params = [row.visitor, row.touch_id, row.step, row.source === null ? null : JSON.stringify(row.source), row.ref, row.joined_by, row.email_key, row.offer_id, row.value_cents, isProofSource(row.source)];
  const values = `SELECT $1::text, $2::text, $3::text, $4::jsonb, $5::text, $6::text, $7::text, $8::text, $9::bigint,
       ($10::boolean OR EXISTS (SELECT 1 FROM journey_steps p WHERE p.is_proof AND ((p.visitor IS NOT NULL AND p.visitor = $1::text) OR (p.email_key IS NOT NULL AND p.email_key = $7::text))))
     WHERE NOT EXISTS (SELECT 1 FROM journey_excluded_refs x WHERE x.ref = $5::text)`;
  if (row.ref === null) {
    const result = await query(`INSERT INTO journey_steps (visitor, touch_id, step, source, ref, joined_by, email_key, offer_id, value_cents, is_proof) ${values} ON CONFLICT DO NOTHING`, params);
    return { kept: (result.rowCount ?? result.affectedRows ?? 0) > 0 };
  }
  const result = await query(
    `INSERT INTO journey_steps (visitor, touch_id, step, source, ref, joined_by, email_key, offer_id, value_cents, is_proof) ${values}
     ON CONFLICT (step, ref) WHERE ref IS NOT NULL DO UPDATE SET
       visitor = COALESCE(journey_steps.visitor, EXCLUDED.visitor),
       touch_id = COALESCE(journey_steps.touch_id, EXCLUDED.touch_id),
       email_key = COALESCE(journey_steps.email_key, EXCLUDED.email_key),
       offer_id = COALESCE(journey_steps.offer_id, EXCLUDED.offer_id),
       source = COALESCE(journey_steps.source, '{}'::jsonb) || COALESCE(EXCLUDED.source, '{}'::jsonb)
     WHERE (journey_steps.visitor IS NULL AND EXCLUDED.visitor IS NOT NULL)
        OR (journey_steps.touch_id IS NULL AND EXCLUDED.touch_id IS NOT NULL)
        OR (journey_steps.email_key IS NULL AND EXCLUDED.email_key IS NOT NULL)
        OR (journey_steps.offer_id IS NULL AND EXCLUDED.offer_id IS NOT NULL)
        OR (EXCLUDED.source IS NOT NULL AND NOT (EXCLUDED.source <@ COALESCE(journey_steps.source, '{}'::jsonb)))`,
    params,
  );
  return { kept: (result.rowCount ?? result.affectedRows ?? 0) > 0 };
}

/**
 * Removes a proof's rows once they are proof.purge_after_hours old: the proof's steps, and the touches a proof made (a touch whose
 * source is a proof's, or whose steps are all proofs). A touch with a real step is never removed, and a real step is never
 * touched. Resolves to the rows each removed.
 */
export async function purgeProofRows(query) {
  const hours = settings.proof.purge_after_hours;
  const touches = await query(
    `DELETE FROM journey_touches t
     WHERE t.made_at < now() - make_interval(hours => $1::int)
       AND NOT EXISTS (SELECT 1 FROM journey_steps s WHERE s.touch_id = t.id AND NOT s.is_proof)
       AND (t.source->>$2::text = $3::text OR t.source->>'utm_source' = ANY($4::text[]) OR EXISTS (SELECT 1 FROM journey_steps s WHERE s.touch_id = t.id AND s.is_proof))`,
    [hours, settings.proof.key, settings.proof.value, settings.proof.sources],
  );
  const steps = await query('DELETE FROM journey_steps WHERE is_proof AND at < now() - make_interval(hours => $1::int)', [hours]);
  return { touches: touches.rowCount ?? touches.affectedRows ?? 0, steps: steps.rowCount ?? steps.affectedRows ?? 0 };
}

/**
 * The /go/:id route: finds the touch, keeps a click step and answers the redirect to the destination with the touch's UTM
 * fields and the touch id. Resolves to { status: 404 } for an unknown touch, and to { status: 503, retryAfter } when the
 * touch cannot be read (the database is unreachable). The click step is best effort: a failed write never holds the visitor
 * back. The visitor is `visitor` when given, else the cookie's, and only with consent (none otherwise, and no cookie is set).
 * When a site cannot read its consent settings, it can pass explicit `consent: false` without a name to redirect anonymously.
 */
export async function goRedirect(query, touchId, { visitor, cookieHeader, refererHeader, cookie = settings.cookie, consentCookieName, consent = consentGrantedOf(cookieHeader, consentCookieName) } = {}) {
  if (consent !== false || consentCookieName !== undefined) requireConsentCookieName(consentCookieName);
  let found;
  try {
    found = (await query('SELECT id, destination, source FROM journey_touches WHERE id = $1', [touchId])).rows[0];
  } catch {
    return { status: 503, location: null, setCookie: null, retryAfter: settings.retry_after_seconds };
  }
  if (!found) return { status: 404, location: null, setCookie: null };
  const host = hostOf(refererHeader);
  const source = pickKept(found.source);
  const minted = !consent || isCheckSource(source) ? { visitor: null, setCookie: null } : visitor ? { visitor, setCookie: null } : visitorOf(cookieHeader, cookie, { consentCookieName, consent: true });
  try {
    await keepStep(query, stepOf({ visitor: minted.visitor, touch_id: found.id, step: 'click', source: host ? { ...source, referrer_host: host } : source, joined_by: 'touch' }));
  } catch {
    // best effort: the visitor is redirected whether or not the click was kept
  }
  const location = new URL(found.destination);
  for (const [key, value] of Object.entries(source)) location.searchParams.set(key, value);
  location.searchParams.set(settings.touch_param, found.id);
  return { status: 302, location: location.toString(), setCookie: minted.setCookie };
}

/**
 * The beacon a static page posts its own address to (read-data/journey.json beacon): keeps the visit of an address on the
 * site's own origin and answers 204. A body that says page_view (the beacon script's) keeps every view (pageViewStep); one that
 * does not keeps only a tracked view. A foreign origin, an unreadable or oversized body, or a failed write keeps nothing and
 * still answers 204. Without consent the visit keeps its touch id only.
 */
export async function visitBeacon(query, { cookieHeader, body, siteOrigin, refererHeader, cookie = settings.cookie, consentCookieName, consent = consentGrantedOf(cookieHeader, consentCookieName) } = {}) {
  requireConsentCookieName(consentCookieName);
  const none = { status: 204, setCookie: null };
  if (typeof body !== 'string' || Buffer.byteLength(body) > settings.beacon.max_bytes) return none;
  let address;
  let pageView = false;
  try {
    const told = JSON.parse(body);
    const href = told.href;
    pageView = told.page_view === true;
    if (typeof href !== 'string') return none;
    address = new URL(href, siteOrigin);
    if (address.origin !== new URL(siteOrigin).origin) return none;
  } catch {
    return none;
  }
  if (isCheckSource(sourceOf(`${address.pathname}${address.search}`, refererHeader))) return none;
  const minted = visitorOf(cookieHeader, cookie, { consentCookieName, consent });
  const step = (pageView ? pageViewStep : visitStep)({ url: `${address.pathname}${address.search}`, refererHeader, visitor: minted.visitor });
  if (step) {
    try { await keepStep(query, step); } catch {
      // best effort, as the /go/ click
    }
  }
  return { status: 204, setCookie: minted.setCookie };
}

/** The Stripe Checkout Session fields that carry the visitor and the UTM source, within Stripe's limits; invalid characters are dropped. */
export function checkoutAttribution(visitor, source = {}) {
  const limits = settings.stripe;
  const reference = String(visitor ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, limits.client_reference_id.max_length);
  const metadata = {};
  for (const [key, value] of [[limits.visitor_key, visitor], ...Object.entries(pickKept(source))]) {
    if (Object.keys(metadata).length >= limits.metadata.max_keys) break;
    if (key.length > limits.metadata.max_key_length) continue;
    const clean = text(String(value ?? '')).slice(0, limits.metadata.max_value_length);
    if (clean) metadata[key] = clean;
  }
  return {
    ...(REFERENCE.test(reference) ? { client_reference_id: reference } : {}),
    ...(Object.keys(metadata).length ? { metadata } : {}),
  };
}

/** The email made into its key: the identity (tools/content-identity) of lower(trim(email)). The email itself is never kept. */
export function emailKey(email) {
  const clean = text(email).toLowerCase();
  return clean ? makeHashCodeHexFromBytes(new TextEncoder().encode(clean)) : null;
}

/**
 * The booking step from the /booked route, given the redirect's query as params: the TidyCal names in journey.json. The
 * ref is the provider's booking key when the template sends it, else the email's key with the start time. Null when there
 * is neither an email nor a visitor to keep the booking against.
 */
export function bookedStep({ params = {}, visitor = null }) {
  const names = settings.tidycal;
  const email_key = emailKey(params[names.email]);
  if (!email_key && !visitor) return null;
  const starts = text(params[names.starts]);
  const touchId = text(params[settings.touch_param]) || null;
  const providerKey = text(params[names.booking_key]);
  return stepOf({
    visitor,
    touch_id: touchId,
    step: 'booking',
    ref: providerKey || (email_key && starts ? `${email_key}:${starts}` : null),
    joined_by: touchId ? 'touch' : visitor ? 'cookie' : 'email',
    email_key,
    offer_id: text(params[names.type]) || null,
  });
}

/**
 * The booking step of a kept booking row ({ id, booker_email, starts_at, booking_type, status, offer_id? }): no visitor, its
 * email as the key, so the funnel joins it to the visitor whose lead step carried that email. A cancelled booking keeps no
 * step (null): the journey is written only for bookings that stand.
 */
export function bookingStepOf(row) {
  if (!row || text(row.status).toLowerCase() === 'cancelled') return null;
  return stepOf({
    step: 'booking',
    ref: text(row.id) || null,
    joined_by: 'email',
    email_key: emailKey(row.booker_email),
    offer_id: text(row.offer_id ?? row.booking_type) || null,
  });
}

/**
 * The lead step of a visitor who gave their email on the site (the "Book a call" card asks for it before the TidyCal
 * redirect). Keeps the email's key and the source's self-reported answer; the raw email and the name are never kept.
 */
export function leadStep({ visitor = null, email, offer_id = null, source = {}, self_reported = null }) {
  const email_key = emailKey(email);
  if (!email_key) throw new TypeError('A lead needs an email.');
  const kept = pickKept(source);
  const self = text(self_reported);
  return stepOf({
    visitor,
    step: 'lead',
    source: self ? { ...kept, self_reported: self } : kept,
    joined_by: visitor ? 'cookie' : 'email',
    email_key,
    offer_id: text(offer_id) || null,
  });
}

/**
 * The sale step from a paid Stripe Checkout Session: the visitor from journey metadata, never the account or attempt
 * reference, the email's key from the customer's email, the offer from metadata, and the amount in minor units.
 * Its ref is the session id, so a webhook delivered twice keeps one sale.
 */
export function saleStepOf(session) {
  const limits = settings.stripe;
  const metadata = session?.metadata ?? {};
  const visitor = text(metadata[limits.visitor_key]) || null;
  const email_key = emailKey(session?.customer_details?.email ?? session?.customer_email);
  return stepOf({
    visitor,
    step: 'sale',
    ref: text(session?.id) || null,
    joined_by: visitor ? limits.visitor_key : email_key ? 'email' : null,
    email_key,
    offer_id: text(metadata[limits.offer_key]) || null,
    value_cents: Number.isInteger(session?.amount_total) ? session.amount_total : null,
  });
}

/** Base64url without padding, the form a short id is written in; Web Crypto's bytes encode the same way in Node and in a Worker. */
function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * A tracked link's touch row (what tool:run-sql-in-my-database writes to journey_touches) and the short /go/ link that
 * sends a visitor through it. Only the UTM fields and bf_project of `source` are kept on the row.
 */
export function makeTouch({ destination, source = {}, post_id = null, offer_id = null, base }) {
  webUrl(destination, 'The destination must be a web URL without account details.');
  const origin = webUrl(base, 'The site address must be a web URL.').origin;
  const id = base64Url(globalThis.crypto.getRandomValues(new Uint8Array(SHORT_ID_BYTES)));
  return {
    row: { id, destination: text(destination), source: pickKept(source), post_id, offer_id },
    short_link: `${origin}/go/${id}`,
  };
}
