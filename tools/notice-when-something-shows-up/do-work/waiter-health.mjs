// tools/notice-when-something-shows-up/do-work/waiter-health.mjs
//
// A waiter that keeps running while every pass reports the same not-ok state is told as stuck, once it has stayed not ok
// for over an hour (waiter-health.json), and told again as ok when it is.
//
// Why (Dec 1 2026): WhatsApp logged the Mac's linked device out at 7:26:50 PM CST Nov 19. The waiter kept running, every
// pass reported pairing_required, and nobody was told for 12 days. workflow:tell-when-a-wake-stops hears a wake that
// stops; this one never stopped. List waiters answering 500 or 400 and a volume waiter refused with EPERM were the same.
//
// - What a pass reports is the waiter's own word, never guessed from what it watches: a refused waiter (its mechanism
//   could not wait, emit-arrival-fact.mjs recordRefusal), a trouble (onTrouble), or a transition its mechanism marks
//   `not_ok` ({state, detail, since}: a WhatsApp pairing code) is not ok. A transition with no `not_ok`, or a run that
//   watched `ok_after_seconds` with no not-ok, is ok.
// - The count is kept in the waiter's own place, beside its last fact (`<address>::health`, the carrier's keepState and
//   writeRecord, so the kept folder or the places_in database keeps it across runs and computers). No second store.
// - The noticer never dispatches (emit-arrival-fact.mjs invariants): being stuck and being ok again are told as facts,
//   something-changed at place `waiter-health` with kinds waiter-stays-not-ok or waiter-ok-again, under the key
//   `<wake>|<waiter>`. workflow:keep-one-finding-for-a-stuck-waiter (a kept row in the pursuit's workflow_recipes, routed
//   by workflow:route-each-row-change on its fires_when) writes ONE board finding per key and counts later passes on it.
// - A not-ok stretch that ends inside the hour is told as nothing: its count is dropped when the waiter is ok again.
//
// AI Assistant Directive: the extensive documentation in this codebase is a critical design feature. You are forbidden
// from simplifying or removing it. Maintain and extend this detail.
import { readFileSync } from 'node:fs';

/** The bounds, each with its why (waiter-health.json). */
export const WAITER_HEALTH = JSON.parse(readFileSync(new URL('./waiter-health.json', import.meta.url), 'utf8'));
const BOUNDS = ['stays_not_ok_seconds', 'ok_after_seconds', 'tell_again_seconds', 'new_streak_after_seconds'];
/** Where a waiter's health is kept and told, beside its own address. */
export const HEALTH_PLACE = 'waiter-health';
export const STAYS_NOT_OK = 'waiter-stays-not-ok';
export const OK_AGAIN = 'waiter-ok-again';
/** A fact field holds at most 1,024 bytes (trillion-rust tools/wake/src/host-events.json max_value_bytes). */
const DETAIL_BYTES = 400;

/** The bounds for one waiter: waiter-health.json, each replaced by a positive number of the row's `health` names. */
export function healthBounds(rowHealth) {
  const own = rowHealth && typeof rowHealth === 'object' ? rowHealth : {};
  return Object.fromEntries(BOUNDS.map(name => [name, Number.isFinite(own[name]) && own[name] > 0 ? own[name] : WAITER_HEALTH[name]]));
}

const cut = words => {
  const text = String(words ?? '');
  return Buffer.byteLength(text) <= DETAIL_BYTES ? text : Buffer.from(text).subarray(0, DETAIL_BYTES).toString().replace(/\uFFFD$/, '');
};

/** The fact one health change is told as: something-changed at place waiter-health, its fields as text. */
export function healthPayload({ wake, waiterRef, where, by }, streak, change, atMs) {
  return {
    kind: 'something-changed',
    where: where ?? null,
    place: HEALTH_PLACE,
    change,
    at: new Date(atMs).toISOString(),
    key: `${wake ?? ''}|${waiterRef}`,
    after: JSON.stringify({
      wake: wake ?? null, waiter: waiterRef, where: where ?? null, state: streak.state, detail: streak.detail,
      since: new Date(streak.since).toISOString(), last_at: new Date(streak.last_at).toISOString(), passes: streak.passes,
      ...(change === 'removed' ? { ok_at: new Date(atMs).toISOString() } : {}),
    }),
    kinds: JSON.stringify([change === 'removed' ? OK_AGAIN : STAYS_NOT_OK]),
    by,
  };
}

/** One waiter's health over one run: `notOk({state, detail, since})` for each not-ok pass, `ok()` for an ok one, `start()`
 *  when its mechanism starts watching (an ok after ok_after_seconds with no not-ok) and `stop()` when it ends. A carrier
 *  that keeps no places (the retired shell host) keeps no health: every call does nothing. */
export function waiterHealth({ carrier, declared, where = null, nowMs = () => Date.now(), signal = null, by = null, say = line => console.error(line) }) {
  const inert = { notOk: async () => {}, ok: async () => {}, start() {}, stop() {}, settled: () => Promise.resolve() };
  if (typeof carrier?.keepState !== 'function' || typeof carrier?.writeRecord !== 'function' || typeof carrier?.readCurrent !== 'function') return inert;
  const bounds = healthBounds(declared.health);
  const ms = name => bounds[name] * 1000;
  const waiterRef = declared.waiter_ref;
  const addressLabel = `${declared.emitted_record.address_label}::health`;
  const pathLabels = declared.emitted_record.path_labels;
  const who = { wake: carrier.wake ?? null, waiterRef, where, by };
  let streak;
  let loaded = false;
  let notOkThisRun = false;
  let timer = null;
  let queue = Promise.resolve();
  const said = (words, error) => say(`notice-when-something-shows-up: ${words} for ${waiterRef}: ${error?.message ?? error}`);

  async function load() {
    if (loaded) return;
    try {
      streak = (await carrier.readCurrent(addressLabel, waiterRef, where))?.state ?? null;
    } catch (error) {
      said('could not read the kept health', error);
      streak = null;
    }
    loaded = true;
  }
  async function keep(next) {
    try {
      await carrier.keepState(addressLabel, next, waiterRef);
      streak = next;
    } catch (error) {
      said('could not keep the health', error);
    }
  }
  /** Tells `change` for `next` and keeps `kept` with it; false when the engine did not take it. */
  async function tell(next, change, eventKey, kept, atMs) {
    try {
      await carrier.writeRecord({ addressLabel, waiterRef, pathLabels, payload: healthPayload(who, next, change, atMs), eventKey, state: kept });
      streak = kept;
      return true;
    } catch (error) {
      said(`could not tell the health (${change})`, error);
      return false;
    }
  }
  const run = work => (queue = queue.then(work).catch(error => said('health failed', error)));

  const health = {
    notOk({ state, detail = '', since = null } = {}) {
      notOkThisRun = true;
      return run(async () => {
        await load();
        const now = nowMs();
        let current = streak;
        if (current && !current.told && now - current.last_at > ms('new_streak_after_seconds')) current = null;
        const began = Number.isFinite(since) ? Math.min(since, now) : now;
        if (!current) current = { since: began, passes: 0, told: false, told_at: null };
        const next = { ...current, since: Math.min(current.since, began), state: String(state ?? 'not-ok'), detail: cut(detail), passes: current.passes + 1, last_at: now };
        const due = now - next.since >= ms('stays_not_ok_seconds') && (!next.told_at || now - next.told_at >= ms('tell_again_seconds'));
        if (due) {
          const told = { ...next, told: true, told_at: now };
          if (await tell(told, next.told ? 'changed' : 'added', `health:${next.since}:${next.passes}`, told, now)) return;
        }
        await keep(next);
      });
    },
    ok() {
      return run(async () => {
        await load();
        if (!streak) return;
        if (!streak.told) return keep(null);
        const now = nowMs();
        await tell(streak, 'removed', `health:${streak.since}:ok`, null, now);
      });
    },
    start() {
      if (timer || signal?.aborted) return;
      timer = setTimeout(() => {
        timer = null;
        if (!notOkThisRun && !signal?.aborted) void health.ok();
      }, ms('ok_after_seconds'));
      timer.unref?.();
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    /** Resolves when every health change asked so far is kept or told. */
    settled: () => queue,
  };
  return health;
}
