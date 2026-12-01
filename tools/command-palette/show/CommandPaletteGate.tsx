import { createElement, type ComponentProps } from 'react';
import { CommandPaletteGate as FindGate, CommandPaletteRoot as FindRoot } from '../../find-anything-from-one-box/show/CommandPaletteGate.tsx';
import { FloatingPanel } from '../../screen-arrangement/show/FloatingPanel';

export type { CommandPaletteGateProps } from '../../find-anything-from-one-box/show/CommandPaletteGate.tsx';

export function CommandPaletteGate({ frame = FloatingPanel, ...props }: ComponentProps<typeof FindGate>) {
  return createElement(FindGate, { ...props, frame });
}

export function CommandPaletteRoot({ frame = FloatingPanel, ...props }: ComponentProps<typeof FindRoot> = {}) {
  return createElement(FindRoot, { ...props, frame });
}
