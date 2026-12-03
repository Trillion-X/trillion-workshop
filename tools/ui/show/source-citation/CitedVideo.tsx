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
//   2. An embed plays only for access 'full'. A 'preview' answer never puts an embed in a frame (a video host's id opens the
//      whole video on its own site, whatever the embed's end says, Dec 3 2026): it plays only `media`, an address the host's
//      server gates by byte range (show-any-file-as-itself/do-work/serve-a-preview-window.mjs), which answers the bytes of
//      the preview's seconds and refuses every byte after them. A preview with no `media` is drawn locked from the start.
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
//   6. The card stays while the pointer or focus is inside it, including the gap between the link and the card (the card's
//      outer box covers that gap). It closes only after the pointer and focus have both been out for the answer's
//      `close_delay_ms` (the host's settings row, never a number here), or at Escape, its close button, or a tap outside a
//      card a tap opened. A tap opens it and keeps it open (touch has no hover).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button } from '../button/Button.tsx';
import { Text } from '../text/Text.tsx';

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
  /** A player address (an embed) that plays from start_s; given only with access 'full'. */
  embed?: string | null;
  /** The recording's own address, served by range from start_s: the whole file for access 'full', only the preview's bytes
   *  for 'preview' (the host's server refuses the rest). Played in a video element; preferred to `embed` when both are given. */
  media?: string | null;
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
  const lock = useCallback(() => {
    if (!preview) return;
    video.current?.pause();
    setLocked(true);
    onLocked();
  }, [preview, onLocked]);
  const pastEnd = useCallback(() => (video.current?.currentTime ?? 0) >= answer.start_s + answer.preview_seconds - 0.25, [answer.start_s, answer.preview_seconds]);
  return (
    <Text as="span" className={`source-citation__player${locked ? ' source-citation__player--locked' : ''}`} data-locked={locked ? 'true' : undefined}>
      <Text as="video" className="source-citation__preview" src={`${answer.media}#t=${answer.start_s}`} autoPlay playsInline
        controls={!locked} controlsList={preview ? 'nodownload noplaybackrate' : undefined} disablePictureInPicture={preview} preload="auto"
        aria-label={answer.title}
        onLoadedMetadata={(event: React.SyntheticEvent<HTMLVideoElement>) => { video.current = event.currentTarget; if (event.currentTarget.currentTime < answer.start_s) event.currentTarget.currentTime = answer.start_s; }}
        onTimeUpdate={(event: React.SyntheticEvent<HTMLVideoElement>) => { setElapsed(Math.max(0, event.currentTarget.currentTime - answer.start_s)); if (preview && pastEnd()) lock(); }}
        onEnded={lock}
        onError={lock}
        onSeeking={(event: React.SyntheticEvent<HTMLVideoElement>) => { if (preview && (event.currentTarget.currentTime < answer.start_s - 2 || pastEnd())) lock(); }} />
      {preview ? <Text as="progress" className="source-citation__progress" max={answer.preview_seconds} value={locked ? answer.preview_seconds : Math.min(elapsed, answer.preview_seconds)} aria-hidden="true" /> : null}
    </Text>
  );
}

// The whole video, for a person the host lets watch it: the answer's embed, playing in the card from start_s.
function Player({ answer }: { answer: CitedVideoAnswer & { embed: string } }) {
  return (
    <Text as="span" className="source-citation__player">
      <iframe className="source-citation__frame" title={answer.title}
        src={`${answer.embed}${answer.embed.includes('?') ? '&' : '?'}autoplay=1&playsinline=1`}
        allow="autoplay; encrypted-media; picture-in-picture" allowFullScreen />
    </Text>
  );
}

/** The card's inside once the answer is here: the picture and play, the player, and after a preview what comes next. */
function Panel({ answer }: { answer: CitedVideoAnswer }) {
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const onLocked = useCallback(() => setEnded(true), []);
  const { words } = answer;
  const full = answer.access === 'full';
  const embed = full && answer.embed ? answer.embed : null;
  const media = answer.media ?? null;
  const playable = Boolean(media || embed);
  // A preview with no media is locked from the start; one with media is locked once its player has run out.
  const locked = !full && (!media || ended);
  return (
    <>
      {playing && media ? <MediaPlayer answer={answer} onLocked={onLocked} /> : playing && embed ? <Player answer={{ ...answer, embed }} /> : (
        <Text as="span" className={`source-citation__still${locked ? ' source-citation__still--locked' : ''}`} data-locked={locked ? 'true' : undefined}>
          {answer.still ? <Text as="img" className="source-citation__thumbnail" src={answer.still} alt="" loading="lazy" /> : null}
          <Text as="span" className="source-citation__time">{clock(answer.start_s)}</Text>
          {playable ? (
            <Button className="source-citation__play" variant="primary" size="md" radius="full" onClick={() => setPlaying(true)} aria-label={`${words.play}: ${answer.title}`}>
              {words.play}
            </Button>
          ) : null}
        </Text>
      )}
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
              <Text as="span" className="source-citation__label">{words.plans_title}</Text>
              {answer.plans.map(plan => (
                <Button key={`${plan.label}:${plan.price_text}`} href={plan.href} variant="secondary" size="sm" wrap className="source-citation__plan">
                  {`${plan.label} · ${plan.price_text}`}
                </Button>
              ))}
            </Text>
          ) : null}
        </Text>
      ) : (
        <Text as="span" className="source-citation__preview-note">{full ? words.full_note : words.preview_note}</Text>
      )}
      {answer.course ? <Text as="span" className="source-citation__label">{answer.course}</Text> : null}
      <Text as="strong" className="source-citation__title">{answer.title}</Text>
      {answer.excerpt ? <Text as="span" className="source-citation__excerpt">{`“${answer.excerpt}”`}</Text> : null}
    </>
  );
}

export function CitedVideo({ passage, answer_path, label, footnote = false, title, excerpt, href }: CitedVideoProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const rootOf = useCallback(() => document.getElementById(`${id}-root`), [id]);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [above, setAbove] = useState(false);
  const [answer, setAnswer] = useState<CitedVideoAnswer | null>(null);
  const asked = useRef(false);
  const inside = useRef({ pointer: false, focus: false });
  const ask = useCallback(() => {
    if (asked.current) return;
    asked.current = true;
    fetch(`${answer_path}?${new URLSearchParams({ passage })}`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(async reply => { if (reply.ok) setAnswer(await reply.json() as CitedVideoAnswer); else asked.current = false; })
      .catch(() => { asked.current = false; });
  }, [answer_path, passage]);
  const show = useCallback(() => { setClosing(false); setLeaving(false); setOpen(true); ask(); }, [ask]);
  // The card draws its exit, then goes (onAnimationEnd below); the card's own closing is never cut short by a new hover.
  const close = useCallback(() => { setPinned(false); setLeaving(false); inside.current = { pointer: false, focus: false }; setClosing(true); }, []);
  const held = () => inside.current.pointer || inside.current.focus;
  const release = useCallback(() => { if (!held()) setLeaving(true); }, []);
  // Out of both pointer and focus: wait the host's close delay (from the answer), then close, unless the person returns.
  useEffect(() => {
    if (!open || closing || pinned || !leaving || !answer) return;
    const timer = window.setTimeout(close, answer.close_delay_ms);
    return () => window.clearTimeout(timer);
  }, [open, closing, pinned, leaving, answer, close]);
  // A card whose exit animation never ends (no animation support) still goes.
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => { setOpen(false); setClosing(false); }, 1000);
    return () => window.clearTimeout(timer);
  }, [closing]);
  // Escape anywhere closes the open card and gives focus back to its link; a tap outside a card a tap opened closes it.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const focused = rootOf()?.contains(document.activeElement);
      close();
      if (focused) trigger.current?.focus({ preventScroll: true });
    };
    const onOutside = (event: PointerEvent) => { const from = rootOf(); if (from && !from.contains(event.target as Node)) close(); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onOutside);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('pointerdown', onOutside); };
  }, [open, close, rootOf]);
  // The card opens below its link, or above it when there is no room below.
  useEffect(() => {
    const node = document.getElementById(`${id}-panel`);
    const from = rootOf();
    if (!open || !node || !from) return;
    const link = from.getBoundingClientRect();
    const room = { below: window.innerHeight - link.bottom, above: link.top };
    setAbove(room.below < node.offsetHeight + 16 && room.above > room.below);
  }, [open, answer, id, rootOf]);
  const mouse = (event: React.PointerEvent) => event.pointerType !== 'touch';
  return (
    <Text as="span" className="source-citation" data-source-citation="" data-open={open ? 'true' : undefined} id={`${id}-root`}
      onPointerEnter={(event: React.PointerEvent) => { if (!mouse(event)) return; inside.current.pointer = true; show(); }}
      onPointerLeave={(event: React.PointerEvent) => { if (!mouse(event)) return; inside.current.pointer = false; release(); }}
      onFocus={() => { inside.current.focus = true; show(); }}
      onBlur={(event: React.FocusEvent) => { if (rootOf()?.contains(event.relatedTarget as Node | null)) return; inside.current.focus = false; release(); }}>
      <Button href={href ?? `#${id}-panel`} variant="plain" size="xs" wrap={!footnote} ref={trigger}
        className={footnote ? 'source-citation__trigger source-citation__trigger--mark' : 'source-citation__trigger source-citation__trigger--words'}
        aria-expanded={open && !closing} aria-controls={`${id}-panel`}
        onClick={(event: React.MouseEvent) => { if (event.metaKey || event.ctrlKey || event.shiftKey) return; event.preventDefault(); setPinned(true); show(); }}>
        {footnote ? <Text as="sup">{label}</Text> : label}
      </Button>
      {open ? (
        <Text as="span" className="source-citation__panel" id={`${id}-panel`} role="dialog" aria-label={title ?? label}
          data-state={closing ? 'closing' : 'open'} data-side={above ? 'above' : 'below'}
          onAnimationEnd={(event: React.AnimationEvent) => { if (closing && event.target === event.currentTarget) { setOpen(false); setClosing(false); } }}>
          <Text as="span" className="source-citation__card">
            {answer ? (
              <>
                <Button className="source-citation__close" variant="plain" size="icon" aria-label={answer.words.close} onClick={close}>×</Button>
                <Panel answer={answer} />
              </>
            ) : (
              <>
                {title ? <Text as="strong" className="source-citation__title">{title}</Text> : null}
                {excerpt ? <Text as="span" className="source-citation__excerpt">{`“${excerpt}”`}</Text> : null}
              </>
            )}
          </Text>
        </Text>
      ) : null}
    </Text>
  );
}

/** The card's look, for any page that draws a CitedVideo (an article, a chat answer). Every colour is the page look's own
 *  variable (--accent-primary, --text-primary, --text-secondary, --surface-raised, --surface-sunken, --surface-overlay,
 *  --border-primary, --elevation-3, --radius-card, --radius-default), every duration and curve the look's motion variables. The
 *  panel is the outer box that covers the gap between the link and the card (so moving across the gap never leaves the
 *  card); the card inside it is what is seen. Enter and exit are one pair of keyframes, each in the look's own timing. */
export const SOURCE_CITATION_CSS = `
.source-citation { display: inline; position: relative; }
.source-citation__trigger--words { display: inline; height: auto; min-height: 0; padding: 0; font: inherit; color: var(--accent-primary); text-decoration: underline; text-decoration-color: color-mix(in srgb, var(--accent-primary) 45%, transparent); text-decoration-thickness: 1px; text-underline-offset: .18em; white-space: normal; transition: text-decoration-color var(--motion-fast) var(--ease-enter), text-decoration-thickness var(--motion-fast) var(--ease-enter); }
.source-citation__trigger--words:hover, .source-citation__trigger--words[aria-expanded="true"] { text-decoration-color: var(--accent-primary); text-decoration-thickness: 2px; }
.source-citation__trigger--mark { display: inline; height: auto; min-height: 0; padding: 0 .1em; font-size: .8em; color: var(--accent-primary); }
.source-citation__panel { position: absolute; z-index: 60; left: 50%; translate: -50% 0; display: block; width: min(360px, calc(100vw - 32px)); padding: 10px 0; text-align: left; font-size: .9rem; line-height: 1.45; }
.source-citation__panel[data-side="below"] { top: 100%; transform-origin: 50% 0; }
.source-citation__panel[data-side="above"] { bottom: 100%; transform-origin: 50% 100%; }
.source-citation__panel[data-state="open"] { animation: source-citation-in var(--motion-base) var(--ease-enter) both; }
.source-citation__panel[data-state="closing"] { animation: source-citation-out var(--motion-fast) var(--ease-exit) both; pointer-events: none; }
.source-citation__card { position: relative; display: flex; flex-direction: column; gap: 7px; padding: 12px; border: 1px solid var(--border-primary); border-radius: var(--radius-card); background: var(--surface-raised); color: var(--text-primary); box-shadow: var(--elevation-3); }
.source-citation__card > * { animation: source-citation-rise var(--motion-base) var(--ease-enter) both; }
.source-citation__card > :nth-child(2) { animation-delay: calc(var(--motion-instant) * 1); }
.source-citation__card > :nth-child(3) { animation-delay: calc(var(--motion-instant) * 2); }
.source-citation__card > :nth-child(4) { animation-delay: calc(var(--motion-instant) * 3); }
.source-citation__card > :nth-child(n+5) { animation-delay: calc(var(--motion-instant) * 4); }
.source-citation__close { position: absolute; top: 4px; right: 4px; z-index: 2; animation: none; }
.source-citation__still { position: relative; display: block; width: 100%; aspect-ratio: 16/9; overflow: hidden; border-radius: var(--radius-default); background: var(--surface-sunken); }
.source-citation__still--locked .source-citation__thumbnail { filter: blur(14px) brightness(.7); }
.source-citation__thumbnail { display: block; width: 100%; height: 100%; object-fit: cover; transition: scale var(--motion-slow) var(--ease-enter); }
.source-citation__still:hover .source-citation__thumbnail { scale: 1.04; }
.source-citation__time { position: absolute; right: 8px; bottom: 8px; padding: 1px 6px; border-radius: var(--radius-default); background: var(--surface-overlay); color: var(--text-primary); font-size: .72rem; font-variant-numeric: tabular-nums; }
.source-citation__play { position: absolute; left: 50%; top: 50%; translate: -50% -50%; transition: scale var(--motion-fast) var(--ease-snap); }
.source-citation__play:hover { scale: 1.06; }
.source-citation__play:active { scale: .96; }
.source-citation__player { position: relative; display: block; width: 100%; aspect-ratio: 16/9; overflow: hidden; border-radius: var(--radius-default); background: var(--surface-sunken); }
.source-citation__frame, .source-citation__preview { display: block; width: 100%; height: 100%; border: 0; transition: filter var(--motion-slow) var(--ease-enter); }
.source-citation__player--locked .source-citation__frame, .source-citation__player--locked .source-citation__preview { filter: blur(14px) brightness(.7); pointer-events: none; }
.source-citation__progress { position: absolute; left: 0; right: 0; bottom: 0; width: 100%; height: 3px; appearance: none; border: 0; background: transparent; accent-color: var(--accent-primary); pointer-events: none; }
.source-citation__progress::-webkit-progress-bar { background: transparent; }
.source-citation__progress::-webkit-progress-value { background: var(--accent-primary); transition: width var(--motion-base) linear; }
.source-citation__progress::-moz-progress-bar { background: var(--accent-primary); }
.source-citation__locked { display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: var(--radius-default); background: color-mix(in srgb, var(--accent-primary) 8%, var(--surface-raised)); animation: source-citation-rise var(--motion-sheet) var(--ease-enter) both; }
.source-citation__locked-title { font-size: .98rem; }
.source-citation__actions, .source-citation__plans { display: flex; flex-wrap: wrap; gap: 8px; }
.source-citation__plans { flex-direction: column; align-items: stretch; }
.source-citation__preview-note { color: var(--text-secondary); font-size: .74rem; font-weight: 600; }
.source-citation__label { color: var(--accent-primary); font-size: .74rem; font-weight: 700; }
.source-citation__title { font-size: 1rem; line-height: 1.28; }
.source-citation__excerpt { color: var(--text-secondary); }
@keyframes source-citation-in { from { opacity: 0; transform: translateY(6px) scale(.97); } to { opacity: 1; transform: none; } }
@keyframes source-citation-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(4px) scale(.98); } }
@keyframes source-citation-rise { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) {
  @keyframes source-citation-in { from { opacity: 0; } to { opacity: 1; } }
  @keyframes source-citation-out { from { opacity: 1; } to { opacity: 0; } }
  @keyframes source-citation-rise { from { opacity: 0; } to { opacity: 1; } }
  .source-citation__thumbnail, .source-citation__play { transition: none; }
}
@media (max-width: 640px) { .source-citation__panel { position: fixed; left: 16px; right: 16px; top: auto !important; bottom: 16px; translate: none; width: auto; padding: 0; } .source-citation__panel[data-side] { transform-origin: 50% 100%; } }
`;
