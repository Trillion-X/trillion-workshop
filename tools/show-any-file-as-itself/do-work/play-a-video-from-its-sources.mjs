/**
 * show-any-file-as-itself/do-work/play-a-video-from-its-sources.mjs
 * Purpose
 *   The one answer to "play this video" for every player and card (a cited passage's card, a link preview, a lesson player,
 *   an article). Where a video's bytes are is a fact on its row, never a branch in a caller: the row holds
 *   sources: [{kind, ref}] (kind files, youtube, vimeo, url...; ref the Files identity, the host's id or the address), and the
 *   row's own order says which plays: the first source on the row that answers. This code prefers no kind.
 *   The host's server hands this module, once, what it can do with each kind:
 *     addresses: {kind: async (ref, asked) => {address, headers?, expires_at?, window?} | null}: a range address for the
 *       recording. `asked` is {access, from, seconds}. A source whose bytes are the whole recording answers its address; a
 *       source the host keeps windows for (a video host's video, whose own streams cannot be cut by range) answers the kept
 *       window's address with `window: {start_s}` (the window's first second in the recording), or null when no window for
 *       that start and length is kept. null, or a kind with no function, means this source does not answer: the next one on
 *       the row is asked.
 *     embeds: {kind: (ref, from) => url}: an embed the kind's own host plays, handed only for access 'full'.
 *   A request names the row's sources, the person's access ('full' or 'preview'), the second to start from and the preview's
 *   length (the host's data, never a number here); this module answers what the card plays and the bytes it may read: every
 *   byte for 'full'; for 'preview' only the window: the compact recording of those seconds (compactPreviewOf), or a kept
 *   window whole. So no player, script or download gets a byte past it.
 * Use
 *   const videos = videoSources({ addresses: { files: filesShareAddress, youtube: keptWindowAddress }, embeds: { youtube } });
 *   const play = await videos.playable({ sources, access, from, seconds });   // {media: true, media_start_s} | {embed} | {}
 *   const answer = await videos.answer({ sources, access, from, seconds, method, range }); // {status, headers, body}
 * Rules
 *   1. Callers know nothing of a source's kind: the same site address plays every video, and a source's ref and range
 *      address never leave the server. An embed is handed only for access 'full'.
 *   2. A row with no source that answers is refused by name (NoPlayableSource) for bytes, and `playable` answers {} (the
 *      card draws its still, then what comes next).
 *   3. An address that names when it expires (expires_at, ms since 1970) is asked for again `margin_ms` before then; a
 *      recording's index is kept per source and window, since its bytes never change.
 *
 * AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
 */
import { compactPreviewOf, recordingIndexOf, wholeFile } from '../read-data/preview-window.mjs';
import { compactPreviewRangeAnswer, rangeReads, recordingRangeAnswer } from './serve-a-preview-window.mjs';

/** The row holds no source this host can play: the reason is in the message. */
export class NoPlayableSource extends Error {}

/** A row's sources as the list it holds, in its order: each {kind, ref} with both as text; anything else is left out. */
export function sourcesOf(held) {
  return (Array.isArray(held) ? held : []).filter(source => source && typeof source.kind === 'string' && source.kind
    && typeof source.ref === 'string' && source.ref).map(({ kind, ref }) => ({ kind, ref }));
}

/** The host's player of videos by their sources. Answers {playable, answer}. */
export function videoSources({ addresses = {}, embeds = {}, send = fetch, now = Date.now, margin_ms = 300_000 }) {
  const kept = new Map();

  // The first source on the row that answers for this request, opened: {source, reads, index, window} or null.
  async function first(sources, asked) {
    for (const source of sourcesOf(sources)) {
      const find = addresses[source.kind];
      if (typeof find !== 'function') continue;
      const found = await find(source.ref, asked);
      if (!found?.address) continue;
      const window = found.window && Number.isFinite(Number(found.window.start_s)) ? { start_s: Number(found.window.start_s) } : null;
      const key = `${source.kind}\u0000${source.ref}\u0000${window ? `${window.start_s}/${asked.seconds}` : ''}`;
      let held = kept.get(key);
      const stale = held && held.expires_at !== null && held.expires_at - margin_ms <= now();
      if (!held || stale || held.address !== found.address) {
        held = { address: found.address, index: held?.index ?? null, reads: rangeReads({ address: found.address, headers: found.headers ?? {}, send }),
          expires_at: Number.isFinite(found.expires_at) ? found.expires_at : null };
        kept.set(key, held);
      }
      held.index ??= await recordingIndexOf(held.reads.readAt, await held.reads.total());
      return { source, window, ...held };
    }
    return null;
  }

  // The embed of the row's first source that has one, for access 'full' only.
  const embedOf = (sources, from) => {
    for (const source of sourcesOf(sources)) if (typeof embeds[source.kind] === 'function') return embeds[source.kind](source.ref, from);
    return null;
  };

  return {
    /** What a card plays: {media: true, media_start_s} when this site serves bytes, {embed} for access 'full' when only an
     *  embed answers, {} when nothing does. media_start_s is where the player starts in what the site's address serves. */
    async playable({ sources, access, from, seconds }) {
      const opened = await first(sources, { access, from, seconds });
      if (opened) {
        if (opened.window) return { media: true, media_start_s: Math.max(0, from - opened.window.start_s) };
        if (access === 'full') return { media: true, media_start_s: from };
        return { media: true, media_start_s: compactPreviewOf(opened.index, from, seconds).mediaStart_s };
      }
      const embed = access === 'full' ? embedOf(sources, from) : null;
      return embed ? { embed } : {};
    },

    /** The answer to one GET or HEAD of the site's address for this video: {status, headers, body}. */
    async answer({ sources, access, from, seconds, method = 'GET', range = null }) {
      const opened = await first(sources, { access, from, seconds });
      if (!opened) throw new NoPlayableSource('no source of the video answers here');
      const { index, reads } = opened;
      if (access === 'full' || opened.window) {
        return recordingRangeAnswer({ method, range, total: index.total, window: wholeFile(index.total), reads });
      }
      return compactPreviewRangeAnswer({ method, range, preview: compactPreviewOf(index, from, seconds), reads });
    },
  };
}
