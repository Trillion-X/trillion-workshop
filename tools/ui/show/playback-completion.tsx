import React from 'react';
import {RotateCcw, SkipBack, SkipForward} from 'lucide-react';
import {Button} from './button/Button';
import {Container} from './container';
import {Text} from './text';
import {playbackCompletionLook as look} from '../../screen-look/show/timed-text-style';

/** A place the person can go when the media ends: the thing before it or after it (a lesson, an episode), by its name. */
export type PlaybackCompletionStep = {
  label: string;
  onSelect: () => void | Promise<void>;
};

/** The places around the media: the one before and the one after, each null when there is none. */
export type PlaybackCompletionSteps = { previous: PlaybackCompletionStep | null; next: PlaybackCompletionStep | null };

/** The words the card says; plain defaults, a host may give its own. */
export type PlaybackCompletionWords = { previous: string; replay: string; next: string };
const WORDS: PlaybackCompletionWords = { previous: 'Previous', replay: 'Replay', next: 'Next' };

/** The end card the shared player shows when its media ends, drawn with the shared Button faces.
 * Playback owns its state and its replay; the host owns where Previous and Next go. With `steps` the card shows Previous,
 * Replay and Next in that order, a side with no place to go drawn unavailable so the three keep their places; without
 * `steps` (a host that knows no order) it shows Replay alone. The card covers the whole picture and the player hides
 * its controls while it is open, so the card never moves under the pointer and a phone's short picture holds its buttons.
 * Overflow belongs to this card so every action stays reachable on short media. */
export function PlaybackCompletion({onReplay, steps, title = 'Finished', visible, words = WORDS}: {
  onReplay: () => void | Promise<void>;
  steps?: PlaybackCompletionSteps;
  title?: string;
  visible: boolean;
  words?: PlaybackCompletionWords;
}) {
  if (!visible) return null;
  const stop = (event: React.SyntheticEvent) => event.stopPropagation();
  const select = (action: () => void | Promise<void>) => (event: React.MouseEvent) => {
    event.preventDefault(); event.stopPropagation(); void action();
  };
  const step = (place: 'previous' | 'next', given: PlaybackCompletionStep | null, Icon: typeof SkipBack) => (
    <Button variant={place === 'next' ? 'primary' : 'secondary'} className={look.action} data-media-completion-action={place}
      disabled={!given} aria-label={given ? `${words[place]}: ${given.label}` : words[place]}
      onClick={given ? select(given.onSelect) : undefined} onPointerDown={stop}>
      <Container as="span" layout="vertical" gap="none" className={look.actionContent}>
        <Container as="span" layout="horizontal" gap="sm" className={look.actionLabel}><Icon className={look.icon} aria-hidden="true" />{words[place]}</Container>
        {given ? <Container as="span" layout="flow" gap="none" overflow="hidden" className={look.detail}>{given.label}</Container> : null}
      </Container>
    </Button>
  );
  return (
    <Container layout="horizontal" gap="none" alignItems="center" justifyContent="center" className={look.overlay}
      data-media-playback-completion data-testid="media-playback-completion" onClick={stop} onPointerDown={stop}>
      <Container layout="vertical" gap="none" className={look.card} role="region" aria-label={title} tabIndex={0} data-media-completion-scroll>
        <Text as="h3" className={look.title}>{title}</Text>
        <Container layout="grid" gap="sm" className={steps ? look.actions : look.actionsAlone}>
          {steps ? step('previous', steps.previous, SkipBack) : null}
          <Button variant="secondary" className={look.action} data-media-completion-action="replay" onClick={select(onReplay)} onPointerDown={stop}>
            <Container as="span" layout="horizontal" gap="sm" className={look.actionLabel}><RotateCcw className={look.icon} aria-hidden="true" />{words.replay}</Container>
          </Button>
          {steps ? step('next', steps.next, SkipForward) : null}
        </Container>
      </Container>
    </Container>
  );
}
