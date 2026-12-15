// tools/screens/web/src/workspace/guide-page.ts
//
// PURPOSE
//   The page entry of every guide screen: /pages/tool:screens/guide.html?row=<row id> (words in guide-page.json). It
//   reads the offered row its address names from the rows this app's pages draw (native-screen-program.json) and
//   mounts the one guide renderer (guide-screens.tsx) with that row's input, so each guide offer is a row, never a page.
//
// NON-NEGOTIABLE INVARIANTS
//   1. No screen is named here: any row whose package entry is the guide opens, and a new guide screen is only its row.
//   2. Address words supply the screen's own input (a decision's `id`) except for fields fixed by its owner.
//   3. An address that names no guide row draws the shared empty state (tools/ui/show/screen-state), never a blank page.

import { mountScreenState, releaseScreenState } from '../../../../ui/show/screen-state';
import { mountGuideScreen } from './guide-screens';
import program from './native-screen-program.json';
import page from './guide-page.json';

type Row = { id: string; label?: string; surface_input?: Record<string, unknown>; package_entry?: { entry_name?: string } };

/** The guide row an address names, or none. */
export function guideRowOf(address: URLSearchParams): Row | undefined {
  const [id, duplicate] = address.getAll(page.row);
  if (!id || duplicate !== undefined) return;
  return (program.surfaces as Row[]).find(row => row.id === id && row.package_entry?.entry_name === page.entry);
}

export function mount(element: HTMLElement): () => void {
  const address = new URLSearchParams(location.search);
  const row = guideRowOf(address);
  if (!row) {
    mountScreenState(element, { status: 'empty', ...page.not_offered });
    return () => releaseScreenState(element);
  }
  if (row.label) document.title = row.label;
  const own = Object.fromEntries([...address].filter(([word]) => word !== page.row));
  return mountGuideScreen(element, { surfaceInput: { ...own, ...row.surface_input } });
}
