/**
 * show-any-file-as-itself/do-work/play-a-video-from-its-sources.mjs
 * Purpose
 *   The one answer to "play this video" for every player and card (a cited passage's card, a link preview, a lesson player,
 *   an article). Where a video's bytes are is a fact on its row, never a branch in a caller: the row holds
 *   sources: [{kind, ref}] (kind files, youtube, vimeo, url...; ref the Files identity, the host's id or the address). The
 *   host's server hands this module, once, how to find a range address for each kind it can read (`addresses`) and the kinds in
 *   the order it prefers them (`order`, the host's data: Files first). A request names the row's sources, whether the person
 *   may watch it all (`access` 'full' or 'preview'), the second to start from and the preview's length; this module picks the
 *   first readable source, reads the recording's own index once, and answers the request's Range with the bytes the person may
 *   have: every byte for 'full', and for 'preview' only the cited window as a compact recording (compactPreviewOf), so no
 *   player, script or download can get a byte past it.
 * Use
 *   const videos = videoSources({ addresses: { files: filesShareAddress, url: plainAddress }, order: ['files', 'url'] });
 *   const { media_start_s } = await videos.start({ sources, access, from, seconds });      // where the player starts
 *   const answer = await videos.answer({ sources, access, from, seconds, method, range }); // {status, headers, body}
 * Rules
 *   1. Callers know nothing of a source's kind: the same site address plays every video, whatever holds its bytes, and the
 *      source's ref and range address never leave the server.
 *   2. A source whose kind has no address function is skipped; a row with no readable source is refused by name
 *      (NoPlayableSource) and the caller shows no player. A video host's page (youtube, vimeo) is a source but not a
 *      recording that answers ranges: the keep workflow fetches it once into Files and adds the files source, after which it
 *      plays like every other video. No host's embed or id is ever handed to a page.
 *   3. An address that names when it expires (expires_at, ms since 1970) is asked for again `margin_ms` before then; the
 *      recording's index is kept per source, since a source's bytes never change.
 *
 * AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
 */
import { compactPreviewOf, recordingIndexOf, wholeFile } from '../read-data/preview-window.mjs';
import { compactPreviewRangeAnswer, rangeReads, recordingRangeAnswer } from './serve-a-preview-window.mjs';

/** The row holds no source this host can read: the reason is in the message. */
export class NoPlayableSource extends Error {}

/** A row's sources as the list it holds: each {kind, ref} with both as text; anything else is left out. */
export function sourcesOf(held) {
  return (Array.isArray(held) ? held : []).filter(source => source && typeof source.kind === 'string' && source.kind
    && typeof source.ref === 'string' && source.ref).map(({ kind, ref }) => ({ kind, ref }));
}

/** The first of `sources` whose kind comes earliest in `order` and has an address function, or null. */
export function chosenSource(sources, addresses, order) {
  const held = sourcesOf(sources);
  for (const kind of order) {
    if (typeof addresses[kind] !== 'function') continue;
    const found = held.find(source => source.kind === kind);
    if (found) return found;
  }
  return null;
}

/** The address function of a source whose ref is itself an address that answers ranges. */
export const plainAddress = async ref => {
  if (!/^https:\/\//.test(ref)) throw new NoPlayableSource('a url source must be an https address');
  return { address: ref, expires_at: null };
};

/**
 * The host's player of videos by their sources. `addresses`: {kind: async ref => {address, headers?, expires_at?}}; `order`:
 * the kinds, most preferred first; `send`: fetch. Answers {choose, start, answer}.
 */
export function videoSources({ addresses, order, send = fetch, now = Date.now, margin_ms = 300_000 }) {
  if (!addresses || typeof addresses !== 'object') throw new TypeError('videoSources needs the host\'s address function for each kind');
  if (!Array.isArray(order) || !order.length) throw new TypeError('videoSources needs the order the host prefers kinds in');
  const kept = new Map();

  async function opened(source) {
    const key = `${source.kind}\u0000${source.ref}`;
    let held = kept.get(key);
    if (held && held.expires_at !== null && held.expires_at - margin_ms <= now()) held = { index: held.index, expires_at: null, reads: null };
    if (!held?.reads) {
      const found = await addresses[source.kind](source.ref);
      if (!found?.address) throw new NoPlayableSource(`the ${source.kind} source gave no address`);
      const reads = rangeReads({ address: found.address, headers: found.headers ?? {}, send });
      held = { reads, index: held?.index ?? null, expires_at: Number.isFinite(found.expires_at) ? found.expires_at : null };
      kept.set(key, held);
    }
    held.index ??= await recordingIndexOf(held.reads.readAt, await held.reads.total());
    return held;
  }

  async function chosen(sources) {
    const source = chosenSource(sources, addresses, order);
    if (!source) throw new NoPlayableSource('the video has no source this site can read');
    return { source, ...(await opened(source)) };
  }

  return {
    /** The source the host would play for `sources`, or null. */
    choose: sources => chosenSource(sources, addresses, order),

    /** Where the player starts in what it is given: the cited second for 'full', the compact recording's own start for 'preview'. */
    async start({ sources, access, from, seconds }) {
      if (access === 'full') return { media_start_s: from };
      const { index } = await chosen(sources);
      return { media_start_s: compactPreviewOf(index, from, seconds).mediaStart_s };
    },

    /** The answer to one GET or HEAD of the site's address for this video: {status, headers, body}. */
    async answer({ sources, access, from, seconds, method = 'GET', range = null }) {
      const { index, reads } = await chosen(sources);
      if (access === 'full') {
        return recordingRangeAnswer({ method, range, total: index.total, window: wholeFile(index.total), reads });
      }
      return compactPreviewRangeAnswer({ method, range, preview: compactPreviewOf(index, from, seconds), reads });
    },
  };
}
