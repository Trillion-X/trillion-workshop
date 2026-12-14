// src/workspace/offered-screens.ts
//
// PURPOSE
//   Which screens this person is offered and the records every screen reads from the start, worked out the same way
//   wherever Trillion's screens are drawn: the signed-in page (main.tsx) and the screen view an AI app draws
//   (screen-view.tsx).
//
// NON-NEGOTIABLE INVARIANTS
//   1. A screen whose row names an `audience` appears only to a viewer holding it, including a tool's replacement row
//      and navigation rows derived from an audience-limited screen. Access is checked on the final combined offer.
//   2. A tool screen that replaces one of the app's screens carries that screen's id, so it takes its place in the order.
//   3. The app's DATA comes first (its screens, its looks, the look a new account starts with), then the person's own
//      records, so a saved look or arrangement wins over the start.
//   4. The looks are their own content-named file, not part of the script every screen pays before it runs: it is asked
//      for the moment this module runs, so it arrives while the page reads the person's records, and the records every
//      screen reads start only once it is here (no screen ever paints without its look).

import { startRecords } from '../../../../records-door/show/records';
import surfaces from '../../../../keep-and-wake-ai-sessions-on-this-computer/src/workspace/screens.mjs';
import { declaredSurfaceOffered } from '../../../../ui/show/placeable-surface-intent/placeable-surface-record.ts';
import { oneRowPerId } from './one-row-per-id.mjs';
import { pursuitNavigationRows } from '../../../../keep-goals-and-focus/web/src/workspace/pursuit-navigation-rows.mjs';
import { conversationNavigationRows } from '../../../../messages-screen/web/src/workspace/conversation-navigation-rows.mjs';
import { partsOf } from '../../../../keep-goals-and-focus/web/src/workspace/pursuit-parts';
import { focusNow } from '../../../../keep-goals-and-focus/web/src/workspace/scope-focus';

export type ScreenRow = Record<string, unknown> & { id: string };

/** The app's screens this viewer may see, then each tool's own screen, then a row per pursuit (and under the pursuit the
 *  focus names, the screens that belong in it, pursuit-parts.ts) and per conversation, one row per id. A screen that
 *  belongs in a pursuit is not a row of its own: it shows under its pursuit only. `conversations` is
 *  /work/api/messages/threads' answer; when it has not been read, only the conversation every AI reads (All your AIs)
 *  has a row. */
export function offeredScreens(viewer: { access_refs: string[] }, toolScreens: ScreenRow[], pursuits: Record<string, unknown>[] = [], conversations: Record<string, unknown>[] = []): ScreenRow[] {
  const available = oneRowPerId([...surfaces.surfaces, ...toolScreens]).filter(row => declaredSurfaceOffered(row, viewer.access_refs));
  const inPursuit = available.filter(screen => screen.in_pursuit === true);
  return oneRowPerId([
    ...available.filter(screen => screen.in_pursuit !== true),
    ...pursuitNavigationRows(pursuits, available, pursuit => partsOf(pursuit, inPursuit, focusNow())),
    ...conversationNavigationRows(conversations, available),
  ]).filter(surface => declaredSurfaceOffered(surface, viewer.access_refs));
}

const looksRead = import('../../../../choose-and-publish-screen-looks/src/workspace/looks.json').then(module => module.default);

/** Starts the records every screen reads: the offered screens, the looks, then the person's saved records. */
export async function startScreenRecords(offered: ScreenRow[], saved: Record<string, unknown>): Promise<void> {
  const looks = await looksRead;
  startRecords({
    [surfaces.address_label]: offered,
    'package::screen-look::published-records': looks.themes,
    'screen-look': [{ name: looks.start_with }],
  }, saved);
}
