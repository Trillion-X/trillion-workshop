import { createElement, type ComponentProps } from 'react';
import { CommandPalette as Find } from '../../find-anything-from-one-box/show/CommandPalette.tsx';
import { FloatingPanel } from '../../screen-arrangement/show/FloatingPanel';

export type { CommandPaletteFrameProps } from '../../find-anything-from-one-box/show/CommandPalette.tsx';

export function CommandPalette({ frame = FloatingPanel, ...props }: ComponentProps<typeof Find>) {
  return createElement(Find, { ...props, frame });
}
