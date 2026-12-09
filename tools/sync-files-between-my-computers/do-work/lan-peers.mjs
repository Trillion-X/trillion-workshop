// tools/sync-files-between-my-computers/do-work/lan-peers.mjs (moved from old trillion computer/lan-peers.mjs)
//
// PURPOSE
//   Other computers of the same account on the same network as a source of file bytes, before Trillion's servers: one
//   computer that already holds a whole file on disk serves it to another that asks for it by content identity. This module
//   is the files' composition of the generic sync parts (tools/keep-named-things-in-step-between-places: signed-asks for
//   request and announcement signing, reachable-sources for the table of known peers, take-by-identity for the verified
//   fetch); here are only what is the files' own: the UDP announcements, the HTTP route a peer asks and the file a fetch is
//   written to. Whoever keeps the files on a computer mounts it beside its other byte sources.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Off unless `peers.enabled` (sync-files.json). Nothing listens and nothing is announced otherwise.
//   2. A peer proves it belongs to this account without sending the key: every request carries the sender's computer
//      identity, the time and a BLAKE3 keyed MAC over method, target, identity and time, made with a key derived from the
//      account's agent key (signed-asks `sharedKey` under `peers.words.key_domain`). A request outside `window_seconds`, with a bad MAC or from this computer itself is
//      refused. The account key itself never leaves the computer.
//   3. A Drive serves only a file the requester already names by BLAKE3 identity and length, and only when every block of
//      it is whole on disk. It decides nothing about who may read what; the other Drive reads it as the same account.
//   4. A fetched file is accepted only when the BLAKE3 of all its bytes equals the identity the requester named. A peer
//      that sends anything else is put on a cooldown (`bad_peer_seconds`) and the next source is tried.
//   5. Every size, time, port, list, route and signed word here is DATA (`peers` in sync-files.json).
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createSocket } from 'node:dgram';
import { createSignedAsks } from '../../keep-named-things-in-step-between-places/do-work/signed-asks.mjs';
import { createReachableSources } from '../../keep-named-things-in-step-between-places/do-work/reachable-sources.mjs';
import { takeByIdentity } from '../../keep-named-things-in-step-between-places/do-work/take-by-identity.mjs';

/** A file at `dest` as the place fetched bytes go: written with backpressure, removed whenever the bytes are refused. */
const fileAt = dest => ({
  open() {
    const out = createWriteStream(dest);
    return {
      write: piece => (out.write(piece) ? undefined : new Promise(resolve => out.once('drain', resolve))),
      finish: () => new Promise(resolve => out.end(resolve)),
    };
  },
  discard: () => fs.rm(dest, { force: true }),
});

export function createPeers({ config, secret, selfId, now = Date.now, fetchImpl = fetch, log = () => {} }) {
  const asks = createSignedAsks({ secret, selfId, words: config.words, window_ms: config.window_seconds * 1000, schemes: config.schemes, now });
  const sources = createReachableSources({ known: config.known, now });

  // ---- announcements (UDP) -------------------------------------------------------------------------------------------
  const announcement = url => asks.statement(url);
  function heard(message) {
    const seen = asks.heard(message);
    if (!seen) return false;
    sources.hear(seen.address, seen.id, config.announce.ttl_seconds * 1000);
    return true;
  }

  /** Starts listening for and sending announcements; the returned function stops both. */
  function announce(advertiseUrl) {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('message', message => { heard(message); });
    socket.on('error', error => log({ peer_announce_failed: String(error.message ?? error) }));
    let timer = null;
    const ready = new Promise(resolve => socket.bind(config.announce.port, () => {
      try { socket.setBroadcast(true); } catch { /* a loopback target needs no broadcast */ }
      const send = () => { if (advertiseUrl) for (const to of config.announce.to) socket.send(announcement(advertiseUrl), config.announce.port_to ?? config.announce.port, to, () => {}); };
      send();
      timer = setInterval(send, config.announce.every_seconds * 1000);
      timer.unref?.();
      resolve();
    }));
    return { ready, port: () => socket.address().port, stop: () => { clearInterval(timer); try { socket.close(); } catch { /* already closed */ } } };
  }

  // ---- fetching a whole file from a peer -----------------------------------------------------------------------------
  /** Writes the file to `dest` from the first peer that sends bytes whose BLAKE3 is `identity`; the peer's url, or null. */
  async function fetchWhole({ identity, length, dest, signal }) {
    const target = `${config.ask.path}${identity}?${config.ask.length_param}=${length}`;
    return takeByIdentity({
      identity, length, signal, sources: sources.live(), into: fileAt(dest),
      most_bytes: config.max_file_bytes, timeout_ms: config.timeout_ms,
      ask: (url, { signal: stop }) => fetchImpl(`${url}${target}`, { headers: asks.signed('GET', target), signal: stop, redirect: 'error' }),
      refuse: url => sources.refuse(url, config.bad_peer_seconds * 1000),
      log: row => log({ peer_fetch_failed: row.take_failed, error: row.error }),
    });
  }

  return { signed: asks.signed, verify: asks.verify, announce, heard, announcement, fetchWhole, live: sources.live, forget: sources.forget };
}
