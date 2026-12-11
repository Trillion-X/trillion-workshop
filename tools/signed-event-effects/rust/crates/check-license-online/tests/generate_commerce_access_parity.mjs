// Test-only migration oracle. Execute the exact existing Workshop JS owner;
// no JavaScript entitlement implementation is shipped in the Rust runtime.
// node generate_commerce_access_parity.mjs --source /absolute/workshop --out /absolute/fixture.json
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).reduce((rows, value, index, all) => index % 2 ? rows : [...rows, [value.slice(2), all[index + 1]]], []));
if (!isAbsolute(args.source ?? '') || !isAbsolute(args.out ?? '')) throw new Error('Supply absolute --source and --out paths.');
const files = {
  'tools/paid-access/read-data/effect-lifecycle.mjs': '946fd7cd3ae97f42da4ec039c86ef161708fccde',
  'tools/paid-access/read-data/read-granted-access-refs.ts': 'a95dbcbea06ba1b20b7982e55d1755cf77e745e6',
  'tools/paid-access/read-data/take-payments-events.json': 'a5c3630917e03f4f9146c2a578afd02821a1de30',
  'tools/paid-access/read-data/who-holds-access.mjs': '9676113d83e9a89dfc37d8311f16b7dce6dc3940',
};
for (const [path, expected] of Object.entries(files)) {
  const bytes = readFileSync(resolve(args.source, path));
  const actual = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  if (actual !== expected) throw new Error('The migration oracle source differs at ' + path);
}
const { heldAccessFromEffects } = await import(pathToFileURL(resolve(args.source, 'tools/paid-access/read-data/who-holds-access.mjs')));
const defaults = JSON.parse(readFileSync(resolve(args.source, 'tools/paid-access/read-data/take-payments-events.json'), 'utf8'));
const subject = 'bitfield-account-' + 'a'.repeat(64);
const other = 'bitfield-account-' + 'b'.repeat(64);
const email = 'buyer@example.test';
const t0 = '2026-12-05T12:00:00Z', t1 = '2026-12-06T12:00:00Z', t2 = '2026-12-07T12:00:00Z', t3 = '2026-12-08T12:00:00Z';
const offers = [
  { id: 'free', access_refs: ['read', 'metered'], price_options: [{ id: 'free-price', amount_cents: 0, payment_timing: 'free' }],
    allowances: [{ access: 'metered', count: 2, per: 'day' }] },
  { id: 'monthly', access_refs: ['coach', 'metered'], price_options: [{ id: 'monthly-price', amount_cents: 24900, payment_timing: 'recurring' }],
    allowances: [{ access: 'metered', count: 20, per: 'day' }] },
  { id: 'lifetime', access_refs: ['library'], price_options: [{ id: 'lifetime-price', amount_cents: 99900, payment_timing: 'one_time' }] },
  { id: 'unlimited', access_refs: ['metered'], price_options: [{ id: 'unlimited-price', amount_cents: 100, payment_timing: 'one_time' }] },
  { id: 'timed', access_refs: ['timed-coach', 'lasting-notes'], price_options: [{ id: 'new-price', amount_cents: 500, payment_timing: 'one_time' }],
    retired_price_options: [{ id: 'retired-price', amount_cents: 500, payment_timing: 'one_time', access_lasts_days: { 'timed-coach': 2 } }] },
];
const clone = value => structuredClone(value);
function effect(id, kind, at, material = {}, who = subject) {
  return { effect_id: id, rule_id: 'parity-fixture', kind, source_event_ids: ['fixture:' + id],
    subject: who, object: material.offer_id ?? null, material: { occurred_at: at, ...material },
    proof: { canonical_hash: '1f:' + '0'.repeat(64) } };
}
const monthly = effect('paid-a', 'payment.confirmed', t0, { subscription_id: 'sub_a', offer_id: 'monthly',
  price_option_id: 'monthly-price', payment_status: 'paid', amount_due_today_cents: '24900', currency: 'usd' });
const renewal = effect('renewal-a', 'subscription.renewed', t1, { subscription_id: 'sub_a' });
const ended = effect('ended-a', 'subscription.ended', t2, { subscription_id: 'sub_a' });
const itemMonthly = effect('item-monthly', 'payment.confirmed', t0, { ...monthly.material,
  order_episode_ref: 'order-item:monthly', subscription_id: 'sub_items' });
const itemLifetime = effect('item-lifetime', 'payment.confirmed', t0, { order_episode_ref: 'order-item:lifetime',
  payment_intent_ref: 'pi_items', offer_id: 'lifetime', price_option_id: 'lifetime-price', payment_status: 'paid' });
const legacy = effect('legacy-order', 'payment.confirmed', t0, { subscription_id: 'sub_legacy', provider_object_ref: 'pi_legacy',
  offer_id: 'monthly', price_option_id: 'monthly-price', payment_status: 'paid', amount_due_today_cents: 124800, currency: 'usd',
  order_lines: [{ offer_id: 'monthly', price_option_id: 'monthly-price' }, { offer_id: 'lifetime', price_option_id: 'lifetime-price' }] });
const grant = (ref, object, material = {}, who = email) => ({ kind: 'license_access', subject: who, object, material: { grant_ref: ref, ...material } });
const cases = [];
function add(name, effects, changes = {}, who = subject) {
  const input = { nowMs: Date.parse(t1), offers: clone(offers), lifecycle: clone(defaults.lifecycle),
    grants: [], includeEffectGrants: true, requireSubjectScope: true, ...changes };
  const record = { name, subject: who, effects: clone(effects), input };
  try { record.expected = heldAccessFromEffects({ subject: who, effects: record.effects, ...input }); }
  catch (error) { record.error = error.message; }
  cases.push(record);
}
add('free offers and their allowances', []);
add('paid access and combined allowance rows', [monthly]);
add('unpaid checkout gives no episode', [{ ...monthly, material: { ...monthly.material, payment_status: 'unpaid' } }]);
add('out-of-order renewal retains original start', [renewal, monthly]);
add('cancellation follows subscription without offer fields', [ended, monthly, renewal]);
add('a later renewal reopens the ended episode', [ended, monthly, effect('renewed-again', 'subscription.renewed', t3, { subscription_id: 'sub_a' })]);
add('per-item cancellation keeps the one-time item', [itemLifetime, itemMonthly,
  effect('end-item', 'subscription.ended', t2, { order_episode_ref: 'order-item:monthly', subscription_id: 'sub_items' })]);
add('legacy mixed basket bought together', [legacy]);
add('legacy cancellation ends only recurring basket items', [legacy,
  effect('legacy-ended', 'subscription.ended', t2, { subscription_id: 'sub_legacy' })]);
add('legacy partial payment refund keeps basket', [legacy,
  effect('partial', 'payment.refunded', t1, { payment_intent_ref: 'pi_legacy', amount_due_today_cents: 100, currency: 'usd' })]);
add('legacy full amount refund ends basket by payment reference', [legacy,
  effect('full', 'payment.refunded', t1, { payment_intent_ref: 'pi_legacy', amount_due_today_cents: 124800, currency: 'usd' })]);
add('legacy different-currency refund is not inferred as full', [legacy,
  effect('different-currency', 'payment.refunded', t1, { payment_intent_ref: 'pi_legacy', amount_due_today_cents: 124800, currency: 'eur' })]);
add('explicit full reversal ends the whole legacy basket', [legacy,
  effect('explicit-full', 'payment.refunded', t1, { payment_intent_ref: 'pi_legacy', full_reversal: true })]);
const timed = effect('timed', 'payment.confirmed', t0, { payment_intent_ref: 'pi_timed', offer_id: 'timed', price_option_id: 'retired-price', payment_status: 'paid' });
add('timed access uses the retired option sold', [timed]);
add('timed access ends at the exclusive boundary', [timed], { nowMs: Date.parse(t2) });
add('timed access is withheld before its start', [timed], { nowMs: Date.parse(t0) - 1 });
add('timed access without an authoritative clock is withheld', [timed], { nowMs: null });
const invalidDays = clone(offers); invalidDays.find(row => row.id === 'timed').retired_price_options[0].access_lasts_days['timed-coach'] = '2';
add('string days are invalid and withhold timed access', [timed], { offers: invalidDays });
add('an unlimited active offer lifts combined allowance limits', [monthly,
  effect('unlimited', 'payment.confirmed', t0, { payment_intent_ref: 'pi_unlimited', offer_id: 'unlimited', payment_status: 'paid' })]);
add('manual grants are mapped only from the proven identity', [], { manualGrantSubject: email,
  grants: [grant('gift', 'gift'), grant('other', 'other-gift', {}, 'other@example.test')] });
add('duplicate identical grants keep one membership instance', [], { manualGrantSubject: email,
  grants: [grant('same', 'gift'), grant('same', 'gift')] });
add('conflicting versions of a grant instance fail closed', [], { manualGrantSubject: email,
  grants: [grant('same', 'gift'), grant('same', 'other-gift')] });
add('revocation ends its instance while another instance remains', [], { manualGrantSubject: email,
  grants: [grant('first', 'gift'), grant('second', 'gift'), { kind: 'revoke', subject: email, material: { revokes_grant_ref: 'first' } }] });
add('nested supersession ends an explicit grant', [], { manualGrantSubject: email,
  grants: [grant('first', 'gift'), { kind: 'license_access', subject: email, material: { terminal: { kind: 'supersede', supersedes_grant_ref: 'first' } } }] });
add('valid timed manual grant is held', [], { manualGrantSubject: email,
  grants: [grant('timed', 'gift', { valid_from_ms: Date.parse(t0), expires_at_ms: Date.parse(t2) })] });
add('manual grant expiry is exclusive', [], { manualGrantSubject: email, nowMs: Date.parse(t2),
  grants: [grant('timed', 'gift', { valid_from_ms: Date.parse(t0), expires_at_ms: Date.parse(t2) })] });
add('incomplete and malformed grant windows fail closed', [], { manualGrantSubject: email,
  grants: [grant('missing', 'missing', { valid_from_ms: 1 }), grant('inverted', 'inverted', { valid_from_ms: 2, expires_at_ms: 1 }),
    grant('string', 'string', { valid_from_ms: '1', expires_at_ms: 9999999999999 }),
    grant('bool', 'bool', { valid_from_ms: false, expires_at_ms: 9999999999999 })] });
add('fractional now allows episode timing but withholds expiring grants', [timed], { manualGrantSubject: email, nowMs: Date.parse(t1) + 0.5,
  grants: [grant('timed', 'gift', { valid_from_ms: Date.parse(t0), expires_at_ms: Date.parse(t2) })] });
add('legacy grant instances use access and start identity', [], { manualGrantSubject: email,
  grants: [{ kind: 'license_access', subject: email, object: 'legacy-gift', material: {} },
    { kind: 'license_access', subject: email, object: 'legacy-gift', material: { valid_from_ms: 1, expires_at_ms: 9999999999999 } },
    { kind: 'refund', subject: email, object: 'legacy-gift', material: {} }] });
const signedGrant = { ...effect('signed-grant', 'license_access', t0, { grant_ref: 'signed-gift' }), object: 'signed-gift' };
add('admitted license grants join paid capability state', [monthly, signedGrant]);
add('compatibility option excludes admitted grants', [signedGrant], { includeEffectGrants: false });
add('strict scope rejects another account effect', [{ ...monthly, subject: other }]);
add('legacy unscoped reversal follows original purchase subject', [monthly, { ...ended, subject: 'provider-subscription' }], { requireSubjectScope: false });
add('custom lifecycle rows remain the only state-transition data', [
  effect('custom-start', 'custom.started', t0, { custom_episode: 'custom-episode', offer_id: 'monthly', admitted: true }),
  effect('custom-end', 'custom.ended', t1, { custom_episode: 'custom-episode' }),
], { lifecycle: { id: 'custom', episode_keys: ['custom_episode'], transitions: [
  { effect_kind: 'custom.started', to: 'active', when: { attribute: 'admitted', in: [true] } },
  { effect_kind: 'custom.ended', to: 'ended' },
] } });
add('equal-time identifier punctuation and case preserve old tie order', [
  effect('a-start', 'custom.started', t0, { episode_ref: 'tie', offer_id: 'monthly' }),
  effect('A_end', 'custom.ended', t0, { episode_ref: 'tie' }),
], { lifecycle: { episode_keys: ['episode_ref'], transitions: [
  { effect_kind: 'custom.started', to: 'active' }, { effect_kind: 'custom.ended', to: 'ended' },
] } });
// Offer IDs are arbitrary Unicode strings and are embedded in effect IDs.
// Separate episodes expose the complete source order, while the two equivalent
// ID cases below also prove that an ICU tie retains the original event order.
function unicodeIdentifiers(name, identifiers) {
  const unicodeOffers = identifiers.map(id => ({ id, access_refs: ['access:' + id],
    price_options: [{ id: 'price:' + id, amount_cents: 100, payment_timing: 'one_time' }] }));
  add(name, identifiers.map(id => effect('payment:' + id, 'payment.confirmed', t0,
    { payment_intent_ref: 'pi:' + id, offer_id: id, price_option_id: 'price:' + id, payment_status: 'paid' })),
    { offers: unicodeOffers });
}
unicodeIdentifiers('Unicode Latin accents and canonical equivalents retain ICU order',
  ['é', 'Z', 'ë', 'e\u0301', 'E', 'ê', 'e', 'É', 'è', 'z', 'ä', 'a']);
unicodeIdentifiers('Unicode case and expansions are not a lowercase alphabet approximation',
  ['ẞ', 'İ', 'ø', 'ss', 'ı', 'æ', 'I', 'oe', 'ß', 'i', 'Œ', 'o', 'Æ', 'œ']);
unicodeIdentifiers('Unicode Greek Cyrillic and supplementary letters retain ICU order',
  ['Я', 'ω', 'а', 'A', '𐐀', 'α', 'Ж', 'ς', 'А', '𐐨', 'Ω', 'я', 'σ']);
unicodeIdentifiers('Unicode Semitic and Indic identifiers retain ICU order',
  ['ש', 'ह', 'ب', 'क', 'א', 'क\u093c', 'أ', 'ا', 'ع', 'ב', 'न', 'क\u093f']);
unicodeIdentifiers('Unicode CJK Kana and Hangul identifiers retain ICU order',
  ['中', 'カ', '가', 'あ', '日', 'か', 'ア', '漢', '나', '한', 'ㄱ', 'が', 'ｶ']);
unicodeIdentifiers('Unicode emoji modifiers selectors and joined sequences retain ICU order',
  ['🧑‍💻', 'a', '😀', '✈️', '👩‍💻', '👍🏽', '𐐀', '✈', '👍', '👩', '🧑', '🦄']);
unicodeIdentifiers('Unicode punctuation and symbols remain significant in ICU order',
  ['offer—x', 'offer_x', 'offer’x', 'offer-x', 'offer x', 'offer:x', 'offer.x',
    'offer€x', 'offer→x', 'offer「x', 'offer·x', 'offer−x', 'offer/x']);
unicodeIdentifiers('Unicode and ASCII decimal sequences keep nonnumeric ICU order',
  ['offer2', 'offer１０', 'offer10', 'offer٢', 'offer02', 'offer١٠', 'offer２', 'offer1']);
const unicodeTieLifecycle = { episode_keys: ['episode_ref'], transitions: [
  { effect_kind: 'custom.started', to: 'active' }, { effect_kind: 'custom.ended', to: 'ended' },
] };
const equivalentStart = effect('payment:é', 'custom.started', t0, { episode_ref: 'unicode-tie', offer_id: 'monthly' });
const equivalentEnd = effect('payment:e\u0301', 'custom.ended', t0, { episode_ref: 'unicode-tie' });
add('canonical-equivalent IDs preserve start then end input order', [equivalentStart, equivalentEnd],
  { lifecycle: unicodeTieLifecycle });
add('canonical-equivalent IDs preserve end then start input order', [equivalentEnd, equivalentStart],
  { lifecycle: unicodeTieLifecycle });
unicodeIdentifiers('Unicode default-ignorable characters preserve stable equivalent ID order',
  ['offer\u200dx', 'offerx', 'offer\ufe0fx', 'offer\u200cx', 'offer\u00adx']);
add('occurred-at values use the same native ICU comparison as effect identifiers',
  ['é', 'e\u0301', 'E', 'e', 'α'].map((at, index) => effect('at:' + index, 'payment.confirmed', at,
    { payment_intent_ref: 'pi:at:' + index, offer_id: 'monthly', payment_status: 'paid' })));
add('missing lifecycle transitions refuse the fold', [], { lifecycle: {} });
add('blank identity refuses the fold', [], {}, ' ');
const fixture = { source: { repository: 'Trillion-X/trillion-workshop',
  commit: '6a1898260725de10c91ec5d19595c3c12c26b5ea', files },
  oracle: { node: process.version, icu: process.versions.icu, cldr: process.versions.cldr,
    unicode: process.versions.unicode, collator: new Intl.Collator().resolvedOptions() }, cases };
mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(fixture, null, 2) + '\n');
process.stdout.write(JSON.stringify({ cases: cases.length, successes: cases.filter(row => row.expected).length,
  refusals: cases.filter(row => row.error).length, sourceVerified: true, output: args.out }) + '\n');
