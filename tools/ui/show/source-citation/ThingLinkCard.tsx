'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { PreviewCard } from '@base-ui/react/preview-card';
import { Button } from '../button/Button.tsx';
import { CloseButton } from '../button/CloseButton.tsx';
import { Text } from '../text/Text.tsx';

type ThingLinkCardProps<Answer> = {
  /** What names this card's answer: two links with the same key share one request for the life of the page. */
  cacheKey: string;
  href: string;
  label: string;
  footnote?: boolean;
  title?: string;
  excerpt?: string;
  trigger?: React.ReactElement<{ children?: React.ReactNode }>;
  activateOnClick?: boolean;
  load: () => Promise<Answer | null>;
  closeLabel: (answer: Answer) => string;
  closeDelay?: (answer: Answer) => number;
  children: (answer: Answer) => React.ReactNode;
};

// Every answer asked for on this page, by its key: the first request is the only one, and its answer serves every later
// opening of every link that names the same thing. A request that fails is forgotten, so the next opening asks again.
const answers = new Map<string, Promise<unknown>>();

/** A link's preview shell. The installed PreviewCard owns safePolygon, placement, focus and dismissal. The answer is asked
 *  for as soon as a pointer arrives on the link or the link is focused, so it is usually here before the open delay ends. */
export function ThingLinkCard<Answer>({
  cacheKey, href, label, footnote, title, excerpt, trigger: givenTrigger, activateOnClick, load, closeLabel, closeDelay, children,
}: ThingLinkCardProps<Answer>) {
  const id = useId();
  const trigger = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const received = useRef<Promise<Answer | null> | undefined>(undefined);
  const pinned = useRef(false);
  const focusPanel = useRef(false);
  const suppressFocus = useRef(false);
  const pointerType = useRef('');
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<Answer | null>();
  const showing = open && (answer != null || (answer === undefined && Boolean(activateOnClick)));

  const read = () => {
    if (!received.current) {
      let asked = answers.get(cacheKey) as Promise<Answer | null> | undefined;
      if (!asked) {
        asked = load();
        answers.set(cacheKey, asked);
        asked.catch(() => answers.delete(cacheKey));
      }
      received.current = asked.then(value => {
        setAnswer(value);
        return value;
      }).catch(() => {
        received.current = undefined;
        return null;
      });
    }
    return received.current;
  };

  // The answer is asked for the moment a pointer arrives on the link or the link takes focus, while the open delay runs.
  // These listen on the link itself (not as props), so the PreviewCard's own hover and focus handlers stay its own.
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    const link = trigger.current;
    if (!link) return;
    const ask = () => { void readRef.current(); };
    link.addEventListener('pointerenter', ask);
    link.addEventListener('focusin', ask);
    return () => { link.removeEventListener('pointerenter', ask); link.removeEventListener('focusin', ask); };
  }, []);

  const close = (restoreFocus = false) => {
    pinned.current = false;
    focusPanel.current = false;
    setOpen(false);
    if (restoreFocus && trigger.current) {
      suppressFocus.current = true;
      trigger.current.focus({ preventScroll: true });
    }
  };

  const moveIntoCard = () => panel.current?.focus({ preventScroll: true });

  return (
    <PreviewCard.Root
      open={open && answer !== null}
      onOpenChange={(next, details) => {
        if (next) {
          if (answer === null || (suppressFocus.current && details.reason === 'trigger-focus')) return;
          setOpen(true);
          void read();
          return;
        }
        if (pinned.current && (details.reason === 'trigger-hover' || details.reason === 'trigger-focus')) return;
        close(details.reason === 'escape-key' && panel.current?.contains(document.activeElement));
      }}
      onOpenChangeComplete={next => {
        if (next && focusPanel.current) {
          focusPanel.current = false;
          moveIntoCard();
        }
      }}
    >
      <PreviewCard.Trigger
        ref={(node: HTMLAnchorElement | null) => { trigger.current = node; }}
        render={givenTrigger ?? <Button href={href} variant={footnote ? 'plain' : 'link'} size={footnote ? 'xs' : undefined}
          className={footnote ? 'source-citation__trigger source-citation__trigger--mark' : 'source-citation__trigger'} />}
        delay={150}
        closeDelay={answer && closeDelay ? closeDelay(answer) : 300}
        aria-expanded={showing}
        aria-controls={showing ? id : undefined}
        data-link-preview=""
        data-source-citation={activateOnClick ? '' : undefined}
        onBlur={() => { suppressFocus.current = false; }}
        onPointerDown={event => { pointerType.current = event.pointerType; void read(); }}
        onKeyDown={event => {
          if (event.key === 'Tab' && !event.shiftKey && open && answer && panel.current) {
            event.preventDefault();
            moveIntoCard();
          }
        }}
        onClick={event => {
          const touch = event.detail > 0 && pointerType.current === 'touch';
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || answer === null || (!touch && !activateOnClick)) return;
          event.preventDefault();
          pinned.current = true;
          focusPanel.current = event.detail === 0;
          if (focusPanel.current && panel.current) moveIntoCard();
          setOpen(true);
          void read().then(value => {
            if (value !== null) return;
            close();
            if (touch && !activateOnClick) window.location.assign(href);
          });
        }}
      >
        {givenTrigger ? givenTrigger.props.children : footnote ? <Text as="sup">{label}</Text> : label}
      </PreviewCard.Trigger>
      <PreviewCard.Portal>
        <PreviewCard.Positioner className="source-citation__positioner" side="bottom" sideOffset={10} collisionPadding={16}
          data-preview-loading={showing ? undefined : ''}>
          <PreviewCard.Popup id={id} ref={panel} tabIndex={-1} className="source-citation__panel" role="dialog"
            aria-label={title ?? label} aria-busy={answer === undefined}>
            <Text as="span" className="source-citation__card">
              {answer != null ? (
                <>
                  <Text as="span" className="source-citation__head">
                    <CloseButton label={closeLabel(answer)} onClick={() => close(true)} />
                  </Text>
                  {children(answer)}
                </>
              ) : (
                <>
                  <Text as="strong" className="source-citation__title">{title ?? label}</Text>
                  {excerpt ? <Text as="span" className="source-citation__excerpt">{`“${excerpt}”`}</Text> : null}
                </>
              )}
            </Text>
          </PreviewCard.Popup>
        </PreviewCard.Positioner>
      </PreviewCard.Portal>
    </PreviewCard.Root>
  );
}
