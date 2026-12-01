// packages/command-palette/show/mount-command-palette.tsx
//
// Package-owned browser mount for the global command palette root.

import React from 'react';
import { ErrorBoundary } from '../../ui/show/error-boundary';
import { mountReactSurface } from '../../ui/show/react-surface-mount';
import { CommandPaletteRoot } from './CommandPaletteGate';

type MountArgs = {
  el: HTMLElement;
  initiallyOpen?: boolean;
};

export { CommandPaletteRoot };

export function mount(element: HTMLElement) {
  return mountSurface({ el: element, initiallyOpen: true });
}

export default function mountSurface({ el, initiallyOpen }: MountArgs) {
  return mountReactSurface(
    el,
    <ErrorBoundary zoneName="command-palette root">
      <CommandPaletteRoot initiallyOpen={initiallyOpen} />
    </ErrorBoundary>,
  );
}
