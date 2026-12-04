// tools/ui/show/scroll-return/ScrollReturn.tsx
//
// PURPOSE
//   The one button that brings a reader back to the place a scrolling list follows on its own: a chat's newest message, a
//   transcript's line playing now. A list that follows something stops following when the reader scrolls it themselves;
//   this button rises at the list's foot while they are away, and pressing it takes them back and the list follows again.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The host owns the scroll and whether the reader is away (`shown`); this part draws the button and says the press.
//   2. Its look is screen-look's scrollReturnLook and the shared Button's own face; no colour is written here.
//   3. Hidden, it is out of the tab order and takes no press, so the list under it works as if it were not there.
//   4. Icon only (a chat's round arrow) or with its words (a transcript's "Back to now"); either way it has a name a screen
//      reader says.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { ArrowDown, ArrowUp } from 'lucide-react';
import { Button } from '../button/Button';
import { Container } from '../container';
import { scrollReturnLook as look } from '../../../screen-look/show/scroll-return-style';

export type ScrollReturnProps = {
  /** Whether the reader is away from the place, so the button shows. */
  shown: boolean;
  /** The button's words: drawn, or only its name when `iconOnly`. */
  label: string;
  /** Where the place is from what the reader sees now: above them or below them. */
  direction?: 'up' | 'down';
  iconOnly?: boolean;
  onReturn: () => void;
};

export function ScrollReturn({ shown, label, direction = 'down', iconOnly = false, onReturn }: ScrollReturnProps) {
  const Arrow = direction === 'up' ? ArrowUp : ArrowDown;
  return (
    <Container layout="horizontal" gap="none" className={look.layer} data-shown={shown ? 'true' : 'false'} data-scroll-return>
      <Container layout="horizontal" gap="none" className={look.place}>
        <Button type="button" variant="secondary" size={iconOnly ? 'icon' : 'sm'} radius="full" aria-label={label} aria-hidden={shown ? undefined : true}
          tabIndex={shown ? 0 : -1} onClick={(event) => { event.stopPropagation(); onReturn(); }} onPointerDown={(event) => event.stopPropagation()}>
          <Arrow className={look.icon} aria-hidden="true" />
          {iconOnly ? null : label}
        </Button>
      </Container>
    </Container>
  );
}
