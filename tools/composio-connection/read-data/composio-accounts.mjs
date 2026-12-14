// tools/composio-connection/read-data/composio-accounts.mjs
//
// Purpose: the list of the connected accounts that Composio holds for the vault's key: each account's id, the user id that
// owns it (the entity a tool run names as user_id), its toolkit, alias and status. With accountId, reads that exact account's
// documented metadata instead. Nothing is created, changed or removed. Every Composio tool finds the owning user id of an
// account here, not by a guess.
//
// Non-Negotiable Invariants:
// 1. The key is read from descriptor 4 only, when a request needs it, and sent only in its auth headers (makeKeyHeaders) of a request to
//    the Composio host, over https, never followed by a redirect (the same rule as composio-call.mjs).
// 2. The legacy list keeps its refusal contract. Exact-account reads omit remote error bodies and credential-resolution errors.
//    An answer that is not JSON is refused, never read as an empty list.
// 3. A toolkit name that is not a lower-case slug is refused before any request leaves.
// 4. No answer or error carries the key.

import { readFileSync } from 'node:fs';
import { makeKeyHeaders } from './composio-call.mjs';
import { stripSecretsFromText } from '../../keep-secrets-out-of-answers/read-data/strip-secrets.mjs';

const HELD_DESCRIPTOR = 4;
const SAID = 300;
const HOST = 'backend.composio.dev';
const LIST = `https://${HOST}/api/v3/connected_accounts`;
const PAGE_LIMIT = 100;
const MAX_PAGES = 50;

export class Refused extends Error {}

/** One account, in the shape a tool run reads: its id, its owning user id, its toolkit, alias and status. */
export function accountOf(item) {
  return {
    id: String(item?.id ?? ''),
    user_id: item?.user_id ?? null,
    toolkit: item?.toolkit?.slug ?? null,
    alias: item?.alias ?? null,
    status: item?.status ?? null,
  };
}

// Composio documents requested_scopes and requested_user_scopes as the most recent initiation's requested scopes, not
// provider grants. The unqualified scope value inside raw auth state has no such provenance and is deliberately not read.
// https://docs.composio.dev/reference/api-reference/connected-accounts/getConnectedAccountsByNanoid
function metadataOf(item, source, readAt, key) {
  const text = value => typeof value === 'string' ? stripSecretsFromText(value).split(key).join('[removed]') : null;
  const snapshot = (value, field) => {
    const reported = Array.isArray(value) && value.every(scope => typeof scope === 'string' && /^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope) && text(scope) === scope);
    return { status: reported ? 'reported' : 'unknown', scopes: reported ? [...value] : null, source: field };
  };
  return {
    id: text(item.id), user_id: text(item.user_id), toolkit: text(item.toolkit?.slug), alias: text(item.alias), status: text(item.status),
    auth_config_id: text(item.auth_config?.id), metadata_source: source, metadata_read_at: readAt,
    scopes: {
      requested: snapshot(item.requested_scopes, '$.requested_scopes'),
      requested_user: snapshot(item.requested_user_scopes, '$.requested_user_scopes'),
      granted: { status: 'unknown', scopes: null, source: null, reason: 'The documented account response does not establish provider-verified granted scopes.' },
    },
  };
}

/** `listAccounts({ toolkit, accountId? })`: accountOf rows, or one exact account with allowlisted metadata. */
export function makeComposioAccounts({ read = descriptor => readFileSync(descriptor, 'utf8'), send = fetch, now = () => new Date().toISOString() } = {}) {
  const headersOf = makeKeyHeaders(send);
  let key = null;
  const held = () => {
    if (key === null) key = String(read(HELD_DESCRIPTOR)).trim();
    if (!key) throw new Refused('The Composio key is not held: add composio-api-key to the vault, then run again.');
    return key;
  };
  return async function listAccounts({ toolkit, projectId, accountId } = {}) {
    if (accountId !== undefined) {
      if (typeof accountId !== 'string' || accountId.length > 128 || !/^ca_[A-Za-z0-9_-]+$/.test(accountId)) throw new Refused('Give one Composio connected account id (ca_...) for the exact account read.');
      if (toolkit !== undefined && (typeof toolkit !== 'string' || !/^[a-z0-9_-]+$/.test(toolkit))) throw new Refused('A toolkit is named by its lower-case slug.');
      // Use the same held key and project resolver as the list. Its errors may contain a remote response body, so none
      // crosses this metadata boundary. No alternate credential, token export or provider request is introduced here.
      let heldKey, headers;
      try {
        heldKey = held();
        if (accountId.includes(heldKey)) throw new Refused('The account id cannot carry the held credential.');
        headers = await headersOf(heldKey, projectId);
      }
      catch { throw new Refused('The exact account read could not resolve its held Composio key and project; check the existing connection owner.'); }
      const url = new URL(`${LIST}/${accountId}`);
      let reply, body;
      try {
        reply = await send(url, { method: 'GET', redirect: 'manual', headers: { ...headers, Accept: 'application/json' } });
        body = await reply.text();
      } catch { throw new Refused('Composio exact account metadata could not be read; no remote error details were returned.'); }
      if (!reply.ok) {
        const status = Number.isInteger(reply.status) && reply.status >= 100 && reply.status <= 599 ? reply.status : 'unknown';
        throw new Refused(`Composio refused the exact account read (HTTP ${status}); response details were omitted.`);
      }
      let item;
      try { item = JSON.parse(body); } catch { throw new Refused('Composio answered the exact account read with no JSON.'); }
      if (item?.id !== accountId) throw new Refused('The exact account reply does not match the requested account.');
      if (toolkit !== undefined && item.toolkit?.slug !== toolkit) throw new Refused('The exact account reply does not match the requested toolkit.');
      return [metadataOf(item, url.toString(), now(), heldKey)];
    }
    if (toolkit !== undefined && (typeof toolkit !== 'string' || !/^[a-z0-9_-]+$/.test(toolkit))) throw new Refused(`A toolkit is named by its lower-case slug, not ${JSON.stringify(toolkit)}.`);
    const accounts = [];
    let cursor = null;
    // Composio answers one page at a time, with next_cursor set while more accounts follow; every page is read to the end.
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const url = new URL(LIST);
      url.searchParams.set('limit', String(PAGE_LIMIT));
      if (toolkit) url.searchParams.set('toolkit_slugs', toolkit);
      if (cursor) url.searchParams.set('cursor', cursor);
      if (url.protocol !== 'https:' || url.hostname !== HOST) throw new Refused(`A Composio key goes only to ${HOST}, so nothing was sent to ${url.hostname}.`);
      const reply = await send(url, { method: 'GET', redirect: 'manual', headers: { ...await headersOf(held(), projectId), Accept: 'application/json' } });
      const text = await reply.text();
      if (!reply.ok) throw new Refused(`Composio refused the account list (${reply.status}): ${text.replace(/\s+/g, ' ').trim().slice(0, SAID)}`);
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw new Refused('Composio answered the account list with no JSON.'); }
      const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : null;
      if (!items) throw new Refused('Composio answered the account list without its items.');
      accounts.push(...items.map(accountOf));
      cursor = Array.isArray(parsed) ? null : (parsed.next_cursor || null);
      if (!cursor) return accounts;
    }
    throw new Refused(`The account list has more than ${MAX_PAGES} pages; nothing is read past that, so the list is not complete.`);
  };
}
