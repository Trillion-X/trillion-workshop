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
//      the answer holds. A full video address is only ever in an answer for a person the host has let watch it; this part
//      never builds or guesses one.
//   2. The preview length is the answer's `preview_seconds` (the host reads it from its own settings row), never a number
//      written here. The lock is drawn when the player's time passes start + preview_seconds, when the player says it
//      ended, or, failing both, that many seconds (plus the answer's slack) after it started playing.
//   3. Every word the card shows comes from the answer's `words` or the caller's props; nothing about a site, a person or a
//      product is written here.
//   4. Nothing is fetched until the card is first opened; the answer is fetched once per link.
//   5. Pure presentation otherwise: Button and Text from ui, classes from SOURCE_CITATION_CSS; no inline style.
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
  access: 'full' | 'preview'; preview_seconds: number; slack_seconds?: number;
  /** A player address (an embed) that plays from start_s. */
  embed?: string | null;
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

// The embedded player reports its state and time by postMessage once it is asked to listen (the iframe API's own messages).
function usePlayerTime(frame: React.RefObject<HTMLIFrameElement | null>, onTime: (seconds: number) => void, onState: (state: number) => void) {
  useEffect(() => {
    const listen = () => frame.current?.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: 1 }), '*');
    const take = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow || typeof event.data !== 'string') return;
      let data: { info?: { currentTime?: number; playerState?: number } } | null = null;
      try { data = JSON.parse(event.data); } catch { return; }
      if (typeof data?.info?.currentTime === 'number') onTime(data.info.currentTime);
      if (typeof data?.info?.playerState === 'number') onState(data.info.playerState);
    };
    window.addEventListener('message', take);
    const node = frame.current;
    node?.addEventListener('load', listen);
    const again = window.setInterval(listen, 1000);
    return () => { window.removeEventListener('message', take); node?.removeEventListener('load', listen); window.clearInterval(again); };
  }, [frame, onTime, onState]);
}

function Player({ answer, onLocked }: { answer: CitedVideoAnswer; onLocked: () => void }) {
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [locked, setLocked] = useState(false);
  const timer = useRef<number | null>(null);
  const preview = answer.access === 'preview';
  const lock = useCallback(() => {
    if (!preview) return;
    frame.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: 'pauseVideo', args: [] }), '*');
    setLocked(true);
    onLocked();
  }, [preview, onLocked]);
  const onTime = useCallback((seconds: number) => { if (preview && seconds >= answer.start_s + answer.preview_seconds) lock(); }, [preview, answer.start_s, answer.preview_seconds, lock]);
  const onState = useCallback((state: number) => {
    if (!preview) return;
    if (state === 0) lock();
    if (state === 1 && timer.current === null) timer.current = window.setTimeout(lock, (answer.preview_seconds + (answer.slack_seconds ?? 3)) * 1000);
  }, [lock, preview, answer.preview_seconds, answer.slack_seconds]);
  usePlayerTime(frame, onTime, onState);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return (
    <Text as="span" className={`source-citation__player${locked ? ' source-citation__player--locked' : ''}`} data-locked={locked ? 'true' : undefined}>
      {answer.embed ? (
        <iframe ref={frame} className="source-citation__frame" title={answer.title}
          src={`${answer.embed}${answer.embed.includes('?') ? '&' : '?'}autoplay=1&enablejsapi=1&playsinline=1&origin=${encodeURIComponent(origin)}`}
          allow="autoplay; encrypted-media; picture-in-picture" allowFullScreen={!preview} />
      ) : null}
    </Text>
  );
}

/** The card's inside once the answer is here: the picture and play, the player, and after a preview what comes next. */
function Panel({ answer }: { answer: CitedVideoAnswer }) {
  const [playing, setPlaying] = useState(false);
  const [locked, setLocked] = useState(false);
  const onLocked = useCallback(() => setLocked(true), []);
  const { words } = answer;
  const playable = Boolean(answer.embed);
  return (
    <>
      {playing && playable ? <Player answer={answer} onLocked={onLocked} /> : (
        <Text as="span" className="source-citation__still">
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
        <Text as="span" className="source-citation__preview-note">{answer.access === 'full' ? words.full_note : words.preview_note}</Text>
      )}
      {answer.course ? <Text as="span" className="source-citation__label">{answer.course}</Text> : null}
      <Text as="strong" className="source-citation__title">{answer.title}</Text>
      {answer.excerpt ? <Text as="span" className="source-citation__excerpt">{`“${answer.excerpt}”`}</Text> : null}
    </>
  );
}

export function CitedVideo({ passage, answer_path, label, footnote = false, title, excerpt, href }: CitedVideoProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [answer, setAnswer] = useState<CitedVideoAnswer | null>(null);
  const asked = useRef(false);
  const ask = useCallback(() => {
    if (asked.current) return;
    asked.current = true;
    fetch(`${answer_path}?${new URLSearchParams({ passage })}`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(async reply => { if (reply.ok) setAnswer(await reply.json() as CitedVideoAnswer); else asked.current = false; })
      .catch(() => { asked.current = false; });
  }, [answer_path, passage]);
  const show = useCallback(() => { setOpen(true); ask(); }, [ask]);
  const leave = useCallback(() => { if (!pinned) setOpen(false); }, [pinned]);
  const close = useCallback(() => { setPinned(false); setOpen(false); }, []);
  return (
    <Text as="span" className="source-citation" data-source-citation="" data-open={open ? 'true' : undefined}
      onMouseEnter={show} onMouseLeave={leave} onFocus={show}
      onKeyDown={(event: React.KeyboardEvent) => { if (event.key === 'Escape') close(); }}>
      <Button href={href ?? `#${id}-panel`} variant="plain" size="xs" wrap={!footnote}
        className={footnote ? 'source-citation__trigger source-citation__trigger--mark' : 'source-citation__trigger source-citation__trigger--words'}
        aria-expanded={open} aria-controls={`${id}-panel`}
        onClick={(event: React.MouseEvent) => { if (event.metaKey || event.ctrlKey || event.shiftKey) return; event.preventDefault(); setPinned(true); show(); }}>
        {footnote ? <Text as="sup">{label}</Text> : label}
      </Button>
      {open ? (
        <Text as="span" className="source-citation__panel" id={`${id}-panel`} role="dialog" aria-label={title ?? label}>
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
      ) : null}
    </Text>
  );
}

/** The card's look, for any page that draws a CitedVideo (an article, a chat answer). Colours come from the page's look
 *  variables (--accent-primary, --text-primary, --text-secondary, --surface), with neutral fallbacks. */
export const SOURCE_CITATION_CSS = `
.source-citation { display: inline; position: relative; }
.source-citation__trigger--words { display: inline; height: auto; min-height: 0; padding: 0; font: inherit; color: var(--accent-primary); text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: .18em; white-space: normal; }
.source-citation__trigger--mark { display: inline; height: auto; min-height: 0; padding: 0 .1em; font-size: .8em; color: var(--accent-primary); }
.source-citation__panel { position: absolute; z-index: 60; left: 50%; top: calc(100% + 8px); transform: translateX(-50%); display: flex; flex-direction: column; gap: 7px; width: min(360px, calc(100vw - 32px)); padding: 12px; border: 1px solid rgba(15,23,42,.12); border-radius: 14px; background: var(--surface, #fff); color: var(--text-primary, #0f172a); box-shadow: 0 18px 48px rgba(15,23,42,.18); font-size: .9rem; line-height: 1.45; text-align: left; }
.source-citation__close { position: absolute; top: 4px; right: 4px; z-index: 2; }
.source-citation__still { position: relative; display: block; width: 100%; aspect-ratio: 16/9; overflow: hidden; border-radius: 10px; background: #111; }
.source-citation__thumbnail { display: block; width: 100%; height: 100%; object-fit: cover; }
.source-citation__time { position: absolute; right: 8px; bottom: 8px; padding: 1px 6px; border-radius: 6px; background: rgba(0,0,0,.78); color: #fff; font-size: .72rem; font-variant-numeric: tabular-nums; }
.source-citation__play { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); }
.source-citation__player { position: relative; display: block; width: 100%; aspect-ratio: 16/9; overflow: hidden; border-radius: 10px; background: #111; }
.source-citation__frame, .source-citation__preview { display: block; width: 100%; height: 100%; border: 0; transition: filter .4s ease; }
.source-citation__player--locked .source-citation__frame, .source-citation__player--locked .source-citation__preview { filter: blur(14px) brightness(.7); pointer-events: none; }
.source-citation__locked { display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: 10px; background: color-mix(in srgb, var(--accent-primary) 8%, white); }
.source-citation__locked-title { font-size: .98rem; }
.source-citation__actions, .source-citation__plans { display: flex; flex-wrap: wrap; gap: 8px; }
.source-citation__plans { flex-direction: column; align-items: stretch; }
.source-citation__preview-note { color: var(--text-secondary, rgba(15,23,42,.62)); font-size: .74rem; font-weight: 600; }
.source-citation__label { color: var(--accent-primary); font-size: .74rem; font-weight: 700; }
.source-citation__title { font-size: 1rem; line-height: 1.28; }
.source-citation__excerpt { color: var(--text-secondary, rgba(15,23,42,.78)); }
@media (max-width: 640px) { .source-citation__panel { position: fixed; left: 16px; right: 16px; top: auto; bottom: 16px; transform: none; width: auto; } }
`;
