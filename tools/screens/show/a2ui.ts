import { MessageProcessor } from '@a2ui/web_core/v0_9';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { A2uiSurface } from './vendor/a2ui-renderer/src/react-renderer/a2ui-react/A2uiSurface';
import type { ReactComponentImplementation } from './vendor/a2ui-renderer/src/react-renderer/a2ui-react/adapter';
import type { Catalog } from '@a2ui/web_core/v0_9';
import { isA2UIv09 } from './a2ui-messages.mjs';

export { createCatalog, extractSchema } from './vendor/a2ui-renderer/src/react-renderer/create-catalog';

// The host's Screen Look, worn by every saved screen that opens on its own page: its shared sheets, its fonts and the look
// the person chose, so a catalog's parts (the shared Card) draw in the look rather than in the browser's defaults. A page
// that already wears a look (body.screen-look-page) keeps its own; a host that serves no Screen Look at this address keeps
// what its boot module linked. The address is held in a name so no bundler tries to fold the host's module into this one.
const screenLookModule = '/pages/tool:screen-look/built/start-owned-screen-look.mjs';
async function wearHostScreenLook(element: HTMLElement): Promise<void> {
  const document = element.ownerDocument;
  if (document.body.classList.contains('screen-look-page')) return;
  // The screen is the page: the look's saved-screen frame (surfaces.css) gives it the page's margin and reading column.
  element.dataset.savedScreen = '';
  try {
    const { startOwnedScreenLook } = await import(/* @vite-ignore */ /* webpackIgnore: true */ screenLookModule);
    await startOwnedScreenLook();
  } catch {
    // No Screen Look at this host: the boot module's own styles stay.
  }
}

/** Mount the messages from one saved A2UI v0.9 file using the host's own catalog. */
export function mountA2UIScreen(
  element: HTMLElement,
  messages: unknown,
  { catalog, onAction }: {
    catalog: Catalog<ReactComponentImplementation>;
    onAction?: ConstructorParameters<typeof MessageProcessor<ReactComponentImplementation>>[1];
  },
) {
  if (!Array.isArray(messages) || !isA2UIv09(messages)) {
    throw new Error('A saved screen needs A2UI v0.9 messages.');
  }
  const created = messages.flatMap(message => message.createSurface ? [message.createSurface] : []);
  const surfaceId = created[0]?.surfaceId;
  if (created.length !== 1 || typeof surfaceId !== 'string' || !surfaceId) {
    throw new Error('One saved screen file must create exactly one surface.');
  }
  const processor = new MessageProcessor([catalog], onAction);
  processor.processMessages(messages);
  const surface = processor.model.getSurface(surfaceId);
  if (!surface) throw new Error('The saved screen did not open.');
  // Drawn once the look is worn, so the screen never shows first in the browser's default font and colours.
  let root: ReturnType<typeof createRoot> | null = null;
  let closed = false;
  void wearHostScreenLook(element).then(() => {
    if (closed) return;
    root = createRoot(element);
    root.render(createElement(A2uiSurface, { surface }));
  });
  return () => { closed = true; root?.unmount(); };
}
