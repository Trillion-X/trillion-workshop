import { MessageProcessor } from '@a2ui/web_core/v0_9';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { A2uiSurface } from './vendor/a2ui-renderer/src/react-renderer/a2ui-react/A2uiSurface';
import type { ReactComponentImplementation } from './vendor/a2ui-renderer/src/react-renderer/a2ui-react/adapter';
import type { Catalog } from '@a2ui/web_core/v0_9';
import { isA2UIv09 } from './a2ui-messages.mjs';

export { createCatalog, extractSchema } from './vendor/a2ui-renderer/src/react-renderer/create-catalog';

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
  const root = createRoot(element);
  root.render(createElement(A2uiSurface, { surface }));
  return () => root.unmount();
}
