// Who holds which paid access now, end to end over rows in hand and over the rows a request carries. The payment events
// are the shape tools/take-payments keeps. Every name, address and amount here is made up (a bakery's bread class).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { heldAccess, heldAccessFromEffects, heldAccessOfRequest, heldAccessRefsOf } from '../read-data/who-holds-access.mjs';

const offers = [
  { id: 'offer:crumbs', access_refs: ['access:recipes-free'], price_options: [] },
  { id: 'offer:class', access_refs: ['access:bread-class'], price_options: [{ id: 'p:c', amount_cents: 9000 }] },
  { id: 'offer:club', access_refs: ['access:bread-club'], price_options: [{ id: 'p:b', amount_cents: 1500 }] },
];
const bought = (id, at, who, attributes) => ({ event_id: id, event_kind: 'payment.confirmed', occurred_at: at, attributes: { provider_event_id: id, customer_email: who, payment_status: 'paid', ...attributes } });
const ana = 'ana@example.com';
const bo = 'bo@example.com';
const classBought = bought('evt_1', '2026-03-01T10:00:00Z', ana, { offer_id: 'offer:class', payment_intent_ref: 'pi_1' });
const clubBought = bought('evt_2', '2026-03-02T10:00:00Z', ana, { offer_id: 'offer:club', subscription_id: 'sub_1' });
const clubRenewed = { event_id: 'evt_3', event_kind: 'subscription.renewed', occurred_at: '2026-04-02T10:00:00Z', attributes: { provider_event_id: 'evt_3', customer_email: ana, provider_object_ref: 'sub_1' } };
const clubEnded = { event_id: 'evt_4', event_kind: 'subscription.ended', occurred_at: '2026-05-02T10:00:00Z', attributes: { provider_event_id: 'evt_4', provider_object_ref: 'sub_1' } };
const classRefunded = { event_id: 'evt_5', event_kind: 'payment.refunded', occurred_at: '2026-03-05T10:00:00Z', attributes: { provider_event_id: 'evt_5', provider_object_ref: 'ch_1', payment_intent_ref: 'pi_1' } };
const NOW = Date.parse('2026-06-01T00:00:00Z');

test('what a buyer bought, plus what is free for everyone, is what they hold; an anonymous list never holds a paid ref', () => {
  const answer = heldAccess({ emailVerified: true, subject: ana, nowMs: NOW, paymentEvents: [classBought, clubBought, clubRenewed], offers });
  assert.deepEqual(answer.held_access_refs, ['access:bread-class', 'access:bread-club', 'access:recipes-free']);
  assert.deepEqual(answer.active_offers.sort(), ['offer:class', 'offer:club', 'offer:crumbs']);
  assert.deepEqual(heldAccess({ emailVerified: true, subject: bo, nowMs: NOW, paymentEvents: [classBought, clubBought], offers }).held_access_refs, ['access:recipes-free']);
});

test('a purchase follows a subject only when its email is verified; a grant needs no such proof', () => {
  const grants = [{ kind: 'license_access', subject: ana, object: 'access:gift', material: { grant_ref: 'grant:1' } }];
  const unverified = heldAccess({ subject: ana, nowMs: NOW, paymentEvents: [classBought, clubBought], offers, grants, emailVerified: false });
  assert.deepEqual(unverified.held_access_refs, ['access:gift', 'access:recipes-free']);
  const verified = heldAccess({ subject: ana, nowMs: NOW, paymentEvents: [classBought, clubBought], offers, grants, emailVerified: true });
  const unstated = heldAccess({ subject: ana, nowMs: NOW, paymentEvents: [classBought, clubBought], offers, grants });
  assert.deepEqual(unstated.held_access_refs, unverified.held_access_refs, 'a missing flag means unverified: purchases give nothing');
  assert.deepEqual(verified.held_access_refs, ['access:bread-class', 'access:bread-club', 'access:gift', 'access:recipes-free']);
});

test('a cancellation or a refund that names only its own provider reference ends the access it belongs to', () => {
  const answer = heldAccess({ emailVerified: true, subject: ana, nowMs: NOW, paymentEvents: [classBought, clubBought, clubRenewed, clubEnded, classRefunded], offers });
  assert.deepEqual(answer.held_access_refs, ['access:recipes-free']);
  assert.deepEqual(answer.episodes.map(episode => [episode.episode_ref, episode.state]).sort(), [['pi_1', 'ended'], ['sub_1', 'ended']]);
});

test('events arriving in any order give the same answer', () => {
  const events = [classBought, clubBought, clubRenewed, clubEnded, classRefunded];
  const first = JSON.stringify(heldAccess({ emailVerified: true, subject: ana, nowMs: NOW, paymentEvents: events, offers }));
  assert.equal(JSON.stringify(heldAccess({ emailVerified: true, subject: ana, nowMs: NOW, paymentEvents: [...events].reverse(), offers })), first);
});

test('a grant the person wrote counts while its window is open, an end ends it, and another buyer\'s grant is not mine', () => {
  const gift = { kind: 'license_access', subject: bo, object: 'access:bread-class', material: { grant_ref: 'grant:gift', valid_from_ms: Date.parse('2026-05-01T00:00:00Z'), expires_at_ms: Date.parse('2026-07-01T00:00:00Z') } };
  const lasting = { kind: 'license_access', subject: bo, object: 'access:bread-club', material: { grant_ref: 'grant:comp' } };
  const revoke = { kind: 'revoke', subject: bo, material: { revokes_grant_ref: 'grant:comp' } };
  const during = heldAccess({ emailVerified: true, subject: bo, nowMs: NOW, grants: [gift, lasting], offers });
  assert.deepEqual(during.granted_access_refs, ['access:bread-class', 'access:bread-club']);
  assert.deepEqual(heldAccess({ emailVerified: true, subject: bo, nowMs: Date.parse('2026-07-01T00:00:00Z'), grants: [gift, lasting], offers }).granted_access_refs, ['access:bread-club'], 'a window ends exactly at its end');
  assert.deepEqual(heldAccess({ emailVerified: true, subject: bo, nowMs: NOW, grants: [gift, lasting, revoke], offers }).granted_access_refs, ['access:bread-class']);
  assert.deepEqual(heldAccess({ emailVerified: true, subject: ana, nowMs: NOW, grants: [gift, lasting], offers }).granted_access_refs, []);
});

test('a purchase and a grant of the same access hold it once', () => {
  const grant = { kind: 'license_access', subject: ana, object: 'access:bread-class', material: { grant_ref: 'grant:x' } };
  assert.deepEqual(heldAccess({ emailVerified: true, subject: ana, nowMs: NOW, paymentEvents: [classBought], grants: [grant], offers }).held_access_refs, ['access:bread-class', 'access:recipes-free']);
});

test('events that give no effect are named in problems, and a person\'s own rule and lifecycle replace the starter ones', () => {
  const answer = heldAccess({ emailVerified: true, subject: ana, nowMs: NOW, paymentEvents: [{ event_kind: 'payment.confirmed' }, classBought], offers });
  assert.equal(answer.problems.length, 1);
  const rules = [{ rule_id: 'buy', relation: 'order.paid', effect_kind: 'order.paid', subject: { from: 'attribute', key: 'who' }, object: { from: 'attribute', key: 'offer_id' } }];
  const lifecycle = { episode_keys: ['order'], transitions: [{ effect_kind: 'order.paid', to: 'active' }] };
  const order = { event_id: 'o1', event_kind: 'order.paid', occurred_at: '2026-03-01T00:00:00Z', attributes: { who: 'cy', offer_id: 'offer:class', order: 'order-7' } };
  assert.deepEqual(heldAccess({ emailVerified: true, subject: 'cy', nowMs: NOW, paymentEvents: [order], offers, rules, lifecycle }).held_access_refs, ['access:bread-class', 'access:recipes-free']);
});

test('a buyer must be named', () => {
  assert.throws(() => heldAccess({ emailVerified: true, subject: ' ', nowMs: NOW }), /subject must name the buyer/);
});

test('the rows the request carries are the rows used; nothing is read or kept', () => {
  const asked = { subject: ana, email_verified: true, payment_events: [classBought], offers };
  assert.deepEqual(heldAccessOfRequest(asked, { nowMs: NOW }).held_access_refs, ['access:bread-class', 'access:recipes-free']);
  assert.deepEqual(heldAccessOfRequest({ ...asked, payment_events: [] }, { nowMs: NOW }).held_access_refs, ['access:recipes-free']);
  assert.deepEqual(heldAccessOfRequest({ subject: ana, email_verified: true }, { nowMs: NOW }).held_access_refs, []);
  assert.deepEqual(heldAccessRefsOf(asked, { nowMs: NOW }), ['access:bread-class', 'access:recipes-free']);
});

test('a request with no buyer is an error, never "holds nothing"', () => {
  assert.throws(() => heldAccessOfRequest({ payment_events: [classBought], offers }, { nowMs: NOW }), /subject must name the buyer/);
});

test('a price option can make one access ref last a number of days from the purchase; the other refs last as long as the purchase', () => {
  const day = 86_400_000;
  const shop = [{ id: 'offer:school', access_refs: ['access:lessons', 'access:helper'], price_options: [
    { id: 'p:monthly', amount_cents: 2000, interval: 'month' },
    { id: 'p:forever', amount_cents: 20000, access_lasts_days: { 'access:helper': 365 } },
  ], retired_price_options: [{ id: 'p:forever-old', amount_cents: 15000, access_lasts_days: { 'access:helper': 30 } }] }];
  const at = '2026-01-10T00:00:00Z';
  const forever = bought('evt_f', at, ana, { offer_id: 'offer:school', price_option_id: 'p:forever', payment_intent_ref: 'pi_f' });
  const held = nowMs => heldAccess({ emailVerified: true, subject: ana, nowMs, paymentEvents: [forever], offers: shop }).held_access_refs;
  assert.deepEqual(held(Date.parse(at) + 364 * day), ['access:helper', 'access:lessons'], 'inside the year both refs are held');
  assert.deepEqual(held(Date.parse(at) + 365 * day), ['access:lessons'], 'the helper ends on the 365th day; the lessons stay');
  assert.deepEqual(held(undefined), ['access:lessons'], 'with no clock a ref with an end is not held');
  const monthly = bought('evt_m', at, bo, { offer_id: 'offer:school', price_option_id: 'p:monthly', subscription_id: 'sub_m' });
  assert.deepEqual(heldAccess({ emailVerified: true, subject: bo, nowMs: Date.parse(at) + 900 * day, paymentEvents: [monthly], offers: shop }).held_access_refs,
    ['access:helper', 'access:lessons'], 'an option without an end gives every ref while the purchase lasts');
  const old = bought('evt_o', at, bo, { offer_id: 'offer:school', price_option_id: 'p:forever-old', payment_intent_ref: 'pi_o' });
  assert.deepEqual(heldAccess({ emailVerified: true, subject: bo, nowMs: Date.parse(at) + 31 * day, paymentEvents: [old], offers: shop }).held_access_refs,
    ['access:lessons'], 'a retired option is still read by its own terms');
  const bad = [{ ...shop[0], price_options: [{ id: 'p:forever', amount_cents: 20000, access_lasts_days: { 'access:helper': 1.5 } }] }];
  assert.deepEqual(heldAccess({ emailVerified: true, subject: ana, nowMs: Date.parse(at) + day / 2, paymentEvents: [forever], offers: bad }).held_access_refs,
    ['access:lessons'], 'a malformed number of days gives nothing for that ref');
  const refunded = { event_id: 'evt_r', event_kind: 'payment.refunded', occurred_at: '2026-01-11T00:00:00Z', attributes: { provider_event_id: 'evt_r', provider_object_ref: 'ch_f', payment_intent_ref: 'pi_f' } };
  assert.deepEqual(heldAccess({ emailVerified: true, subject: ana, nowMs: Date.parse(at) + 2 * day, paymentEvents: [forever, refunded], offers: shop }).held_access_refs, [],
    'a refund ends both, the window does not outlive the purchase');
});

// Every case of test/fold-behaviours.json through this fold (heldAccessFromEffects), as rust/tests/behaviours_test.rs runs
// them through the Rust fold, so the two keep answering alike. The JS holds the lifecycle row's kind lists as constants
// (README, "The JS fold and the Rust fold"), so the two cases that change or leave out those lists are the Rust fold's alone;
// a case that expects an error expects this fold to refuse too. `holds` and `next_change_ms` are answers only the Rust
// fold gives (README, `rust/`), so they are not asked of this one.
const behaviours = JSON.parse(readFileSync(new URL('./fold-behaviours.json', import.meta.url), 'utf8'));
const RUST_FOLD_ONLY = new Set(['lifecycle_without_its_kind_lists_is_refused', 'ends_access_kinds_is_read_from_the_lifecycle_row']);
const RUST_FOLD_ANSWERS = new Set(['holds', 'next_change_ms']);
const behaviourEffect = given => {
  if (typeof given === 'string') return structuredClone(behaviours.effects[given]);
  if (given && Object.hasOwn(given, 'use')) {
    const { use, material = {}, ...rest } = given;
    const base = structuredClone(behaviours.effects[use]);
    return { ...base, ...rest, material: { ...base.material, ...material } };
  }
  return given;
};
const behaviourAnswer = input => heldAccessFromEffects({
  subject: input.subject, nowMs: input.now_ms ?? undefined, effects: input.effects.map(behaviourEffect), offers: input.offers,
  lifecycle: input.lifecycle, grants: input.grants ?? [], manualGrantSubject: input.manual_grant_subject ?? input.subject,
  includeEffectGrants: input.include_effect_grants === true, requireSubjectScope: input.require_subject_scope !== false,
});
for (const behaviour of behaviours.cases.filter(row => !RUST_FOLD_ONLY.has(row.name))) {
  test(`fold behaviour: ${behaviour.name}`, () => {
    const input = { ...behaviours.defaults, ...behaviour.input };
    if (behaviour.error) return assert.throws(() => behaviourAnswer(input));
    const answer = behaviourAnswer(input);
    for (const [key, expected] of Object.entries(behaviour.expect ?? {}).filter(([key]) => !RUST_FOLD_ANSWERS.has(key))) {
      assert.deepEqual(answer[key], expected, key);
    }
    for (const expected of behaviour.episodes_include ?? []) {
      const episode = answer.episodes.find(row => row.episode_ref === expected.episode_ref);
      assert.ok(episode, `no episode ${expected.episode_ref}`);
      for (const [key, value] of Object.entries(expected)) assert.deepEqual(episode[key], value, `episode ${key}`);
    }
  });
}
