// tools/paid-access/read-data/effect-lifecycle.mjs
//
// Track an effect from start to finish: fold a person's effects (read-data/payment-effects.mjs) into the episodes they
// belong to and each episode's current state, then into the capabilities the person holds now. Ported from
// bitfield-packages packages/capability-effect-lifecycle (do-work/current-capability-state.mjs) with its tests.
//
//   observedLifecycleFactSet({ effects, lifecycle })                  -> [{ episode_ref, offer_id, subject, state, started_at, ended_at?, events }]
//   currentCapabilityState({ effects, offers, lifecycle, subject?, nowMs? })  -> { episodes, active_offers, capabilities, limits }
//
// Blind to products and providers: an episode is found by the lifecycle row's `episode_keys`, a state change by its
// `transitions` rows, and a capability by the offer row's `access_refs`. Nothing here names an offer, a provider or an
// effect kind. Pure: the same effects always give the same state, whatever order they arrive in. An offer row that
// asks for no money is active for everyone; `limits` names each capability held only within an allowance
// ({ [access_ref]: [allowance row without its access, one per active offer] }); any active offer that grants it
// without an allowance lifts the limit.
//
// Changed from the package: `subject` (when given) keeps only that person's episodes, judged on the subject of the
// effect that started each episode, so a refund or a cancellation that names someone else's address (or only its own
// provider reference) still ends the episode it belongs to; the installed lifecycle row is the person's own record
// (or read-data/take-payments-events.json), not a table inside the package.
//
// A price option may say how long one of its offer's access refs lasts after the purchase: `access_lasts_days`
// ({ [access_ref]: whole days }). The episode keeps the price option its starting effect names, and that ref is held
// only from the episode's start until that many days later, by the caller's clock (`nowMs`); with no clock it is not
// held, since nobody can say the window is open. Every other ref of the offer lasts as long as the episode. The option is
// looked up among the offer's `price_options` and its `retired_price_options` (options no longer sold, kept so a purchase
// made under one is still read by its own terms).
//
// One payment may name several items (`order_lines`, a cart): each line is held from that payment's episode. A line whose
// option is taken once lasts until the payment is reversed in full; a line whose option repeats also ends when the episode's
// own effects end it (the subscription the cart made is cancelled), so a one-time item bought beside a subscription is kept.

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const present = value => value !== undefined && value !== null && value !== '';

function episodeOf(effect, lifecycle) {
  const material = object(effect.material) ? effect.material : {};
  for (const key of lifecycle.episode_keys ?? []) if (present(material[key])) return String(material[key]);
  return null;
}

// A transition row's `when` names one attribute of the effect and the values it must be among (`in`) or must not be among
// (`not_in`, which an absent attribute is never among); a `when` that gives neither list holds for no effect.
function whenHolds(when, material) {
  const value = material[when.attribute];
  if (Array.isArray(when.in) && !when.in.includes(value)) return false;
  if (Array.isArray(when.not_in) && when.not_in.includes(value)) return false;
  return Array.isArray(when.in) || Array.isArray(when.not_in);
}

function transitionFor(effect, lifecycle) {
  const material = object(effect.material) ? effect.material : {};
  return (lifecycle.transitions ?? []).find(row => row.effect_kind === effect.kind && (!row.when || whenHolds(row.when, material))) ?? null;
}

// A transition row that `reverses` a payment (it names the attribute that says which one, such as the payment's own
// reference) moves an episode only when that payment is the episode's latest start: a reversal of an earlier start, while a
// later one runs (a refund of last month's invoice after this month's was paid), leaves the episode as it is, and so does a
// reversal that names no payment while the latest start names one (nobody can say it reverses that payment). Only a start
// that names no payment (a purchase kept before payments were named) is moved by a reversal that names none either.
function reversesAnotherStart(transition, material, latestStart) {
  const key = transition.reverses;
  if (!present(key) || !latestStart || !present(latestStart[key])) return false;
  return !present(material?.[key]) || String(material[key]) !== String(latestStart[key]);
}

const occurredAt = effect => String(effect.material?.occurred_at ?? '');
const order = (a, b) => occurredAt(a).localeCompare(occurredAt(b)) || String(a.effect_id).localeCompare(String(b.effect_id));

export function observedLifecycleFactSet({ effects, lifecycle }) {
  if (!object(lifecycle) || !Array.isArray(lifecycle.transitions)) throw new Error('A lifecycle row with transitions is needed.');
  const episodes = new Map();
  const orders = new Map();
  const reversals = new Map();
  const reversedItems = new Map();
  const latestStarts = new Map();
  for (const effect of [...(effects ?? [])].filter(object).sort(order)) {
    const ref = episodeOf(effect, lifecycle);
    const transition = transitionFor(effect, lifecycle);
    if (!ref || !transition) continue;
    if (reversesAnotherStart(transition, effect.material, latestStarts.get(ref))) continue;
    if (transition.to === 'active') latestStarts.set(ref, object(effect.material) ? effect.material : {});
    const episode = episodes.get(ref) ?? { episode_ref: ref, offer_id: null, subject: effect.subject, state: null, started_at: null, events: [] };
    // The offer is named by the effect that starts the episode; a later effect may not know it (a renewal of a
    // subscription bought before its offer was recorded), and then the episode keeps the one it has.
    if (!episode.offer_id && present(effect.material?.offer_id)) episode.offer_id = effect.material.offer_id;
    if (!episode.price_option_id && present(effect.material?.price_option_id)) episode.price_option_id = String(effect.material.price_option_id);
    if (transition.to === 'active' && episode.state !== 'active') { episode.started_at = occurredAt(effect); delete episode.ended_at; }
    if (transition.to === 'ended' && episode.state !== 'ended') episode.ended_at = occurredAt(effect);
    episode.state = transition.to;
    episode.events.push({ effect_id: effect.effect_id, kind: effect.kind, at: occurredAt(effect) });
    episodes.set(ref, episode);
    const material = effect.material;
    if (present(material?.order_line_key)) {
      episode.order_line_key = material.order_line_key;
      // A full reversal of a specific purchased item must not be undone by
      // replay or a later renewal of that same original order episode.
      if (transition.to === 'ended' && material.full_reversal === true && !reversedItems.has(ref)) {
        reversedItems.set(ref, occurredAt(effect));
      }
    }
    if (transition.to === 'active' && Array.isArray(material?.order_lines) && !orders.has(ref)) {
      orders.set(ref, { lines: material.order_lines, amount: Number(material.amount_due_today_cents), currency: material.currency, at: occurredAt(effect), subject: effect.subject, payment: present(material.provider_object_ref) ? String(material.provider_object_ref) : null });
    }
    if (transition.to === 'ended') {
      const ended = reversals.get(ref) ?? [];
      ended.push({ full: material?.full_reversal === true, amount: Number(material?.amount_due_today_cents), currency: material?.currency, at: occurredAt(effect) });
      reversals.set(ref, ended);
    }
  }
  for (const [ref, paid] of orders) {
    const episode = episodes.get(ref);
    // An order that repeats is an episode of its subscription, while a refund of the payment that bought it names that
    // payment: both are read, so reversing the whole payment ends the whole order either way.
    const reversed = [...(reversals.get(ref) ?? []), ...(paid.payment && paid.payment !== ref ? reversals.get(paid.payment) ?? [] : [])];
    const refund = reversed.find(event => event.full || (event.currency === paid.currency && event.amount >= paid.amount));
    episode.order_lines = paid.lines;
    // What the episode's own effects say of it (a subscription renewed or ended) is what its repeating lines follow; the
    // order as a whole ends only when its payment is reversed.
    episode.repeat_state = episode.state;
    episode.subject = paid.subject;
    episode.started_at = paid.at;
    episode.state = refund ? 'ended' : 'active';
    if (refund) episode.ended_at = refund.at;
    else delete episode.ended_at;
  }
  for (const [ref, at] of reversedItems) {
    const episode = episodes.get(ref);
    episode.state = 'ended';
    episode.ended_at = at;
  }
  return [...episodes.values()];
}

const DAY_MS = 86_400_000;

/** Whether a price option repeats: everything its `payment_timing` does not say is taken once (or free), as a checkout reads it. */
const ONCE_TIMINGS = ['one_time', 'one-time', 'free'];
const repeats = option => !ONCE_TIMINGS.includes(String(option.payment_timing ?? '').trim().toLowerCase());

/** The price option an episode was bought under, among the offer's sold and retired options, or null. */
function optionOf(offer, priceOptionId) {
  if (!present(priceOptionId)) return null;
  const options = [...(Array.isArray(offer.price_options) ? offer.price_options : []), ...(Array.isArray(offer.retired_price_options) ? offer.retired_price_options : [])];
  return options.find(option => object(option) && option.id === priceOptionId) ?? null;
}

/** The refs one active episode gives now: the offer's access refs, less each one whose option-given days are over. */
function refsOfEpisode(offer, episode, nowMs) {
  const lasts = optionOf(offer, episode.price_option_id)?.access_lasts_days;
  const refs = Array.isArray(offer.access_refs) ? offer.access_refs : [];
  if (!object(lasts)) return refs;
  const startedMs = Date.parse(episode.started_at);
  return refs.filter(ref => {
    if (!Object.hasOwn(lasts, ref)) return true;
    const days = lasts[ref];
    if (!Number.isSafeInteger(days) || days <= 0 || !Number.isFinite(startedMs) || !Number.isFinite(nowMs)) return false;
    return nowMs >= startedMs && nowMs < startedMs + days * DAY_MS;
  });
}

export function currentCapabilityState({ effects, offers, lifecycle, subject, nowMs }) {
  const episodes = observedLifecycleFactSet({ effects, lifecycle }).filter(episode => subject === undefined || episode.subject === subject);
  const offerById = new Map((offers ?? []).filter(object).map(offer => [offer.id, offer]));
  // An offer that asks for no money is held by everyone, with no episode.
  const free = [...offerById.values()].filter(offer => (offer.price_options ?? []).every(option => !(option?.amount_cents > 0))).map(offer => offer.id);
  const activeEpisodes = episodes.filter(episode => episode.state === 'active').flatMap(episode => {
    if (!Array.isArray(episode.order_lines)) {
      const offer = offerById.get(episode.offer_id);
      if (!offer || (episode.order_line_key && !optionOf(offer, episode.price_option_id))) return [];
      return [episode];
    }
    return episode.order_lines.flatMap(({ offer_id, price_option_id }) => {
      const offer = offerById.get(offer_id);
      const option = offer ? optionOf(offer, price_option_id) : null;
      if (!option || (repeats(option) && episode.repeat_state !== 'active')) return [];
      return [{ ...episode, offer_id, price_option_id }];
    });
  });
  const paid = activeEpisodes.map(episode => episode.offer_id);
  const activeOffers = [...new Set([...free, ...paid])];
  const capabilities = [...new Set([
    ...free.flatMap(id => offerById.get(id).access_refs ?? []),
    ...activeEpisodes.flatMap(episode => refsOfEpisode(offerById.get(episode.offer_id), episode, nowMs)),
  ])].sort();
  const limits = {};
  for (const access of capabilities) {
    const granted = activeOffers.map(id => offerById.get(id)).filter(offer => (offer.access_refs ?? []).includes(access))
      .map(offer => (offer.allowances ?? []).find(row => row?.access === access) ?? null);
    // Every active offer's allowance row for it, as the row says it (count, amount, period); the consumer combines them.
    if (granted.every(Boolean)) limits[access] = granted.map(({ access: _access, ...row }) => row);
  }
  return { episodes, active_offers: activeOffers, capabilities, limits };
}
