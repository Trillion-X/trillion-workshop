// This module supplies the catalog dependency used by the unchanged upstream
// create-catalog.tsx. Component entries always come from the caller.
import { Catalog } from '@a2ui/web_core/v0_9';
import type { ReactComponentImplementation } from './adapter';

export { createReactComponent } from './adapter';
export type { ReactComponentImplementation } from './adapter';
export const basicCatalog = new Catalog<ReactComponentImplementation>('urn:empty-catalog', [], []);
