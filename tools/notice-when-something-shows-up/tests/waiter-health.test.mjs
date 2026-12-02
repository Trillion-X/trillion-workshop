// tools/notice-when-something-shows-up: a waiter that keeps reporting not ok is told as stuck once, counted after, and
// told as ok again (do-work/waiter-health.mjs).
//
// Why (Dec 1 2026): WhatsApp logged the Mac's linked device out at 7:26:50 PM CST Nov 19; its waiter kept running and
// every pass reported pairing_required for 12 days, and nothing told anyone. Each case here runs the noticer's own carrier
// (tell-the-engine.mjs engineCarrier) over a kept folder, a new carrier per run as the wake starts them, and reads the
// facts the engine was told.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runResidentEmitter } from '../do-work/emit-arrival-fact.mjs';
import { describeMechanism as describeLists } from '../do-work/mechanisms/service-lists.mjs';
import { linkChange, unlinkedSince, watchForTransitions } from '../do-work/mechanisms/whatsapp-linked-device.mjs';
import { engineCarrier } from '../do-work/tell-the-engine.mjs';
import { healthBounds, OK_AGAIN, STAYS_NOT_OK, waiterHealth, WAITER_HEALTH } from '../do-work/waiter-health.mjs';

const door = { url: 'http://door.test/mcp', capability: 'c' };
const HOUR = 3600_000;
const T0 = Date.parse('2026-11-20T01:26:50.250Z');
const WAKE = 'keep-noticing-one-source/whatsapp';

/** An engine that keeps every fact it is told in `eng.facts`. */
const engineFetch = eng => async (_url, { body }) => {
  const call = JSON.parse(body);
  if (call.params.arguments.method === 'wake:arrive') eng.facts.push(call.params.arguments.input);
  return new Response(JSON.stringify({ result: { structuredContent: { kept: true } } }), { status: 200 });
};

const declared = (waiterRef, extra = {}) => ({
  waiter_ref: waiterRef,
  emitted_record: { address_label: 'where::something-changed', path_labels: ['current-item', 'something-changed'] },
  health: null,
  ...extra,
});

/** One run of a wake: a new carrier over the kept folder, as the engine starts it. */
const aRun = (keep, eng, { wake = WAKE } = {}) => engineCarrier({ door, waiters: [], fetchImpl: engineFetch(eng), say: () => {}, keep, wake });

async function pass(keep, eng, waiter, at, report, options = {}) {
  const health = waiterHealth({ carrier: aRun(keep, eng, options), declared: waiter, where: options.where ?? 'whatsapp', nowMs: () => at, say: () => {} });
  if (report === 'ok') await health.ok();
  else await health.notOk(report);
  await health.settled();
}

const afterOf = fact => JSON.parse(fact.payload.after);

test('the bounds are DATA with their whys, and a row may set its own', () => {
  for (const name of ['stays_not_ok_seconds', 'ok_after_seconds', 'tell_again_seconds', 'new_streak_after_seconds']) {
    assert.ok(WAITER_HEALTH[name] > 0 && typeof WAITER_HEALTH[name.replace('_seconds', '_why')] === 'string', name);
  }
  assert.equal(WAITER_HEALTH.stays_not_ok_seconds, 3600);
  assert.equal(healthBounds({ stays_not_ok_seconds: 5 }).stays_not_ok_seconds, 5);
  assert.equal(healthBounds({ tell_again_seconds: -1 }).tell_again_seconds, WAITER_HEALTH.tell_again_seconds);
});

test('a waiter not ok for over an hour is told once as stuck; two later passes count on the same key, told again only after tell_again', async () => {
  const keep = tempFolder(path.join(tmpdir(), 'noticer-health-'));
  const eng = { facts: [] };
  const waiter = declared('waiter:instagram-kallaway');
  const five00 = { state: 'mechanism-cannot-wait', detail: 'The service answered 500 for its list.' };
  for (const minutes of [0, 10, 20, 30, 40, 50]) await pass(keep, eng, waiter, T0 + minutes * 60_000, five00, { where: 'treg-api-key' });
  assert.equal(eng.facts.length, 0, 'under an hour nothing is told');
  await pass(keep, eng, waiter, T0 + 61 * 60_000, five00, { where: 'treg-api-key' });
  assert.equal(eng.facts.length, 1);
  const [stuck] = eng.facts;
  assert.equal(stuck.kind, 'something-changed');
  assert.equal(stuck.payload.place, 'waiter-health');
  assert.equal(stuck.payload.change, 'added');
  assert.equal(stuck.payload.key, `${WAKE}|waiter:instagram-kallaway`);
  assert.deepEqual(JSON.parse(stuck.payload.kinds), [STAYS_NOT_OK]);
  assert.deepEqual(afterOf(stuck), { wake: WAKE, waiter: 'waiter:instagram-kallaway', where: 'treg-api-key', state: 'mechanism-cannot-wait',
    detail: 'The service answered 500 for its list.', since: new Date(T0).toISOString(), last_at: new Date(T0 + 61 * 60_000).toISOString(), passes: 7 });
  // A pass 5 minutes later is counted, not told; one 11 minutes after the tell is told again on the same key.
  await pass(keep, eng, waiter, T0 + 66 * 60_000, five00, { where: 'treg-api-key' });
  assert.equal(eng.facts.length, 1);
  await pass(keep, eng, waiter, T0 + 72 * 60_000, five00, { where: 'treg-api-key' });
  assert.equal(eng.facts.length, 2);
  assert.equal(eng.facts[1].payload.change, 'changed');
  assert.equal(eng.facts[1].payload.key, stuck.payload.key);
  assert.equal(afterOf(eng.facts[1]).passes, 9);
  assert.notEqual(eng.facts[1].event_id, stuck.event_id, 'each tell is its own fact');
});

test('a flapping waiter, not ok and then ok inside the hour, is told as nothing and its count is dropped', async () => {
  const keep = tempFolder(path.join(tmpdir(), 'noticer-health-'));
  const eng = { facts: [] };
  const waiter = declared('waiter:youtube-kallawaymarketing');
  const timeout = { state: 'mechanism-cannot-wait', detail: 'The service did not answer within 30 seconds, so this pass ends.' };
  await pass(keep, eng, waiter, T0, timeout);
  await pass(keep, eng, waiter, T0 + 40 * 60_000, 'ok');
  await pass(keep, eng, waiter, T0 + 50 * 60_000, timeout);
  await pass(keep, eng, waiter, T0 + 70 * 60_000, timeout);
  await pass(keep, eng, waiter, T0 + 90 * 60_000, timeout);
  assert.equal(eng.facts.length, 0, 'the second stretch began at 50 minutes, 40 minutes ago');
  await pass(keep, eng, waiter, T0 + 111 * 60_000, timeout);
  assert.equal(eng.facts.length, 1);
  assert.equal(afterOf(eng.facts[0]).since, new Date(T0 + 50 * 60_000).toISOString());
  assert.equal(afterOf(eng.facts[0]).passes, 4);
});

test('a waiter that recovers after it was told is told as ok again, once; the next stretch is a new count', async () => {
  const keep = tempFolder(path.join(tmpdir(), 'noticer-health-'));
  const eng = { facts: [] };
  const waiter = declared('waiter:attached-volumes', { emitted_record: { address_label: 'something-showed-up::attached-volumes', path_labels: ['current-item'] } });
  const eperm = { state: 'mechanism-cannot-wait', detail: 'cannot list /Volumes: EPERM' };
  for (let minutes = 0; minutes <= 120; minutes += 20) await pass(keep, eng, waiter, T0 + minutes * 60_000, eperm, { wake: 'keep-noticing-one-source/attached-volumes' });
  await pass(keep, eng, waiter, T0 + 2 * HOUR + 60_000, 'ok', { wake: 'keep-noticing-one-source/attached-volumes' });
  await pass(keep, eng, waiter, T0 + 2 * HOUR + 120_000, 'ok', { wake: 'keep-noticing-one-source/attached-volumes' });
  // Told at 60 minutes, then once per 20-minute pass (each over tell_again_seconds), then ok again once.
  assert.deepEqual(eng.facts.map(fact => fact.payload.change), ['added', 'changed', 'changed', 'changed', 'removed']);
  assert.equal(afterOf(eng.facts[3]).passes, 7);
  assert.deepEqual(JSON.parse(eng.facts[4].payload.kinds), [OK_AGAIN]);
  assert.equal(afterOf(eng.facts[4]).ok_at, new Date(T0 + 2 * HOUR + 60_000).toISOString());
  assert.ok(eng.facts.every(fact => fact.payload.key === eng.facts[0].payload.key));
  await pass(keep, eng, waiter, T0 + 3 * HOUR, eperm, { wake: 'keep-noticing-one-source/attached-volumes' });
  assert.equal(eng.facts.length, 5, 'a new stretch starts its own hour');
});

test('a pass after a long silence starts a new count, unless the old one was told', async () => {
  const keep = tempFolder(path.join(tmpdir(), 'noticer-health-'));
  const eng = { facts: [] };
  const waiter = declared('waiter:x-kanekallaway');
  const four00 = { state: 'mechanism-cannot-wait', detail: 'The service answered 400 for its list.' };
  await pass(keep, eng, waiter, T0, four00);
  await pass(keep, eng, waiter, T0 + 5 * HOUR, four00);
  assert.equal(eng.facts.length, 0, 'five silent hours are not five hours of not ok');
  for (const minutes of [20, 40, 61]) await pass(keep, eng, waiter, T0 + 5 * HOUR + minutes * 60_000, four00);
  assert.equal(eng.facts.length, 1);
  assert.equal(afterOf(eng.facts[0]).since, new Date(T0 + 5 * HOUR).toISOString());
});

test('WhatsApp: a pairing code is a not-ok pass since the logout its state keeps, so a link logged out 12 days ago is told on its first pass', () => {
  const own = { where: 'whatsapp' };
  const state = { told: ['link:pairing_required:8DRFPPED', 'link:logged_out:2026-11-20T01:26:50.250Z', 'x@lid/1:added'] };
  assert.equal(unlinkedSince(state), T0);
  assert.equal(unlinkedSince({ ...state, unlinked_at: '2026-11-21T00:00:00.000Z' }), Date.parse('2026-11-21T00:00:00.000Z'));
  assert.equal(unlinkedSince({ told: [] }), null);
  const code = linkChange(own, { state: 'pairing_required', code: 'ABCD1234', expires_after_seconds: 60 }, '2026-12-01T22:00:00.000Z', unlinkedSince(state));
  assert.equal(code.not_ok.state, 'pairing_required');
  assert.equal(code.not_ok.since, T0);
  assert.equal(linkChange(own, { state: 'logged_out' }, '2026-11-20T01:26:50.250Z').not_ok.since, T0);
  assert.equal(linkChange(own, { state: 'connected', account: '1' }, 'x').not_ok, undefined, 'linked is ok');
});

test('WhatsApp: a linked session that does not open is a not-ok pass once a minute; a logout before the last linking is over', async () => {
  assert.equal(unlinkedSince({ told: ['link:logged_out:2026-11-20T01:26:50.250Z'], linked_at: '2026-11-20T02:27:14.854Z' }), null);
  const said = [];
  let ok = 0;
  let clock = Date.parse('2026-12-01T22:00:00.000Z');
  const controller = new AbortController();
  const connection = { status: () => ({ state: 'offline', linked: true, logged_out: false }), start: async () => ({ carried: false, why: 'the linked connection did not open' }), stop() {} };
  const watching = watchForTransitions({ phone: '15555550100', where: 'whatsapp' }, {
    signal: controller.signal, folder: tempFolder(path.join(tmpdir(), 'noticer-wa-')), state: { told: [], linked_at: '2026-11-20T02:27:14.854Z' },
    connectionOf: () => connection, now: () => clock, look_ms: 1, proxy: null,
    onTransition: async () => true, notOk: async (report) => { said.push(report); }, ok: async () => { ok += 1; },
  });
  for (let step = 0; step < 50 && said.length < 2; step++) { await new Promise(resolve => setTimeout(resolve, 5)); clock += 20_000; }
  controller.abort();
  await watching;
  assert.ok(said.length >= 2);
  assert.equal(said[0].state, 'not_open');
  assert.equal(said[0].since, null, 'the Nov 19 logout was before the Nov 19 linking');
  assert.match(said[0].detail, /does not open/);
  assert.equal(ok, 0);
});

test('WhatsApp through the emitter: the first pairing code after the logout tells the stuck fact; linking again tells it ok', async () => {
  const keep = tempFolder(path.join(tmpdir(), 'noticer-health-'));
  const eng = { facts: [] };
  const row = { kind: 'notice-when-something-shows-up.waiter-descriptor', id: 'waiter:whatsapp-of-the-person', is_active: true, where: 'whatsapp',
    mechanism_capability_ref: 'package::notice-when-something-shows-up::mechanism::service-lists', mechanism_leaf: 'service-lists.mjs', mechanism_settings: {},
    emitted_record: { change_kind: 'something-changed', address_label: 'where::something-changed', path_labels: ['current-item', 'something-changed'], payload_fields: ['where', 'place', 'change', 'at', 'key', 'after'] } };
  const now = Date.parse('2026-12-01T22:00:00.000Z');
  const steps = [
    linkChange({ where: 'whatsapp' }, { state: 'pairing_required', code: 'AAAA1111', expires_after_seconds: 60 }, '2026-12-01T22:00:00.000Z', T0),
    linkChange({ where: 'whatsapp' }, { state: 'connected', account: '1' }, '2026-12-01T22:01:00.000Z'),
  ];
  const controller = new AbortController();
  const mechanism = { describeMechanism: describeLists, async watchForTransitions(_settings, handlers) {
    for (const step of steps) await handlers.onTransition({ condition: 'became-reachable', observed_identity: { where: 'whatsapp' }, event_key: step.event_key, detail: step.detail, not_ok: step.not_ok ?? null });
    controller.abort();
  } };
  await runResidentEmitter({ env: {}, carrier: engineCarrier({ door, waiters: [row], fetchImpl: engineFetch(eng), say: () => {}, keep, wake: WAKE }),
    loadModule: async () => mechanism, signal: controller.signal, nowMs: () => now });
  const health = eng.facts.filter(fact => fact.payload.place === 'waiter-health');
  assert.deepEqual(health.map(fact => fact.payload.change), ['added', 'removed']);
  assert.equal(health[0].payload.key, `${WAKE}|waiter:whatsapp-of-the-person`);
  assert.equal(afterOf(health[0]).state, 'pairing_required');
  assert.equal(afterOf(health[0]).since, new Date(T0).toISOString());
  assert.equal(eng.facts.filter(fact => fact.payload.place === 'link').length, 2, 'the link facts are told as before');
});

test('a list waiter refused with a 500 on every run is counted through the emitter, and a run that watches ok_after_seconds clean is ok', async () => {
  const keep = tempFolder(path.join(tmpdir(), 'noticer-health-'));
  const eng = { facts: [] };
  const row = { kind: 'notice-when-something-shows-up.waiter-descriptor', id: 'waiter:instagram-kaistone808', is_active: true,
    mechanism_capability_ref: 'package::notice-when-something-shows-up::mechanism::service-lists', mechanism_leaf: 'service-lists.mjs', mechanism_settings: {},
    health: { stays_not_ok_seconds: 3600, ok_after_seconds: 0.05 },
    emitted_record: { change_kind: 'something-changed', address_label: 'service::instagram-kaistone808', path_labels: ['current-item'], payload_fields: ['where', 'place', 'change', 'at', 'key', 'after'] } };
  const refusing = { describeMechanism: describeLists, async watchForTransitions() { throw new Error('The service answered 500 for its list.'); } };
  let now = T0;
  const oneRun = async (mechanism, signal) => runResidentEmitter({ env: {}, carrier: engineCarrier({ door, waiters: [row], fetchImpl: engineFetch(eng), say: () => {}, keep, wake: 'keep-noticing-one-source' }),
    loadModule: async () => mechanism, signal, nowMs: () => now, connection: 'treg-api-key' });
  for (const minutes of [0, 20, 40, 61]) { now = T0 + minutes * 60_000; await oneRun(refusing); }
  const told = () => eng.facts.filter(fact => fact.payload.place === 'waiter-health');
  assert.equal(told().length, 1);
  assert.equal(afterOf(told()[0]).passes, 4);
  assert.equal(afterOf(told()[0]).detail, 'The service answered 500 for its list.');
  assert.equal(told()[0].payload.where, 'treg-api-key');
  assert.equal(eng.facts.filter(fact => fact.kind === 'something-showed-up').length, 4, 'each refusal is still told as before');
  // A run that watches past ok_after_seconds and tells nothing is an ok pass: the stuck waiter is told ok again.
  now = T0 + 70 * 60_000;
  const controller = new AbortController();
  const quiet = { describeMechanism: describeLists, watchForTransitions: () => new Promise(resolve => setTimeout(() => { controller.abort(); resolve(); }, 200)) };
  await oneRun(quiet, controller.signal);
  assert.deepEqual(told().map(fact => fact.payload.change), ['added', 'removed']);
});
