// tools/funnels-and-offers/read-data/funnel-flow.mjs
//
// A sales funnel as a directed state machine over offer nodes, resolved from the person's own records.
// Records read (all open sets, nothing here names an id, an offer, a price or an outcome):
//   funnel-graph        { id, entry_node }
//   funnel-node         { id, entry?, offer: { amount_cents, name, recurring? }, transitions: [{ on, to }], proof_gate?, route_path?, offer_ref? }
//   experiment          { id, state, result: { winner }, idea_ref?, node_ref? | node? }
//   experiment-variant  { variant_key | id, amount_cents, status? }
//   offer-experiment    { node_ref, outcome_links: { outcome: "idea-ref:<idea_ref>" } }
//   cta-link            { page, label, href, role?, attribution_key? }
//
// A buyer occupies one node. An outcome token (purchase, decline, anything the node names) advances the buyer along the
// node's transition with that `on`. A target that is not a node of the graph ends the flow.
//
// An offer row is a funnel node too: its `leads_to` entries ({ offer_id, price_option_id?, relation, shown_when: [moment],
// in_cart? }) are its transitions, one per moment it is shown at (`on` the moment, `to` the offer). `offerFunnelNodes`
// projects offer rows into funnel-node records and `offerLinksAt` reads the links of a moment from them, through the one
// transition reader (`readTransition`), so offer-to-offer links and funnel graphs are one model with one reader.
// `relation` is only a label a page's words key on; whether a buyer may be shown a target is decided by the one gate,
// tools/take-payments read-data/offer-eligibility.ts nextOfferIsEligible, which a caller passes as `keep`.
// The front price shown is the settled experiment's winning variant when one applies to the entry node, else the
// node's own offer price. Every answer is fail-soft: nothing found gives null, never a throw.

import { findByRef, sameReference } from './funnel-definition.mjs';

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const str = value => (typeof value === 'string' && value.trim() ? value : undefined);
const num = value => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

const IN_CART = ['swap', 'add'];

/**
 * One raw transition as { on, to } with what else it says: price_option_id (the price it leads to), relation (the label
 * a page's words key on) and in_cart ("swap" or "add", what taking it does to a cart), each only when given. Null when it
 * names no outcome or no target.
 */
export function readTransition(raw) {
  if (!isRecord(raw)) return null;
  const on = str(raw.on)?.trim();
  const to = str(raw.to)?.trim();
  if (!on || !to) return null;
  const priceOptionId = str(raw.price_option_id)?.trim();
  const relation = str(raw.relation)?.trim();
  const inCart = str(raw.in_cart)?.trim();
  return {
    on, to,
    ...(priceOptionId ? { price_option_id: priceOptionId } : {}),
    ...(relation ? { relation } : {}),
    ...(IN_CART.includes(inCart) ? { in_cart: inCart } : {}),
  };
}

/**
 * Offer rows as funnel-node records: the offer's label and first priced option as its offer (amount 0 when it has no
 * priced option, such as a booking), and each leads_to entry as one transition per moment it is shown at. Malformed rows
 * and entries are left out; nothing throws.
 */
export function offerFunnelNodes(offers) {
  return (Array.isArray(offers) ? offers : []).flatMap(row => {
    if (!isRecord(row) || !str(row.id)) return [];
    const priced = (Array.isArray(row.price_options) ? row.price_options : []).find(option => isRecord(option) && num(option.amount_cents) !== undefined);
    const links = Array.isArray(row.leads_to) ? row.leads_to : [];
    const transitions = links.flatMap(link => {
      if (!isRecord(link) || !str(link.offer_id)) return [];
      const moments = Array.isArray(link.shown_when) ? link.shown_when.filter(moment => str(moment)) : [];
      return moments.map(moment => ({ ...link, on: moment, to: link.offer_id }));
    });
    return [{
      id: row.id,
      offer_ref: row.id,
      offer: { amount_cents: priced ? priced.amount_cents : 0, name: str(row.label) ?? row.id, ...(priced && str(priced.interval) ? { recurring: priced.interval } : {}) },
      transitions,
    }];
  });
}

/**
 * The links shown at `moment` from the offers `from_offer_ids` names, in each source's leads_to order, each once per
 * (offer_id, price_option_id): [{ from_offer_id, offer_id, price_option_id|null, relation|null, in_cart|null }]. A link
 * is kept only when `keep(link)` says so (the eligibility gate); the first kept link of a target wins.
 */
export function offerLinksAt({ offers, from_offer_ids: fromIds, moment } = {}, keep = () => true) {
  const nodes = new Map(offerFunnelNodes(offers).map(node => [node.id, node]));
  const seen = new Set();
  const shown = [];
  for (const fromId of Array.isArray(fromIds) ? fromIds.filter(id => str(id)) : []) {
    for (const transition of (nodes.get(fromId)?.transitions ?? []).map(readTransition)) {
      if (!transition || transition.on !== moment) continue;
      const link = { from_offer_id: fromId, offer_id: transition.to, price_option_id: transition.price_option_id ?? null, relation: transition.relation ?? null, in_cart: transition.in_cart ?? null };
      const key = `${link.offer_id}\u0000${link.price_option_id ?? ''}`;
      if (seen.has(key) || !keep(link)) continue;
      seen.add(key);
      shown.push(link);
    }
  }
  return shown;
}

/** A raw funnel-node record as a FunnelNode, or null when it has no id, whole offer amount or offer name. */
export function readFunnelNode(raw) {
  if (!isRecord(raw)) return null;
  const id = str(raw.id);
  const offer = isRecord(raw.offer) ? raw.offer : undefined;
  const amount = offer ? num(offer.amount_cents) : undefined;
  const name = offer ? str(offer.name) : undefined;
  if (!id || amount === undefined || !name) return null;
  const transitions = Array.isArray(raw.transitions) ? raw.transitions.map(readTransition).filter(Boolean) : [];
  const recurring = offer ? str(offer.recurring) : undefined;
  return {
    id,
    entry: raw.entry === true,
    offer: { amount_cents: amount, name, ...(recurring ? { recurring } : {}) },
    ...(str(raw.proof_gate) ? { proof_gate: str(raw.proof_gate) } : {}),
    transitions,
    ...(str(raw.route_path) ? { route_path: str(raw.route_path) } : {}),
    ...(str(raw.offer_ref) ? { offer_ref: str(raw.offer_ref) } : {}),
  };
}

const SETTLED = new Set(['graduated', 'settled', 'concluded']);

/**
 * The winning front price that applies to a node, from settled experiments only (a running one never decides a live
 * price). The experiment applies when an offer-experiment links it to the node through its idea ref, or when the
 * experiment itself names the node. The winner key resolves to an amount through a variant record's `amount_cents`;
 * a winner with no such variant decides nothing (the key is never guessed to be an amount).
 */
export function resolveExperimentWinnerAmount(nodeId, experiments, variants, offerExperiments = []) {
  const linkedIdeaRefs = new Set();
  for (const link of offerExperiments) {
    if (!isRecord(link) || !sameReference(link.node_ref, nodeId)) continue;
    const outcome = isRecord(link.outcome_links) ? str(link.outcome_links.outcome) : undefined;
    if (outcome) linkedIdeaRefs.add(outcome.replace(/^idea-ref:/, ''));
  }
  const winnerAmount = key => {
    const variant = findByRef(variants.filter(item => isRecord(item) && item.status !== 'inactive'), key, ['variant_key', 'id']);
    return isRecord(variant) ? num(variant.amount_cents) : undefined;
  };
  for (const raw of experiments) {
    if (!isRecord(raw)) continue;
    const state = str(raw.state);
    if (!SETTLED.has(state)) continue;
    const winnerKey = isRecord(raw.result) ? str(raw.result.winner) : undefined;
    if (!winnerKey) continue;
    const ideaRef = str(raw.idea_ref);
    const linked = ideaRef ? linkedIdeaRefs.has(ideaRef) : false;
    const direct = sameReference(raw.node_ref, nodeId) || sameReference(raw.node, nodeId);
    if (!linked && !direct) continue;
    const arm = findByRef(Array.isArray(raw.arms) ? raw.arms : [], winnerKey);
    // A declared arm set owns this winner. A content-only, missing or ambiguous local arm is not a global price ref.
    const amount = Object.hasOwn(raw, 'arms') ? (arm ? num(arm.amount_cents) : undefined) : winnerAmount(winnerKey);
    if (amount !== undefined) return { amount_cents: amount, ref: str(raw.id) ?? 'experiment' };
  }
  return null;
}

/**
 * The flow of one graph: the entry step at its decided price, every step keyed by id, and the breadth-first visit order
 * from the entry (a cycle ends where it comes back). With `graphId` that graph is used, else the first.
 */
export function resolveFunnelFlow(graphs, nodes, experiments = [], variants = [], offerExperiments = [], graphId) {
  const graph = graphId
    ? findByRef(graphs, graphId)
    : graphs.find(isRecord);
  if (!graph) return null;
  const parsed = nodes.map(readFunnelNode).filter(node => node !== null);
  const byId = Object.fromEntries(parsed.map(node => [node.id, node]));
  const entryId = str(graph.entry_node);
  const entryNode = (entryId ? byId[entryId] : undefined) ?? parsed.find(node => node.entry);
  if (!entryNode) return null;
  const win = resolveExperimentWinnerAmount(entryNode.id, experiments, variants, offerExperiments);
  const steps = {};
  for (const node of parsed) {
    steps[node.id] = node.id === entryNode.id && win
      ? { ...node, display_amount_cents: win.amount_cents, price_source: 'experiment-winner', price_source_ref: win.ref }
      : { ...node, display_amount_cents: node.offer.amount_cents, price_source: 'node-offer' };
  }
  const order = [];
  const seen = new Set();
  const queue = [entryNode.id];
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id) || !steps[id]) continue;
    seen.add(id);
    order.push(id);
    for (const transition of steps[id].transitions) if (!seen.has(transition.to)) queue.push(transition.to);
  }
  return { graph_id: str(graph.id) ?? 'funnel', entry: steps[entryNode.id], steps, order };
}

/**
 * Move a buyer from `currentNodeId` along the transition whose `on` equals `outcome`. An unknown node or outcome ends
 * the flow; a target that is not a node of the graph is terminal (`target` still names it).
 */
export function advanceFunnel(flow, currentNodeId, outcome) {
  const node = flow.steps[currentNodeId];
  if (!node) return { next: null, target: null, terminal: true };
  const transition = node.transitions.find(item => item.on === outcome);
  if (!transition) return { next: null, target: null, terminal: true };
  const next = flow.steps[transition.to] ?? null;
  return { next, target: transition.to, terminal: next === null };
}

/** The buyer's current step from a cursor node id; a missing or unknown cursor is the top of the ladder. */
export function funnelStepAtCursor(flow, cursorNodeId) {
  return cursorNodeId && flow.steps[cursorNodeId] ? flow.steps[cursorNodeId] : flow.entry;
}

/** The call-to-action links of one page (or all), primary first, then in record order; a link needs a label and a href. */
export function resolveCtaLinks(records, pageId) {
  const links = records
    .filter(record => isRecord(record) && (!pageId || str(record.page) === pageId))
    .flatMap(record => {
      const label = str(record.label);
      const href = str(record.href);
      if (!label || !href) return [];
      return [{
        id: str(record.id) ?? `${str(record.page) ?? 'page'}:${label}`,
        label,
        role: str(record.role) ?? 'primary',
        href,
        ...(str(record.attribution_key) ? { attribution: str(record.attribution_key) } : {}),
      }];
    });
  return links.sort((a, b) => (a.role === 'primary' ? 0 : 1) - (b.role === 'primary' ? 0 : 1));
}
