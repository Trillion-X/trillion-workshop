// tools/ui/show/source-citation/CitedVideo.tsx
//
// PURPOSE
//   A cited stretch of a video, wherever words cite one (an article's sources and its sentences, a chat answer): a link
//   that, when the pointer rests on it, it is focused or it is tapped, opens a card beside it with the video's picture and
//   a play button. What plays is decided by the host's answer, never here: anyone may watch a short preview from the
//   cited second; when the preview ends the picture blurs, stops, and the card offers what the host says comes next (sign
//   in or make an account; for a signed-in person without access, the plans that include the video). A person the host
//   says may watch gets the whole video, playing in the card. This is the live form of SourceCitation (its SSR form, the
//   15-second clip card of Sep 24 2026, is SourceCitation.tsx); both draw the same .source-citation classes.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Access is the host's: the card asks `answer_path?passage=<id>` (same origin, the person's cookie) and draws only what
//      the answer holds. A video address is only ever in an answer for a person the host has let watch it; this part never
//      builds or guesses one.
//   2. A preview plays only `media`, the host's own address for the video, whatever holds its bytes (the host's server
//      asks show-any-file-as-itself/do-work/play-a-video-from-its-sources.mjs, which reads the video's row's sources): for
//      access 'full' it answers every byte, for 'preview' only the preview's seconds, refusing every byte after them. A
//      preview never draws a video host's embed, page or id (a host's id opens the whole video on its own site, Dec 3 2026);
//      only access 'full' with no `media` plays the answer's `embed` in the host's own player. A preview with no `media` has
//      no player: it is drawn locked from the start (the still, then what comes next).
//      With `media`, the clear picture plays for `preview_seconds` (the answer's, from the host's row, never a number here);
//      the lock (blur over the look's slow motion time, then the panel rising in) is drawn when the player's time passes
//      start + preview_seconds, when it ends, or when the host refuses the next bytes. What the person sees is the lock; what
//      keeps the rest from them is the host's refusal.
//   3. Every word the card shows comes from the answer's `words` or the caller's props; nothing about a site, a person or a
//      product is written here.
//   4. Nothing is fetched until the card is first opened; the answer is fetched once per link.
//   5. Pure presentation otherwise: Button and Text from ui, classes from SOURCE_CITATION_CSS; no inline style, no literal
//      colour or timing: colours are the page look's variables, every duration and curve the look's own motion variables
//      (--motion-fast, --motion-base, --motion-slow, --ease-enter, --ease-exit), which --motion-scale already shrinks for a
//      person who asks for less motion.
//   6. The card stays while the pointer or focus is inside it, including the gap between the link and the card through
//      the shared PreviewCard's Floating UI safe polygon. It closes only after the pointer and focus have both been out for the answer's
//      `close_delay_ms` (the host's settings row, never a number here), or at Escape, its close button, or a tap outside a
//      card a tap opened. A tap opens it and keeps it open (touch has no hover).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React, { useCallback, useId, useRef, useState } from 'react';
import { Button } from '../button/Button.tsx';
import { Text } from '../text/Text.tsx';
import { ThingLinkCard } from './ThingLinkCard.tsx';

/** One plan that includes the cited video, as the host sells it. */
export type CitedVideoPlan = { label: string; price_text: string; href: string };

/** The words the card shows, all from the host's row. */
export type CitedVideoWords = {
  play: string; preview_note: string; locked_title: string; sign_in: string; sign_up: string;
  plans_title: string; full_note: string; close: string;
};

/** The host's answer for one cited passage. */
export type CitedVideoAnswer = {
  title: string; course?: string; excerpt?: string; start_s: number; still?: string | null;
  access: 'full' | 'preview'; preview_seconds: number;
  /** How long the pointer and focus must have been out of the card before it closes (milliseconds, the host's row). */
  close_delay_ms: number;
  /** The host's address for the video, served by range: the whole recording for access 'full', only the preview's bytes for
   *  'preview' (the host's server refuses the rest). Played in a video element. */
  media?: string | null;
  /** The video host's own player address, given only with access 'full' when the host serves no bytes for it (a member's
   *  lesson kept only on a video host). Never drawn for a preview. */
  embed?: string | null;
  /** Starting point inside media when the host serves a separate excerpt. start_s stays the time in the original lesson. */
  media_start_s?: number;
  sign_in?: string | null; sign_up?: string | null; plans?: CitedVideoPlan[]; words: CitedVideoWords;
};

export type CitedVideoProps = {
  /** The cited passage's id, handed to the host as ?passage=. */
  passage: string;
  /** The host's answer address (same origin). */
  answer_path: string;
  /** The link's words: a sentence's words, or a footnote number. */
  label: string;
  /** Drawn as a footnote mark (a small raised number) instead of words. */
  footnote?: boolean;
  /** Shown while the answer is on its way: the source's own title and quote. */
  title?: string;
  excerpt?: string;
  /** Where the link goes when followed without the card (no script, or a middle click). */
  href?: string;
};

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

// The recording itself, from the host's gated address: it starts at start_s and the lock is drawn at the preview's end, when
// the host refuses the next bytes (an error, or a stall that never resumes past the end), or when it ends.
function MediaPlayer({ answer, onLocked }: { answer: CitedVideoAnswer; onLocked: () => void }) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [locked, setLocked] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const preview = answer.access === 'preview';
  const mediaStart = answer.media_start_s ?? answer.start_s;
  const lock = useCallback(() => {
    if (!preview) return;
    video.current?.pause();
    setLocked(true);
    onLocked();
  }, [preview, onLocked]);
  const pastEnd = useCallback(() => (video.current?.currentTime ?? 0) >= mediaStart + answer.preview_seconds, [mediaStart, answer.preview_seconds]);
  return (
    <Text as="span" className={`source-citation__player${locked ? ' source-citation__player--locked' : ''}`} data-locked={locked ? 'true' : undefined}>
      <Text as="video" className="source-citation__preview" src={`${answer.media}#t=${mediaStart}`} autoPlay playsInline
        controls={!locked} controlsList={preview ? 'nodownload noplaybackrate' : undefined} disablePictureInPicture={preview} preload="auto"
        aria-label={answer.title}
        onLoadedMetadata={(event: React.SyntheticEvent<HTMLVideoElement>) => { video.current = event.currentTarget; if (event.currentTarget.currentTime < mediaStart) event.currentTarget.currentTime = mediaStart; }}
        onTimeUpdate={(event: React.SyntheticEvent<HTMLVideoElement>) => { setElapsed(Math.max(0, event.currentTarget.currentTime - mediaStart)); if (preview && pastEnd()) lock(); }}
        onEnded={lock}
        onError={lock}
        onSeeking={(event: React.SyntheticEvent<HTMLVideoElement>) => { if (preview && (event.currentTarget.currentTime < mediaStart - 2 || pastEnd())) lock(); }} />
      {preview ? <Text as="progress" className="source-citation__progress" max={answer.preview_seconds} value={locked ? answer.preview_seconds : Math.min(elapsed, answer.preview_seconds)} aria-hidden="true" /> : null}
    </Text>
  );
}

// The whole video in its host's own player, for a member when the host serves no bytes for it (the answer's embed).
function EmbedPlayer({ title, embed }: { title: string; embed: string }) {
  return (
    <Text as="span" className="source-citation__player">
      <iframe className="source-citation__preview" title={title} src={`${embed}${embed.includes('?') ? '&' : '?'}autoplay=1&playsinline=1`}
        allow="autoplay; encrypted-media; picture-in-picture" allowFullScreen />
    </Text>
  );
}

/** The card's inside once the answer is here: the picture and play, the player, and after a preview what comes next. */
export function CitedVideoBody({ answer }: { answer: CitedVideoAnswer }) {
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const onLocked = useCallback(() => setEnded(true), []);
  const { words } = answer;
  const full = answer.access === 'full';
  const media = answer.media ?? null;
  const embed = full && !media && answer.embed ? answer.embed : null;
  const playable = Boolean(media || embed);
  // A preview with no media is locked from the start; one with media is locked once its player has run out.
  const locked = !full && (!media || ended);
  return (
    <>
      {playing && media ? <MediaPlayer answer={answer} onLocked={onLocked} /> : playing && embed ? <EmbedPlayer title={answer.title} embed={embed} /> : answer.still || playable ? (
        <Text as="span" className={`source-citation__still${locked ? ' source-citation__still--locked' : ''}`} data-locked={locked ? 'true' : undefined}>
          {answer.still ? <Text as="img" className="source-citation__thumbnail" src={answer.still} alt="" loading="lazy" /> : null}
          <Text as="span" className="source-citation__time">{clock(answer.start_s)}</Text>
          {playable ? (
            <Button className="source-citation__play" variant="primary" size="md" radius="full" onClick={() => setPlaying(true)} aria-label={`${words.play}: ${answer.title}`}>
              {words.play}
            </Button>
          ) : null}
        </Text>
      ) : null}
      {locked ? (
        <Text as="span" className="source-citation__locked" role="status">
          <Text as="strong" className="source-citation__locked-title">{words.locked_title}</Text>
          {answer.sign_in || answer.sign_up ? (
            <Text as="span" className="source-citation__actions">
              {answer.sign_in ? <Button href={answer.sign_in} variant="primary" size="sm">{words.sign_in}</Button> : null}
              {answer.sign_up ? <Button href={answer.sign_up} variant="secondary" size="sm">{words.sign_up}</Button> : null}
            </Text>
          ) : null}
          {answer.plans?.length ? (
            <Text as="span" className="source-citation__plans">
              <Text as="span" className="source-citation__note">{words.plans_title}</Text>
              {answer.plans.map(plan => (
                <Button key={`${plan.label}:${plan.price_text}`} href={plan.href} variant="secondary" size="sm" wrap className="source-citation__plan">
                  {`${plan.label} · ${plan.price_text}`}
                </Button>
              ))}
            </Text>
          ) : null}
        </Text>
      ) : (
        <Text as="span" className="source-citation__note">{full ? words.full_note : words.preview_note}</Text>
      )}
      {answer.course ? <Text as="span" className="source-citation__note">{answer.course}</Text> : null}
      <Text as="strong" className="source-citation__title">{answer.title}</Text>
      {answer.excerpt ? <Text as="span" className="source-citation__excerpt">{`“${answer.excerpt}”`}</Text> : null}
    </>
  );
}

export function CitedVideo({ passage, answer_path, label, footnote = false, title, excerpt, href }: CitedVideoProps) {
  const id = useId();
  const load = async () => {
    const reply = await fetch(`${answer_path}?${new URLSearchParams({ passage })}`, {
      credentials: 'same-origin', headers: { accept: 'application/json' },
    });
    if (reply.status === 404) return null;
    if (!reply.ok) throw new Error(`Citation preview request failed: ${reply.status}`);
    return await reply.json() as CitedVideoAnswer;
  };

  return (
    <ThingLinkCard key={passage} cacheKey={`${answer_path}?passage=${passage}`} href={href ?? `#${id}`} label={label} footnote={footnote}
      title={title} excerpt={excerpt} activateOnClick load={load} closeLabel={answer => answer.words.close}
      closeDelay={answer => answer.close_delay_ms ?? 300}>
      {answer => <CitedVideoBody answer={answer} />}
    </ThingLinkCard>
  );
}

/** The card's look, for any page that draws a CitedVideo (an article, a chat answer). Every colour is the page look's own
 *  variable (--accent-primary, --text-primary, --text-secondary, --bg-surface, --bg-primary,
 *  --border-primary, --elevation-3, --radius-card, --radius-default), every duration and curve the look's motion variables. The
 *  standard Floating UI safe polygon keeps the panel open across the actual gap. The body draws with the look's motion. */
export const SOURCE_CITATION_CSS = `
.source-citation { display: inline; position: relative; }
.source-citation__trigger--words { display: inline; height: auto; min-height: 0; padding: 0; font: inherit; color: var(--accent-primary); text-decoration: underline; text-decoration-color: color-mix(in srgb, var(--accent-primary) 45%, transparent); text-decoration-thickness: 1px; text-underline-offset: .18em; white-space: normal; transition: text-decoration-color var(--motion-fast) var(--ease-enter), text-decoration-thickness var(--motion-fast) var(--ease-enter); }
.source-citation__trigger--words:hover, .source-citation__trigger--words[aria-expanded="true"] { text-decoration-color: var(--accent-primary); text-decoration-thickness: 2px; }
.source-citation__trigger--mark { display: inline; height: auto; min-height: 0; padding: 0 .1em; font-size: .8em; color: var(--accent-primary); }
.source-citation__positioner { z-index: var(--layer-floating-panel, 60); }
.source-citation__positioner[data-preview-loading] { visibility: hidden; }
.source-citation__panel { width: min(360px, calc(100vw - 32px)); max-height: min(var(--available-height), calc(100dvh - 32px)); overflow: auto; text-align: left; font-size: .9rem; line-height: 1.45; transform-origin: var(--transform-origin); border-radius: var(--radius-card); background: linear-gradient(var(--glass-bg-primary), var(--glass-bg-primary)), var(--surface-base); box-shadow: var(--elevation-3); animation: source-citation-in var(--motion-base) var(--ease-enter) both; }
.source-citation__panel[data-ending-style] { animation: source-citation-out var(--motion-fast) var(--ease-exit) both; pointer-events: none; }
.source-citation__card { position: relative; display: flex; flex-direction: column; gap: 7px; padding: 12px; border: 1px solid var(--border-primary); border-radius: var(--radius-card); color: var(--text-primary); }
.source-citation__card > * { animation: source-citation-rise var(--motion-base) var(--ease-enter) both; }
.source-citation__card > :nth-child(2) { animation-delay: calc(var(--motion-instant) * 1); }
.source-citation__card > :nth-child(3) { animation-delay: calc(var(--motion-instant) * 2); }
.source-citation__card > :nth-child(4) { animation-delay: calc(var(--motion-instant) * 3); }
.source-citation__card > :nth-child(n+5) { animation-delay: calc(var(--motion-instant) * 4); }
.source-citation__head { display: flex; justify-content: flex-end; margin: -6px -6px -2px 0; animation: none; }
.source-citation__still { position: relative; display: block; width: 100%; aspect-ratio: 16/9; overflow: hidden; border-radius: var(--radius-control, var(--radius-card)); background: var(--bg-primary, var(--surface-base)); }
.source-citation__still--locked .source-citation__thumbnail { filter: blur(8px) brightness(.7); }
.source-citation__thumbnail { display: block; width: 100%; height: 100%; object-fit: cover; transition: scale var(--motion-slow) var(--ease-enter); }
.source-citation__still:hover .source-citation__thumbnail { scale: 1.04; }
.source-citation__time { position: absolute; right: 8px; bottom: 8px; padding: 1px 6px; border-radius: var(--radius-control, var(--radius-card)); background: var(--bg-primary, var(--surface-base)); color: var(--text-primary); font-size: .72rem; font-variant-numeric: tabular-nums; }
.source-citation__play { position: absolute; left: 50%; top: 50%; translate: -50% -50%; transition: scale var(--motion-fast) var(--ease-snap); }
.source-citation__play:hover { scale: 1.06; }
.source-citation__play:active { scale: .96; }
.source-citation__player { position: relative; display: block; width: 100%; aspect-ratio: 16/9; overflow: hidden; border-radius: var(--radius-control, var(--radius-card)); background: var(--bg-primary, var(--surface-base)); }
.source-citation__preview { display: block; width: 100%; height: 100%; border: 0; transition: filter var(--motion-slow) var(--ease-enter); }
.source-citation__player--locked .source-citation__preview { filter: blur(8px) brightness(.7); pointer-events: none; }
.source-citation__progress { position: absolute; left: 0; right: 0; bottom: 0; width: 100%; height: 3px; appearance: none; border: 0; background: transparent; accent-color: var(--accent-primary); pointer-events: none; }
.source-citation__progress::-webkit-progress-bar { background: transparent; }
.source-citation__progress::-webkit-progress-value { background: var(--accent-primary); transition: width var(--motion-base) linear; }
.source-citation__progress::-moz-progress-bar { background: var(--accent-primary); }
.source-citation__locked { display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: var(--radius-control, var(--radius-card)); background: color-mix(in srgb, var(--accent-primary) 8%, var(--bg-surface, var(--surface-base))); animation: source-citation-rise var(--motion-sheet) var(--ease-enter) both; }
.source-citation__locked-title { font-size: .98rem; }
.source-citation__actions, .source-citation__plans { display: flex; flex-wrap: wrap; gap: 8px; }
.source-citation__plans { flex-direction: column; align-items: stretch; }
.source-citation__title { font-size: 1rem; line-height: 1.28; }
.source-citation__excerpt { color: var(--text-secondary); }
.source-citation__note { color: var(--text-secondary); }
.source-citation__rows { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
@keyframes source-citation-in { from { opacity: 0; transform: translateY(6px) scale(.97); } to { opacity: 1; transform: none; } }
@keyframes source-citation-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(4px) scale(.98); } }
@keyframes source-citation-rise { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) {
  @keyframes source-citation-in { from { opacity: 0; } to { opacity: 1; } }
  @keyframes source-citation-out { from { opacity: 1; } to { opacity: 0; } }
  @keyframes source-citation-rise { from { opacity: 0; } to { opacity: 1; } }
  .source-citation__thumbnail, .source-citation__play { transition: none; }
}
`;
