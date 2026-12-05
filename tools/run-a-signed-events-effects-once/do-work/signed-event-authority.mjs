// Transport for the original check-license-online authority. This file does not
// sign, hash, evaluate, or persist events; those operations remain with the
// checked Rust signed-event-effects consumer and its accepted-event store.

const HASH = /^1f:[0-9a-f]{64}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;

export class SignedEventAuthorityError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'SignedEventAuthorityError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
  }
}

function refuse(code, message) { throw new SignedEventAuthorityError(code, message); }

export function authorityOrigin(value) {
  let url;
  try { url = new URL(value); } catch { refuse('authority_configuration', 'A configured authority HTTPS origin is required.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    refuse('authority_configuration', 'The authority must be an HTTPS origin without credentials, a path, a query, or a fragment.');
  }
  return url.origin;
}

export function requestedEventIds(events) {
  if (!Array.isArray(events) || !events.length) refuse('invalid_request', 'At least one signed event is required.');
  const ids = [];
  for (const event of events) {
    if (!object(event) || !object(event.payload) || !object(event.proof)
      || !text(event.payload.event_id) || !text(event.payload.namespace)
      || !text(event.payload.idempotency_key) || !text(event.proof.signer_id)
      || !/^[0-9a-f]{128}$/i.test(event.proof.signature_hex ?? '')) {
      refuse('invalid_request', 'Each event must have its original payload, namespace, idempotency key, and Ed25519 proof.');
    }
    ids.push(event.payload.event_id);
  }
  return [...new Set(ids)];
}

// Empty receipts are valid on a replay, but every requested event must still
// have an admitted core hash. HTTP 200, a simulation result, or a dry run alone
// is not admission. SHA256 fallback hashes are intentionally not this contract.
export function requireAdmission(answer, eventIds) {
  if (!object(answer) || !Array.isArray(answer.receipts) || !object(answer.evaluation)
    || !object(answer.evaluation.event_hashes) || !object(answer.evaluation.superseded_events)
    || !Array.isArray(answer.evaluation.effects)) {
    refuse('invalid_admission', 'The authority did not return an admitted evaluation and append receipts.');
  }
  const requested = new Set(eventIds);
  for (const id of requested) {
    if (!HASH.test(answer.evaluation.event_hashes[id] ?? '')) {
      refuse('incomplete_admission', `The authority did not acknowledge event ${id} with its original core hash.`);
    }
  }
  const received = new Set();
  for (const receipt of answer.receipts) {
    if (!object(receipt) || !requested.has(receipt.event_id) || received.has(receipt.event_id)
      || !Number.isSafeInteger(receipt.accepted_event_count_after_append)
      || receipt.accepted_event_count_after_append < 1) {
      refuse('invalid_receipt', 'The authority returned an unexpected or invalid append receipt.');
    }
    received.add(receipt.event_id);
  }
  for (const [oldId, nextId] of Object.entries(answer.evaluation.superseded_events)) {
    if (!text(oldId) || !text(nextId)) refuse('invalid_admission', 'The authority returned an invalid supersession map.');
  }
  return answer;
}

export function requireRustAdmission(answer, eventIds) {
  if (!object(answer) || answer.ok !== true || answer.dry_run !== false
    || !Number.isInteger(answer.authority_status) || answer.authority_status < 200 || answer.authority_status >= 300
    || !Array.isArray(answer.event_ids) || answer.event_ids.length !== eventIds.length
    || eventIds.some(id => !answer.event_ids.includes(id))) {
    refuse('not_admitted', 'The original signer did not confirm a completed authority admission.');
  }
  return requireAdmission(answer.response, eventIds);
}

async function originalPublicFetch() {
  // Keep the same address guard and run proxy as other Workshop network owners.
  // In particular, a denied CONNECT is not retried through a direct connection.
  const { nodePublicFetch } = await import('../../http-client/do-work/node-public-fetch.mjs');
  return nodePublicFetch({ maxBytes: 2 * 1024 * 1024, timeoutMs: 30000 });
}

export function createSignedEventAuthority({ authorityUrl }, { fetchImpl } = {}) {
  const origin = authorityOrigin(authorityUrl);
  let transport = fetchImpl;
  const request = async (path, { method = 'GET', body } = {}) => {
    transport ??= await originalPublicFetch();
    const response = await transport(new URL(path, origin).href, {
      method,
      redirect: 'error',
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      throw new SignedEventAuthorityError('authority_rejected', `The signed-event authority returned HTTP ${response.status}.`, { status: response.status });
    }
    let answer;
    try { answer = await response.json(); } catch { refuse('invalid_reply', 'The signed-event authority did not return JSON.'); }
    if (!object(answer)) refuse('invalid_reply', 'The signed-event authority did not return an object.');
    return answer;
  };
  return Object.freeze({
    async health() {
      const answer = await request('/health');
      return { ...answer, ready: answer.signed_event_effect_lifecycle_loaded === true && answer.lifecycle_error_count === 0 };
    },
    async admit(events) {
      const ids = requestedEventIds(events);
      return requireAdmission(await request('/signed-events', { method: 'POST', body: { events } }), ids);
    },
    async listEffects({ subject, kind, object: objectRef } = {}) {
      if (!text(subject)) refuse('invalid_request', 'A subject is required when reading admitted effects.');
      const query = new URLSearchParams({ subject });
      if (kind !== undefined) {
        if (!text(kind)) refuse('invalid_request', 'Effect kind must be nonempty text.');
        query.set('kind', kind);
      }
      if (objectRef !== undefined) {
        if (!text(objectRef)) refuse('invalid_request', 'Effect object must be nonempty text.');
        query.set('object', objectRef);
      }
      const answer = await request(`/effects?${query}`);
      if (!Array.isArray(answer.effects) || answer.effects.some(effect => !object(effect)
        || effect.subject !== subject || (kind !== undefined && effect.kind !== kind)
        || (objectRef !== undefined && effect.object !== objectRef))) {
        refuse('invalid_effects', 'The authority returned effects outside the requested subject and filters.');
      }
      return answer;
    },
  });
}
