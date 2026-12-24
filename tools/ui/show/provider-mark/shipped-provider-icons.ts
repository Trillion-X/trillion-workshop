//
// PURPOSE
//   The provider-icon rows this part ships in things-to-store-and-run.json,
//   read once. Every mark that draws a channel or service logo reads this one
//   list, so adding a logo is one DATA row and no caller has to remember to
//   pass it (a card that was handed an empty list drew a plain letter where
//   the logo belonged).
import uiManifest from '../../things-to-store-and-run.json';
import {AI_ICON_NAMES} from './provider-icon-assets';
import type {ProviderIconRegistryRow} from './provider-icon-registry';

//   The AIs' logos come last, so where both name a company the drawing is the one a native app ships too.
export const providerIconRegistry: ProviderIconRegistryRow[] = [
  ...(uiManifest.things as any[]).filter(row => row.payload?.kind === 'provider-icon'),
  ...AI_ICON_NAMES.map(name => ({kind: 'provider-icon', provider_slug: name, icon_id: `ai:${name}`, asset: {kind: 'bundled-svg', id: `ai:${name}`}})),
];
