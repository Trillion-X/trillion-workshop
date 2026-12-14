// tools/social-posts/read-data/send-a-post.mjs
//
// Purpose: send one of the person's posts to one of its destinations, once its time has come, through the publisher
// of that place (@opencoredev/social-sdk, MIT, or a publisher shaped like one), and answer the outcome as the post to keep
// (`keep`; the post and the destination's connection are handed in as `records`, and the run stores nothing). A place's row (read-data/post-places.json) says which publisher, how its options are filled and which hosts
// a held value may go to; the destination is one of the person's connection records. One tool row (tool:send-a-post) sends to every place, and its input `place` (the place's slug) chooses the
// variant of the row that names that place's connection kind, held fields and renewal (place-variants.mjs makes them
// from the place rows): the engine hands this run that connection's held values on descriptors 4, 5, ... in the order the place's options name them (`heldFields`), and
// the run's input names which of the person's accounts of that kind (`account_id`).
//
// Non-Negotiable Invariants:
//   1. Only an approved or scheduled post whose time has come is sent, only to a destination it names, and only the
//      approved content.
//   2. A held value reaches a publisher only as a one-use stand-in. The fetch the publisher is handed puts the real
//      value in its place as the request leaves, only for the place's own hosts, and never follows a redirect while
//      carrying one. A stand-in found on any other host refuses the request before anything is sent.
//   3. A destination the post carries as "not known" is never sent again by itself: it is resent only when the
//      caller names it (resend: true) after looking at the place. Every send hands the place an idempotency key made
//      from the post, the account and the attempt, so a send repeated after a cut-off run is one request to the place.
//   4. A destination that already took the post is never sent it again.
//   5. Nothing here names a place, a vendor or a person.
//   6. A post's file comes only from the person's own files, as the address the caller gives: a place is handed a share of it
//      (a signed link that expires) or its bytes streamed a page at a time. No copy of the file is kept here.
//   7. A post goes at its time only through a timed run of workflow:send-each-post-at-its-time, which hands this tool the
//      armed_at the post was set with: a post taken back, changed or set again sends nothing at the old time.
//
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SocialError, connectedAccountRef, createSocial } from '@opencoredev/social-sdk';
import { instagram } from '@opencoredev/social-sdk/instagram';
import { linkedin } from '@opencoredev/social-sdk/linkedin';
import { threads } from '@opencoredev/social-sdk/threads';
import { tiktok } from '@opencoredev/social-sdk/tiktok';
import { x } from '@opencoredev/social-sdk/x';
import { youtube } from '@opencoredev/social-sdk/youtube';
import settings from './posts.json' with { type: 'json' };
import placeRows from './post-places.json' with { type: 'json' };
import { heldFields, isHeld, settingsForPlace, wordsOf } from './posts.mjs';
import { facebookPage } from './publisher-facebook-page.mjs';
import { requests } from './publisher-requests.mjs';
import { substack } from './publisher-substack.mjs';
import { reachesSomeone, shaped } from './post-shape.mjs';
import { relayNameOf, slugOf } from './place-variants.mjs';
import { keepRows, recordsIn, valueAt, withKept } from './records-in.mjs';
import { formatOf, publishByFormat } from './publish-by-format.mjs';

// The publishers this tool carries, bound by the names place rows use (`adapter`). A place whose adapter is not here
// is refused in plain words.
export const PUBLISHERS = { 'facebook-page': facebookPage, instagram, linkedin, requests, substack, threads, tiktok, x, youtube };
const FIRST_HELD_DESCRIPTOR = 4;
const TYPE = settings.record_type;
const PLACES = placeRows.places;
const RELAYS = placeRows.relays ?? [];
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fillWords = (words, values) => words.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? '');

class Refused extends Error {}
// A refusal made here, wherever a publisher wrapped it.
const ours = error => { for (let at = error, depth = 0; at && depth < 6; at = at.cause, depth += 1) if (at instanceof Refused) return at; return null; };

/** The held values the engine handed this run, by field: descriptor 4 onwards, in the order the place names them.
 *  A descriptor is read to its end once, so each value is read the first time a request needs it and kept only in this
 *  run's memory for its later requests (a place that signs several requests); it is never written anywhere. */
export function heldFromDescriptors(place, read = descriptor => readFileSync(descriptor, 'utf8')) {
  const fields = heldFields(place.options);
  const kept = new Map();
  return field => {
    const at = fields.indexOf(field);
    if (at < 0) throw new Refused(`${place.label} does not sign with a ${field.replace(/_/g, ' ')}.`);
    if (!kept.has(field)) kept.set(field, read(FIRST_HELD_DESCRIPTOR + at).trim());
    const value = kept.get(field);
    if (!value) throw new Refused(`Your ${place.label} connection holds no ${field.replace(/_/g, ' ')}. Connect ${place.label} again.`);
    return value;
  };
}

// A value made from a held one as the request leaves, by its place row's `sign` (`{held, sign}`), so the held value
// itself never goes anywhere. One kind: `jwt-hs256`, a token signed with HMAC-SHA256 from a held value written
// `<key id>:<hex secret>`, with the row's claims, issued now and good for the row's seconds.
const SIGNERS = {
  'jwt-hs256': (value, sign) => {
    const [keyId, secretHex] = value.split(':');
    if (!keyId || !/^[0-9a-f]+$/i.test(secretHex ?? '')) throw new Refused('A held key that signs a token is written as its id and its secret, joined by a colon. Connect the place again.');
    const now = Math.floor(Date.now() / 1000);
    const part = fields => Buffer.from(JSON.stringify(fields)).toString('base64url');
    const unsigned = `${part({ alg: 'HS256', typ: 'JWT', kid: keyId })}.${part({ iat: now, exp: now + sign.seconds, ...sign.claims })}`;
    return `${unsigned}.${createHmac('sha256', Buffer.from(secretHex, 'hex')).update(unsigned).digest('base64url')}`;
  },
};
function signed(value, sign) {
  const signer = SIGNERS[sign.kind];
  if (!signer) throw new Refused(`This tool cannot make a ${sign.kind} from a held value.`);
  return signer(value, sign);
}

// A setting the place takes in a request of its own that the publisher does not carry (the place row's synthetic_disclosure.sent_in:
// the address part of the request, and the path in its JSON body): the sender puts the value there as the request leaves, and a send
// that never made that request says so rather than leave the place untold.
export function injectingSend(send, { url_includes: urlIncludes, path_ends_with: pathEnds, body_path: path, skip_when_body: skip = {} }, value, seen = { count: 0 }) {
  const matches = url => (urlIncludes !== undefined ? String(url).includes(urlIncludes) : URL.canParse(String(url)) && new URL(String(url)).pathname.endsWith(pathEnds));
  return async (url, init = {}) => {
    if ((init.method ?? 'GET') === 'POST' && matches(url) && typeof init.body === 'string') {
      const body = JSON.parse(init.body);
      // A place can accept a setting on a parent container while rejecting it on
      // its children. Keep excluded requests byte-for-byte and do not count them
      // as evidence that the setting reached the actual published container.
      if (Object.entries(skip).some(([key, values]) => values.includes(body[key]))) return send(url, init);
      let at = body;
      for (const key of path.slice(0, -1)) at = at[key] = object(at[key]) ? at[key] : {};
      at[path.at(-1)] = value;
      seen.count += 1;
      return send(url, { ...init, body: JSON.stringify(body) });
    }
    return send(url, init);
  };
}
// An account a relay holds the sign-in of (a place row's relay, read-data/post-places.json `relays`): the account's own token is
// never handed to this run, so the publisher's held values are this one word, and the relay sends each request for it. The word
// is taken out of every request before the relay is asked; it never reaches the place or the relay.
export const RELAYED = 'relayed-account-sign-in';
// Headers the relay sets itself, or that only describe the body the relay rewrites.
const RELAY_OWNS = new Set(['authorization', 'content-length', 'host', 'connection', 'transfer-encoding', 'content-encoding']);

/** The send a publisher's requests go through when a relay holds the account's sign-in. A request to one of the place's hosts goes
 *  to the relay with its JSON body. A run that holds the relay's key reaches only the relay's host, so a file's bytes never leave
 *  this run: a byte request to an upload address the relay's own answer named (an app's Location for a large file) is sent once
 *  through the relay as the file's share (binary_body), which the relay fetches and sends whole, and the place's answer to it
 *  answers every chunk the publisher would have sent. The address is kept only in this run's memory. Any other host, a body that
 *  is not JSON for the relay, bytes for an address no answer named, or bytes with no share, is refused before it leaves. */
export function relaySend({ relay, connection, hosts, upload, proxy, share = null }) {
  const plain = object(connection?.plain) ? connection.plain : {};
  const accountId = plain[relay.request.account.plain];
  const userId = plain[relay.request.owner.plain];
  if (typeof accountId !== 'string' || !accountId) throw new Refused(`This connection does not say its ${relay.label} account (${relay.request.account.plain}), so nothing can be sent through ${relay.label}. Connect it again.`);
  const uploads = new Set();
  let finished = null;
  const responseOf = answer => {
    const replyHeaders = new Headers();
    for (const [name, value] of Object.entries(object(answer.headers) ? answer.headers : {})) {
      if (!RELAY_OWNS.has(name.toLowerCase()) && name.toLowerCase() !== 'location') replyHeaders.set(name, Array.isArray(value) ? value.join(', ') : String(value));
    }
    const status = answer.status;
    if (!Number.isInteger(status) || status < 200 || status >= 600) throw new Error(`${relay.label} did not return the place's response status.`);
    const text = [204, 205, 304].includes(status) || answer.data === null || answer.data === undefined ? null : typeof answer.data === 'string' ? answer.data : JSON.stringify(answer.data);
    if (text !== null && !replyHeaders.has('content-type')) replyHeaders.set('content-type', 'application/json');
    return new Response(text, { status, headers: replyHeaders });
  };
  return async (input, init = {}) => {
    const source = input instanceof Request ? input : null;
    const url = new URL(String(source ? source.url : input));
    const method = init.method ?? source?.method ?? 'GET';
    const headers = new Headers(init.headers ?? source?.headers ?? undefined);
    const body = init.body !== undefined ? init.body : source?.body ?? undefined;
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.includes(url.hostname)) {
      throw refusedBeforeSending(`${relay.label} sends only to the HTTPS place hosts, so nothing was sent to ${url.hostname}.`);
    }
    if (uploads.has(url.toString())) {
      if (method !== upload.method) throw refusedBeforeSending('The upload session does not take this request method.');
      const bytes = body !== undefined && body !== null;
      if (bytes && finished) return finished.clone();
      if (bytes && !share?.url) throw refusedBeforeSending(`${relay.label} sends a file only from its share, and this send has none, so nothing was sent.`);
      const kept = [...headers].filter(([name, value]) => !RELAY_OWNS.has(name.toLowerCase()) && !value.includes(RELAYED) && !(bytes && name.toLowerCase() === 'content-range'));
      const answer = await proxy({ endpoint: url.toString(), method, ...(bytes ? { binary_body: { url: share.url, ...(share.media_type ? { content_type: share.media_type } : {}) } } : {}), ...(kept.length ? { parameters: kept.map(([name, value]) => ({ name, value, in: 'header' })) } : {}) }, accountId, userId || undefined);
      const reply = responseOf(answer);
      if (bytes && reply.status >= 200 && reply.status < 300) finished = reply.clone();
      return reply;
    }
    for (const [name, value] of [...url.searchParams]) if (value === RELAYED) url.searchParams.delete(name);
    let json;
    if (body !== undefined && body !== null) {
      const text = body instanceof URLSearchParams ? null : typeof body === 'string' ? body : null;
      if (text === null) throw refusedBeforeSending(`${relay.label} takes a request's body as JSON; this request carried bytes or a form, so nothing was sent.`);
      if (text.includes(RELAYED)) throw refusedBeforeSending('A request body asked for the account\'s own token, which the relay holds, so nothing was sent.');
      try { json = JSON.parse(text); } catch { throw refusedBeforeSending(`${relay.label} takes a request's body as JSON; this one was not, so nothing was sent.`); }
    }
    const parameters = [...headers].filter(([name, value]) => !RELAY_OWNS.has(name.toLowerCase()) && !value.includes(RELAYED)).map(([name, value]) => ({ name, value, in: 'header' }));
    const answer = await proxy({ endpoint: url.toString(), method, ...(json !== undefined ? { body: json } : {}), ...(parameters.length ? { parameters } : {}) }, accountId, userId || undefined);
    const replyHeaders = new Headers();
    for (const [name, value] of Object.entries(object(answer.headers) ? answer.headers : {})) {
      if (!RELAY_OWNS.has(name.toLowerCase())) replyHeaders.set(name, Array.isArray(value) ? value.join(', ') : String(value));
    }
    const location = replyHeaders.get('location');
    const status = answer.status;
    if (!Number.isInteger(status) || status < 200 || status >= 600) throw new Error(`${relay.label} did not return the place's response status.`);
    if (location) {
      const isUploadStart = upload && method === 'POST' && url.pathname === upload.start_path
        && url.searchParams.get(upload.query.name) === upload.query.value && status >= 200 && status < 300;
      const destination = URL.canParse(location) ? new URL(location) : null;
      if (isUploadStart && destination?.protocol === 'https:' && !destination.username && !destination.password
          && !destination.port && hosts.includes(destination.hostname)) uploads.add(destination.toString());
      else replyHeaders.delete('location');
    }
    const text = [204, 205, 304].includes(status) || answer.data === null || answer.data === undefined ? null : typeof answer.data === 'string' ? answer.data : JSON.stringify(answer.data);
    if (text !== null && !replyHeaders.has('content-type')) replyHeaders.set('content-type', 'application/json');
    return new Response(text, { status, headers: replyHeaders });
  };
}

// The fetch a publisher is handed: each stand-in in the address, a header or a text body becomes the person's value
// as the request leaves, and only for the place's own hosts. What it refuses is refused before the request leaves, as
// the publishers' own error that is never sent again (invalid_input), so no publisher takes it for a cut-off send.
const refusedBeforeSending = message => new SocialError({ code: 'invalid_input', operation: 'held-fetch', message, retryDisposition: { kind: 'never' } });
export function heldFetch({ standIns, hosts, send = fetch }) {
  return async (input, init = {}) => {
    const source = input instanceof Request ? input : null;
    let url = String(source ? source.url : input);
    const headers = new Headers(init.headers ?? source?.headers ?? undefined);
    let body = init.body !== undefined ? init.body : source?.body ?? undefined;
    if (body instanceof URLSearchParams) body = body.toString();
    const seen = [...standIns.keys()].filter(mark => url.includes(mark) || [...headers.values()].some(value => value.includes(mark)) || (typeof body === 'string' && body.includes(mark)));
    if (seen.length) {
      const host = new URL(url).hostname;
      if (!hosts.includes(host)) throw refusedBeforeSending(`A connection's key goes only to ${hosts.join(', ')}, so nothing was sent to ${host}.`);
      for (const mark of seen) {
        let value;
        try { value = standIns.get(mark)(); } catch (error) { throw refusedBeforeSending(error.message); }
        url = url.split(mark).join(encodeURIComponent(value));
        for (const [name, current] of [...headers]) if (current.includes(mark)) headers.set(name, current.split(mark).join(value));
        if (typeof body === 'string') body = body.split(mark).join(value);
      }
    }
    const streamed = body instanceof ReadableStream;
    return send(url, { method: init.method ?? source?.method ?? 'GET', headers, ...(body !== undefined && body !== null ? { body } : {}), ...(streamed ? { duplex: 'half' } : {}), ...(init.signal ?? source?.signal ? { signal: init.signal ?? source.signal } : {}), redirect: seen.length ? 'manual' : init.redirect ?? source?.redirect ?? 'follow' });
  };
}

// One value of a publisher's options, from where its place row says it comes.
const leaf = value => isHeld(value) || (object(value) && ['plain', 'service_origin', 'value'].some(key => key in value) && Object.keys(value).length === 1);
function filled(template, { plain, standIn, label }) {
  if (Array.isArray(template)) return template.map(item => filled(item, { plain, standIn, label }));
  if (!object(template)) return template;
  if (leaf(template)) {
    if ('value' in template) return template.value;
    if (template.service_origin) throw new Refused(`${label} needs a public address of the person's own service, which this run does not have.`);
    if ('plain' in template) {
      const found = plain[template.plain];
      if (typeof found !== 'string' || !found) throw new Refused(`Your ${label} connection does not say its ${template.plain.replace(/_/g, ' ')}, so nothing can be posted there. Connect ${label} again.`);
      return found;
    }
    return standIn(template.held, template.sign);
  }
  return Object.fromEntries(Object.entries(template).map(([key, item]) => [key, filled(item, { plain, standIn, label })]));
}

/** A publisher for one connection: its options filled, its fetch holding the person's values. */
export function publisherFor(place, connection, { held, send = fetch, publishers = PUBLISHERS }) {
  const plain = object(connection.plain) ? connection.plain : {};
  const standIns = new Map();
  const standIn = (field, sign) => {
    const mark = `held-${crypto.randomUUID().replace(/-/g, '')}`;
    standIns.set(mark, () => (sign ? signed(held(field), sign) : held(field)));
    return mark;
  };
  const options = filled(place.options, { plain, standIn, label: place.label });
  const readable = template => filled(template, { plain, standIn: () => { throw new Refused(`${place.label}'s account and hosts are named by readable fields, never held ones.`); }, label: place.label });
  const accountId = readable(place.account);
  const hosts = place.hosts.map(item => (typeof item === 'string' ? item : URL.canParse(readable(item)) ? new URL(readable(item)).hostname : null)).filter(Boolean);
  const make = publishers[place.adapter];
  if (typeof make !== 'function') throw new Refused(`This tool cannot post to ${place.label} yet.`);
  const publisherOptions = { ...options, fetch: heldFetch({ standIns, hosts, send }) };
  const publisher = make(publisherOptions);
  // The place's publishing limit, when its row says where it is read: the address with the account in it and each query
  // value filled like the options (a held one stays a stand-in until the request leaves, or the relay's own sign-in).
  const limit = object(place.publishing_limit) ? place.publishing_limit : null;
  const limitUrl = limit ? (() => {
    const url = new URL(String(limit.url).split('{account}').join(encodeURIComponent(accountId)));
    for (const [name, value] of Object.entries(filled(limit.query ?? {}, { plain, standIn, label: place.label }))) url.searchParams.set(name, value);
    return url.toString();
  })() : null;
  return { social: createSocial({ backend: publisher }), account: connectedAccountRef({ backend: 'default', platform: place.platform, accountId }), options: publisherOptions, limitUrl };
}

// The words for a failed or unknown destination.
function wordsFor(place, { code = '', message = '', retry = null }) {
  const detail = String(message || code || 'it gave no reason').slice(0, 300);
  const lower = `${code} ${message}`.toLowerCase();
  const row = settings.outcome_words.find(item => (item.retry && item.retry === retry) || (item.contains_any ?? []).some(word => lower.includes(word)));
  return fillWords(row?.says ?? settings.outcome_fallback, { platform: place.label, detail });
}
// A place that refused a send for its credits: the destination waits with the reason, and the post stays queued for when they return.
function waitingFor(place, error) {
  const lower = `${error?.code ?? ''} ${error?.message ?? ''} ${(error?.issues ?? []).map(issue => issue.message).join(' ')}`.toLowerCase();
  const row = settings.waiting_words.find(item => (item.contains_any ?? []).some(word => lower.includes(word)));
  return row ? fillWords(row.says, { platform: place.label }) : null;
}
function fromOutcome(place, outcome, attempt) {
  const status = settings.outcome_states[outcome?.state] ?? 'not known';
  const detail = outcome?.message ?? outcome?.diagnostic ?? ((outcome?.issues ?? []).map(issue => issue.message).join(' ') || outcome?.reason);
  const waiting = status === 'failed' ? waitingFor(place, { code: outcome?.code ?? outcome?.reason, message: detail }) : null;
  return {
    platform: place.platform, label: place.label, status: waiting ? 'waiting' : status, attempt,
    ...(outcome?.url ? { url: String(outcome.url) } : {}),
    ...(outcome?.post?.postId ? { platform_post_id: String(outcome.post.postId) } : {}),
    ...(outcome?.delivery ? { delivery_ref: outcome.delivery } : outcome?.job ? { delivery_ref: outcome.job } : {}),
    ...(waiting ? { error: waiting } : status === 'failed' ? { error: wordsFor(place, { code: outcome?.code ?? outcome?.reason, message: detail, retry: outcome?.retryDisposition?.kind }) } : {}),
    ...(status === 'not known' ? { error: fillWords(settings.not_known_words, { platform: place.label }) } : {}),
  };
}

// How many posts the place still takes in its window, read where its row's publishing_limit says, or null when the row names
// no limit or the read does not answer a count (the place still enforces its own limit on the send itself).
const at = (value, path) => (path ?? []).reduce((inner, key) => (inner === null || inner === undefined ? undefined : inner[key]), value);
async function postsLeft(place, limitUrl, send) {
  if (!limitUrl) return null;
  try {
    const reply = await send(limitUrl, { method: 'GET' });
    if (!reply.ok) return null;
    const answer = await reply.json();
    const total = at(answer, place.publishing_limit.total_at);
    const used = at(answer, place.publishing_limit.used_at);
    if (!Number.isFinite(total) || !Number.isFinite(used)) return null;
    return { left: total - used, total, hours: Number.isFinite(at(answer, place.publishing_limit.window_seconds_at)) ? at(answer, place.publishing_limit.window_seconds_at) / 3600 : null };
  } catch { return null; }
}

// The overall state of a post from the state of each destination.
function overall(post) {
  const states = post.destinations.map(id => post.deliveries?.[id]?.status ?? 'not sent');
  if (states.every(state => state === 'posted')) return 'posted';
  if (states.every(state => state === 'failed')) return 'failed';
  if (states.some(state => state === 'failed' || state === 'not known')) return 'partial';
  return 'scheduled';
}

// What the place is given of the post's file: the address the caller made of it where the person keeps it (media_url,
// a share such as a signed link, which ranges). A place that fetches from an address is handed that address; a place
// that takes the bytes is streamed them from it as they arrive, so no copy of the file is ever kept here. No address,
// an address that answers that the file is gone, or one that cannot answer, refuses the send before anything leaves.
async function mediaFor(post, place, mediaUrl, fetchMedia) {
  if (!post.media) return null;
  const said = (key, values = {}) => new Refused(fillWords(settings.media.words[key], { platform: place.label, ...values }));
  if (!/^https:\/\//.test(mediaUrl ?? '')) throw said('no_address');
  const mediaType = post.media.media_type ?? 'application/octet-stream';
  const kind = mediaType.startsWith('image/') ? 'image' : mediaType.startsWith('video/') ? 'video' : 'document';
  if (place.media_from === 'stream' || place.media_from === 'whole') {
    let answer;
    try { answer = await fetchMedia(mediaUrl); } catch (error) { throw said('unreachable', { code: error?.code ?? error?.name ?? 'refused' }); }
    if (answer.status === 404 || answer.status === 410) throw said('gone');
    if (!answer.ok || !answer.body) throw said('unreachable', { code: String(answer.status) });
    const size = Number(answer.headers.get('content-length') ?? post.media.byte_length);
    const facts = { kind, mimeType: answer.headers.get('content-type') ?? mediaType, byteSize: size, ...(post.media.name ? { filename: post.media.name.split('/').pop() } : {}) };
    // The first open streams the answer already asked for; a later open (a place's uploader starting over) asks again.
    let fresh = answer.body;
    const again = () => {
      let reader;
      return new ReadableStream({
        async pull(controller) {
          if (!reader) {
            const asked = await fetchMedia(mediaUrl).catch(() => null);
            if (!asked?.ok || !asked.body) return controller.error(said('unreachable', { code: String(asked?.status ?? 'refused') }));
            reader = asked.body.getReader();
          }
          const { done, value } = await reader.read();
          if (done) controller.close(); else controller.enqueue(value);
        },
      });
    };
    const open = () => { const body = fresh ?? again(); fresh = null; return body; };
    if (place.media_from === 'stream') return { ...facts, source: { kind: 'stream', open, fingerprint: post.media.identity } };
    // A place whose uploader takes the file only as one piece is handed it whole, read through the same stream.
    const blob = await answer.blob();
    return { ...facts, source: { kind: 'blob', blob: new Blob([blob], { type: facts.mimeType }), fingerprint: post.media.identity } };
  }
  return { kind, mimeType: mediaType, byteSize: post.media.byte_length, source: { kind: 'https-url', url: mediaUrl } };
}

// A post's own file, read from the person's Files by the name its media lists: spans of at most span_bytes, the whole read capped at
// max_bytes, and the bytes handed to the place as a blob. Nothing is read for a name the post does not list, and nothing is logged.
async function filesMediaFor(post, place, mediaName, files) {
  const words = settings.files_read.words;
  if (!post.media || post.media.name !== mediaName) throw new Refused(fillWords(words.not_a_file, { platform: place.label }));
  if (!['stream', 'whole'].includes(place.media_from)) throw new Refused(fillWords(words.address_only, { platform: place.label }));
  if (typeof files !== 'function') throw new Refused(fillWords(words.no_right, { platform: place.label }));
  const size = Number(post.media.byte_length);
  if (!Number.isInteger(size) || size <= 0 || size > settings.files_read.max_bytes) throw new Refused(fillWords(words.too_large, { platform: place.label }));
  const parts = [];
  for (let offset = 0; offset < size; offset += settings.files_read.span_bytes) {
    const length = Math.min(settings.files_read.span_bytes, size - offset);
    let answer;
    try { answer = await files('read_file_span', { name_or_identity: mediaName, offset, length }); }
    catch (error) { throw new Refused(fillWords(['no_host_actions', 'no_files'].includes(error?.code) ? words.no_right : words.unreadable, { platform: place.label, code: error?.code ?? 'files' })); }
    const bytes = Buffer.from(typeof answer?.content === 'string' ? answer.content : '', 'base64');
    if (answer?.bytes_returned !== length || bytes.length !== length) throw new Refused(fillWords(words.unreadable, { platform: place.label, code: 'short_read' }));
    parts.push(bytes);
  }
  const mediaType = post.media.media_type ?? 'application/octet-stream';
  const kind = mediaType.startsWith('image/') ? 'image' : mediaType.startsWith('video/') ? 'video' : 'document';
  return { kind, mimeType: mediaType, byteSize: size, ...(post.media.name ? { filename: post.media.name.split('/').pop() } : {}), source: { kind: 'blob', blob: new Blob(parts, { type: mediaType }), fingerprint: post.media.identity } };
}

// The files a format is sent with: a carousel's items (media_urls, each { url, kind }), or the post's one file (media_url).
function formatMedia(spec, post, mediaUrl, items) {
  if (!spec.children) {
    if (!/^https:\/\//.test(mediaUrl ?? '')) throw new Refused(`${spec.label} needs its file as media_url, an https address. Nothing was sent.`);
    return [{ url: mediaUrl, kind: String(post.media?.media_type ?? '').startsWith('image/') ? 'image' : 'video' }];
  }
  const valid = Array.isArray(items) && items.length >= spec.items.min && items.length <= spec.items.max && items.every(item => /^https:\/\//.test(item?.url ?? '') && ['image', 'video'].includes(item?.kind));
  if (!valid) throw new Refused(`${spec.label} needs ${spec.items.min} to ${spec.items.max} items in media_urls, each { url: https address, kind: image or video }. Nothing was sent.`);
  return items;
}

// In a relayed send the run cannot reach the file's share (it reaches only the relay), so the publisher is handed a source of the
// file's declared size whose bytes are zeros and are never sent: the relay sends the share in their place (relaySend).
export function standInForTheShare(post) {
  const size = Number(post.media?.byte_length);
  if (!Number.isSafeInteger(size) || size <= 0) throw new Refused('A relayed send needs the post\'s file size (media.byte_length). Nothing was sent.');
  const step = 1024 * 1024;
  return async () => {
    let left = size;
    const stream = new ReadableStream({ pull(controller) { if (left <= 0) return controller.close(); const take = Math.min(step, left); left -= take; controller.enqueue(new Uint8Array(take)); } });
    return new Response(stream, { status: 200, headers: { 'content-length': String(size), 'content-type': post.media.media_type ?? 'application/octet-stream' } });
  };
}

// The relay's own client, made from the relay key the run is handed on descriptor 4. Loaded only by a relayed send, so the other
// tools that read this folder do not carry it (tool:send-a-post's files lay it out).
async function relayProxyFromKey(send) {
  const { makeComposioProxy } = await import('../../composio-connection/read-data/composio-call.mjs');
  return makeComposioProxy({ send });
}

/** tool:send-a-post: sends the post to one destination once its time has come, and answers the outcome as the post to keep.
 *  The post and the destination's connection are handed in as `records`; the run stores nothing and answers the post as it
 *  ends under `keep`. Given armed_at (the timed run of workflow:send-each-post-at-its-time gives it), it sends nothing once the
 *  post no longer carries it. */
export async function sendAPost(input = {}, { now = () => new Date(), send = fetch, fetchMedia = fetch, files = null, held = null, publishers = PUBLISHERS, relayProxy = null } = {}) {
  const { post_id: postId, place: placeSlug, account_id: accountId, resend = false, armed_at: armedAt, media_url: mediaUrl, media_urls: mediaUrls, cover_url: coverUrl, reply_to: replyTo, media_name: mediaName } = input;
  if (typeof postId !== 'string' || !postId.trim() || typeof accountId !== 'string' || !accountId.trim()) throw new Error('Give post_id and account_id (one of the post\'s destinations).');
  if (typeof placeSlug !== 'string' || !placeSlug.trim()) throw new Error('Give place (the slug of the place account_id belongs to).');
  const { records, kept } = recordsIn(input);
  let post = valueAt(records, TYPE, postId.trim());
  if (!post) throw new Error(`There is no post ${postId.trim()} among the records handed in, so nothing was sent.`);
  if (armedAt !== undefined && (post.armed_at !== armedAt || !settings.at_its_time.sends_while.includes(post.status))) {
    return { post_id: post.post_id, status: post.status, said: settings.at_its_time.words.no_longer_set };
  }
  if (!['approved', 'scheduled', 'partial', 'failed', 'posted'].includes(post.status)) throw new Error(`${post.post_id} is ${post.status}. Only an approved post is sent.`);
  if (!post.approved_at) throw new Error(`${post.post_id} was never approved, so nothing was sent.`);
  if (reachesSomeone(post) && post.approved_by_person !== true) throw new Error(`${post.post_id} reaches someone and the person never approved it, so nothing was sent.`);
  if (!(post.destinations ?? []).includes(accountId)) throw new Error(`${accountId} is not one of ${post.post_id}'s destinations.`);
  const deliveries = { ...(post.deliveries ?? {}) };
  const earlier = deliveries[accountId] ?? {};
  const state = earlier.status ?? 'not sent';
  if (!(settings.resend_states.includes(state) || (state === 'not known' && resend === true))) {
    return { post_id: post.post_id, status: post.status, post: shaped(post), said: state === 'posted' ? 'This destination already has the post.' : state === 'not known' ? fillWords(settings.not_known_words, { platform: earlier.label ?? accountId }) : 'This destination is already taking the post.' };
  }
  const connection = valueAt(records, settings.connection_type, `${settings.connection_prefix}${encodeURIComponent(accountId)}`);
  if (!connection) throw new Error(`${accountId} has no connection record among the records handed in, so nothing was sent.`);
  // The destination checker treats an explicit false as a posting hold; enforce it again at the send boundary.
  if (connection.can_send === false) throw new Error(`Posting is disabled for ${accountId}, so nothing was sent.`);
  const place = PLACES.find(item => item.connection_vendor === connection.vendor) ?? null;
  if (!place) throw new Error(`${accountId} is a ${connection.vendor} connection, and no place takes that, so nothing was sent.`);
  // A connection whose sign-in a relay holds is sent with `<place>@<relay name>` (its run is handed only the relay's key); any other with the place's slug.
  const [askedSlug, relayName, extra] = placeSlug.trim().split('@');
  if (extra !== undefined) throw new Error('Give the place and at most one account relay. Nothing was sent.');
  const relay = relayName === undefined ? null : RELAYS.find(item => relayNameOf(item) === relayName && item.reaches.includes(askedSlug)) ?? null;
  if (relayName !== undefined && !relay) throw new Error(`No relay ${relayName} reaches ${askedSlug}. Nothing was sent.`);
  const relayOfConnection = connection.plain?.relay ?? null;
  if ((relay?.id ?? null) !== relayOfConnection) throw new Error(relayOfConnection ? `${accountId}'s sign-in is held by ${relayOfConnection}: send it with place ${slugOf(place)}@${relayOfConnection.replace(/^relay:/, '')}. Nothing was sent.` : `${accountId}'s sign-in is not held by a relay: send it with place ${slugOf(place)}. Nothing was sent.`);
  if (slugOf(place) !== askedSlug) throw new Error(`${accountId} belongs to ${slugOf(place)}, not ${askedSlug}. Nothing was sent.`);
  const { chosen: asked, problems: settingProblems } = settingsForPlace(post, place);
  if (settingProblems.length) throw new Error(`${settingProblems.map(item => item.said).join(' ')} Nothing was sent.`);
  // A time still ahead: a place that takes the time itself gets the post now, with it (its own run publishes it then); any other place waits for its time.
  const ahead = Boolean(post.scheduled_for) && Date.parse(post.scheduled_for) > now().getTime();
  // Some adapters can schedule only particular settings without changing their meaning. Other choices stay in
  // the original local timed queue and are sent immediately when due, with the same approved settings and time.
  const takesTime = place.platform_time && Object.entries(place.platform_time_settings ?? {}).every(([key, values]) => Array.isArray(values) && values.includes(asked[key]));
  if (ahead && !takesTime) return { post_id: post.post_id, status: post.status, post: shaped(post), said: `Its time has not come: it goes out at ${post.scheduled_for}. Nothing was sent.` };
  const schedule = ahead ? { at: post.scheduled_for } : undefined;
  if (replyTo !== undefined && (typeof replyTo !== 'string' || !replyTo.trim())) throw new Error('Give reply_to as the platform post id of the part before, or leave it out.');
  if (replyTo !== undefined && !settings.reply.platforms.includes(place.platform)) return { post_id: post.post_id, status: post.status, post: shaped(post), said: fillWords(settings.reply.words.unsupported, { platform: place.label }) };
  // The post as it ends, written to the rows this run keeps for the caller to store.
  const settle = () => {
    const at = now().toISOString();
    const next = { ...post, sent_at: post.sent_at ?? at, deliveries: { ...deliveries }, updated_at: at };
    post = { ...next, status: overall(next) };
    return [{ id: post.post_id, type: TYPE, value: post }];
  };
  // The attempt moves on after each send, so a later retry is a new request to the place.
  const attempt = (earlier.attempt ?? 0) + (earlier.status && earlier.status !== 'not sent' ? 1 : 0);
  try {
    const disclosure = place.synthetic_disclosure?.sent_in && asked[place.synthetic_disclosure.setting] !== undefined ? place.synthetic_disclosure : null;
    const injection = { count: 0 };
    // Settings the place takes in a request of its own (added_settings): each the post asks for is put in that request as it leaves.
    const added = (place.added_settings ?? []).filter(item => asked[item.setting] !== undefined).map(item => ({ ...item, seen: { count: 0 } }));
    // Through a relay the run holds the relay's key (descriptor 4) and no value of the account's own.
    const relayed = relay ? relaySend({ relay, connection, hosts: place.hosts.filter(item => typeof item === 'string'), upload: relay.upload_sessions?.[askedSlug], proxy: relayProxy ?? await relayProxyFromKey(send), share: mediaUrl ? { url: mediaUrl, media_type: post.media?.media_type } : null }) : send;
    const viaAdded = added.reduce((inner, item) => injectingSend(inner, item.sent_in, asked[item.setting], item.seen), relayed);
    const { social, account, options, limitUrl } = publisherFor(place, connection, { held: relay ? () => RELAYED : held ?? heldFromDescriptors(place), send: disclosure ? injectingSend(viaAdded, disclosure.sent_in, asked[disclosure.setting], injection) : viaAdded, publishers });
    // A place whose posts for its window are used up: the destination waits with the reason before any file is read, and the
    // post stays queued for the next send after the count resets.
    const limit = await postsLeft(place, limitUrl, options.fetch);
    if (limit && limit.left <= 0) {
      deliveries[accountId] = { platform: place.platform, label: place.label, status: 'waiting', attempt, error: fillWords(settings.limit_words.used_up, { platform: place.label, total: String(limit.total), hours: String(limit.hours ?? 24) }) };
      keepRows(kept, settle());
      const shown = shaped(post);
      return withKept({ post_id: post.post_id, status: post.status, post: shown, said: deliveries[accountId].error }, kept);
    }
    const byFormat = formatOf(post.format);
    if (byFormat && byFormat.platform !== place.platform) throw new Refused(`${byFormat.label} posts go to ${byFormat.platform}, not ${place.label}. Nothing was sent.`);
    if (byFormat && replyTo !== undefined) throw new Refused(`${byFormat.label} posts cannot be sent as a reply yet. Nothing was sent.`);
    const media = byFormat ? null : mediaName !== undefined ? await filesMediaFor(post, place, mediaName, files) : await mediaFor(post, place, mediaUrl, relay && place.media_from !== 'address' && post.media ? standInForTheShare(post) : fetchMedia);
    if (coverUrl !== undefined && !/^https:\/\//.test(String(coverUrl))) throw new Refused('cover_url must be an https address of the cover image. Nothing was sent.');
    const chosen = Object.fromEntries(Object.entries(asked).filter(([key]) => key !== disclosure?.setting && !added.some(item => item.setting === key)));
    // Until the place answers, the outcome is not known: a send that is cut off answers nothing, and the caller's post
    // still says what it said.
    deliveries[accountId] = { platform: place.platform, label: place.label, status: 'not known', attempt, error: fillWords(settings.not_known_words, { platform: place.label }) };
    const outcome = byFormat
      ? await publishByFormat({ format: post.format, options, settings: asked, media: formatMedia(byFormat, post, mediaUrl, mediaUrls), cover: coverUrl, caption: wordsOf(post, place, accountId), send: options.fetch })
      : (await social.posts.publish({
        targets: [{ account, ...(Object.keys(chosen).length ? { options: chosen } : {}), ...(replyTo !== undefined ? { replyTo: { version: 1, kind: 'platform-post', platform: account.platform, backend: account.backend, accountId: account.accountId, postId: replyTo.trim() } } : {}) }],
        ...(schedule ? { schedule } : {}),
        content: { text: wordsOf(post, place, accountId), ...(media ? { media: [media] } : {}) },
        idempotencyKey: `${post.post_id}:${accountId}:${attempt}`,
      })).outcomes?.[0];
    deliveries[accountId] = fromOutcome(place, outcome, attempt);
    if (disclosure && injection.count === 0 && deliveries[accountId].status === 'posted') {
      deliveries[accountId] = { ...deliveries[accountId], status: 'not known', error: `${place.label} was posted but ${disclosure.setting} was never sent in its request, so it is not known to be told. Read the post there before anything else.` };
    }
    for (const item of added) if (item.seen.count === 0 && deliveries[accountId].status === 'posted') {
      deliveries[accountId] = { ...deliveries[accountId], status: 'not known', error: `${place.label} was posted but ${item.setting} was never sent in its request. Read the post there before anything else.` };
    }
  } catch (error) {
    // Refused here before anything left: it failed. Anything else after the send began may have reached the place, so
    // it stays not known (invariant 3).
    const refusedHere = ours(error);
    const beforeSending = deliveries[accountId]?.status !== 'not known' || refusedHere || error?.issues?.length || error?.retryDisposition?.kind === 'never';
    const waiting = beforeSending && !refusedHere ? waitingFor(place, error) : null;
    if (waiting) deliveries[accountId] = { platform: place.platform, label: place.label, status: 'waiting', attempt, error: waiting };
    else if (beforeSending) deliveries[accountId] = { platform: place.platform, label: place.label, status: 'failed', attempt, error: refusedHere?.message ?? wordsFor(place, { code: error?.code, message: error?.issues?.map(issue => issue.message).join(' ') || error?.message, retry: error?.retryDisposition?.kind }) };
  }
  keepRows(kept, settle());
  const shown = shaped(post);
  const mine = shown.destinations.find(item => item.account_id === accountId);
  return withKept({ post_id: post.post_id, status: post.status, post: shown, said: mine.status === 'posted' ? `Posted to ${place.label}.` : mine.error ?? `${place.label}: ${mine.status}.` }, kept);
}

