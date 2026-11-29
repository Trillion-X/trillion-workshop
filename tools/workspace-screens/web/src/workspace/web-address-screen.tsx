// src/workspace/web-address-screen.tsx
//
// PURPOSE
//   The `web-address` tool screen (tool-screen.tsx SHOWS): open the tool's hosted frontend from here or, for an offer
//   registered in this workspace build, mount its same-origin project document in the pane.
//
// NON-NEGOTIABLE INVARIANTS
//   Those of tool-screen.tsx, whose screen this is.

import React from 'react';
import { LiveFrame } from '../../../../ui/show/live-frame/LiveFrame';
import { mountReactSurface } from '../../../../ui/show/react-surface-mount';
import { Text } from '../../../../ui';
import { guideScreen } from './guide-screen';
import type { ScreenProps, Unmount } from './lazy-screen';
import { aboutOf, nameOf, type Descriptor, type Screen, type Show } from './tool-screen';
import { projectPageAddress } from './project-page-address.mjs';

export const webAddress: Show = (element, tool, screen) => {
  const guide = guideScreen(element, 'Loading the tool', async () => ({
    title: nameOf(tool, screen),
    hide_header: true,
    sections: [{ profile: { name: nameOf(tool, screen), detail: aboutOf(tool, screen), action: { label: 'Open', tone: 'primary', icon: 'ArrowUpRight', href: screen.url } } }],
  }));
  return () => guide.unmount();
};

/** The owner authenticates and authorizes the document itself. The pane passes only a project selector. */
export function projectPage(element: HTMLElement, tool: Descriptor, screen: Screen, props: ScreenProps): Unmount {
  const origin = element.ownerDocument.location?.origin;
  const draw = (next: ScreenProps) => {
    const address = projectPageAddress(origin, screen.url, next.surfaceInput?.project_id);
    return address ? <LiveFrame src={address} fit="pane" title={nameOf(tool, screen)} />
      : <Text variant="body">Open this screen from a project with access to the page.</Text>;
  };
  const unmount = mountReactSurface(element, draw(props));
  const dispose: Unmount = () => unmount();
  dispose.update = next => unmount.render?.(draw(next));
  return dispose;
}
