// packages/command-palette/show/mount-command-palette.tsx
//
// Package-owned browser mount for the global command palette root.

import React from 'react';
import { ErrorBoundary } from '../../ui/show/error-boundary';
import { mountReactSurface } from '../../ui/show/react-surface-mount';
import type { PaletteRequest } from '../do-work/palette-request.ts';
import { CommandPaletteRoot } from './CommandPaletteGate';

type MountArgs = {
  el: HTMLElement;
  initiallyOpen?: boolean;
  answer?: PaletteRequest;
  action?: PaletteRequest;
};

export { CommandPaletteRoot };

export function mount(element: HTMLElement, { answer, action }: Pick<MountArgs, 'answer' | 'action'> = {}) {
  if (!answer || !action) throw new Error('Find needs an answer and action handler from its window.');
  return mountSurface({ el: element, initiallyOpen: true, answer, action });
}

export default function mountSurface({ el, initiallyOpen, answer, action }: MountArgs) {
  return mountReactSurface(
    el,
    <ErrorBoundary zoneName="command-palette root">
      <CommandPaletteRoot initiallyOpen={initiallyOpen} answer={answer} action={action} />
    </ErrorBoundary>,
  );
}
