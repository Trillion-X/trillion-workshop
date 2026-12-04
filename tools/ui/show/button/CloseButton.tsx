// tools/ui/show/button/CloseButton.tsx
//
// PURPOSE
//   The one close or remove control: the shared Button in its icon face (ghost, square) holding the shared icon set's X at
//   the Screen Look icon size. A card, a dialog, an overlay and a row's remove all draw this, so none draws its own glyph.
//
// NON-NEGOTIABLE INVARIANTS
//   1. It always names what it does (`label`, the caller's words): an icon alone has no words for a screen reader.
//   2. Its face, focus ring and press are the Button's; its X is Icon's. No class here paints it.
//   3. `size` is one of the Button's icon sizes: `icon` (28px, a card or a dialog), `icon-xs` (18px, a row's remove).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { X } from 'lucide-react';
import { Button, type ButtonProps } from './Button.tsx';
import { Icon } from '../icon/Icon.tsx';

export type CloseButtonProps = Omit<ButtonProps, 'children' | 'variant' | 'size' | 'aria-label'> & {
  /** What the control does, in the caller's words ("Close preview", "Remove 9:00 to 10:00"). */
  label: string;
  size?: 'icon' | 'icon-xs';
};

export const CloseButton = React.forwardRef<HTMLButtonElement, CloseButtonProps>(({ label, size = 'icon', ...rest }, ref) => (
  <Button ref={ref} variant="ghost" size={size} aria-label={label} {...rest}>
    <Icon icon={X} size={size === 'icon-xs' ? 'xs' : 'md'} aria-hidden="true" />
  </Button>
));
CloseButton.displayName = 'CloseButton';
