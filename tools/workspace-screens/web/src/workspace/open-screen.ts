// src/workspace/open-screen.ts
//
// PURPOSE
//   Opens another screen of this workspace (by its id, or by one of its addresses) the way the sidebar opens it (the arrangement answers the placeable-surface
//   event with the screen's row from surfaces.json), and names such an opening as a way forward a screen state offers.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A screen is named by its id in surfaces.json; nothing here lists screens.

import { useEffect, useMemo, useState } from 'react';
import { PLACEABLE_SURFACE_MIME } from '../../../../ui/show/placeable-surface-intent/placeable-surface-intent';
import { leafBeforeAndAfter } from '../../../../organize-the-sidebar/read-data/leaf-before-and-after.mjs';
import type { StateAction } from '../../../../ui/show/screen-state';
import { screenOfAddress } from '../../../../hand-off-jobs-between-agents/src/workspace/addresses.mjs';
import { answerTarget, readInputValue, useBitfieldData } from '../../../../records-door/show/records';
import type { Mount } from '../../../../organize-the-sidebar/show/workspace/lazy-screen';
import { activeRecordsSource } from '../../../../records-door/show/records-source';
import { sidebarListsShown, type ScreenRow, type SidebarListShown, type SidebarListsData } from '../../../../organize-the-sidebar/show/workspace/sidebar-lists';
import surfaces from '../../../../keep-and-wake-ai-sessions-on-this-computer/src/workspace/screens.mjs';

/** One screen this person is offered, as its row reads (src/workspace/screens.mjs `surfaceOfScreenTool`). */
export type OfferedScreen = {
  id: string; label?: string; description?: string; icon?: string; listed?: boolean; sidebar_collection?: string;
  surface_input?: Record<string, unknown>; package_entry?: { package_name: string; entry_name: string };
  /** How the screen sits as a piece of a board of placed screens (a Home piece): `group` it is offered under there,
   *  whether the board frames it (`frame`, false for a screen that draws its own card) and the width it starts at. */
  [field: string]: unknown;
};

let SCREEN_LIST = { input: 'placeable-surface-list-by-address-label', params: { addressLabel: surfaces.address_label } };
let mountOfferedScreen: (row: OfferedScreen) => Mount | undefined = () => undefined;

/** The host supplies how an offered screen opens in this document. */
export function setScreenMountLookup(find: (row: OfferedScreen) => Mount | undefined): void {
  mountOfferedScreen = find;
}

export function screenMountFor(row: OfferedScreen): Mount | undefined {
  return mountOfferedScreen(row);
}
// The records label holding the lists the page's sidebar draws its screens in (sidebar-lists.ts `sidebar_collections`).
let SCREEN_LISTS: string | null = null;

/** A page whose screens are another list's rows (a site's members page: `placeable-surface-list::<placement>`) names it
 *  here once, before anything opens, so a screen made of screens finds its pieces among that page's own rows. `listsLabel`
 *  is the records label holding the lists its sidebar draws them in, so a screen can name the screens before and after it
 *  (screensBeforeAndAfter). */
export function offerScreensFrom(addressLabel: string, listsLabel?: string): void {
  SCREEN_LIST = { input: 'placeable-surface-list-by-address-label', params: { addressLabel } };
  SCREEN_LISTS = listsLabel ?? null;
}
// A list's rows arrive as the rows themselves or as catalog entries ({ record, payload }); either is the same screen.
const offeredFrom = (rows: unknown) => (Array.isArray(rows) && rows.length
  ? rows.map(row => (row && typeof row === 'object' && !('id' in row) && 'payload' in row ? (row as { payload: unknown }).payload : row))
  : surfaces.surfaces) as OfferedScreen[];

/** The screens this person is offered (the app's rows and every tool's own screen row), as the sidebar holds them; the
 *  app's rows alone before the workspace has started. */
export const offeredScreens = (): OfferedScreen[] => offeredFrom(readInputValue<unknown[]>(SCREEN_LIST));

/** The same list, read again in a React screen whenever it changes (a tool's screen added on another device). */
export function useOfferedScreens(): OfferedScreen[] {
  const rows = useBitfieldData<unknown[]>(SCREEN_LIST);
  return useMemo(() => offeredFrom(rows), [rows]);
}
const offered = offeredScreens;

type Surface = { id: string; package_entry?: { package_name?: string; entry_name?: string }; surface_input?: Record<string, unknown> };
/** The screen a pane holds: the offered screen with its entry whose own input the pane's input matches. */
export function surfaceOf(offered: Surface[], entry: string, input: Record<string, unknown>): string | null {
  // A screen's input values may be objects (an arrangement), handed over as copies, so they compare by what they hold;
  // when several rows share an entry, the one whose input says most about this one is it.
  const held = (value: unknown): unknown => (Array.isArray(value) ? value.map(held)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, held((value as Record<string, unknown>)[key])]))
    : value);
  const same = (left: unknown, right: unknown) => left === right || JSON.stringify(held(left)) === JSON.stringify(held(right));
  // A page whose screens come from several packages keys a screen by `<package>/<entry>` (a site's members page); one
  // app's own screens by the entry alone.
  const entryOf = (surface: Surface) => [surface.package_entry?.entry_name, `${surface.package_entry?.package_name}/${surface.package_entry?.entry_name}`];
  const matches = offered.filter(surface => entryOf(surface).includes(entry)
    && Object.entries(surface.surface_input ?? {}).every(([key, value]) => same(input[key], value)));
  const size = (surface: Surface) => Object.keys(surface.surface_input ?? {}).length;
  return matches.reduce<Surface | null>((best, surface) => (!best || size(surface) > size(best) ? surface : best), null)?.id ?? null;
}

/** The screens around one screen: the one before it and the one after it, each null when there is none. */
export type ScreensAround = { before: OfferedScreen | null; after: OfferedScreen | null };
const NOTHING_AROUND: ScreensAround = { before: null, after: null };

/** A list the sidebar draws holds its rows, then the lists inside it; a row is a leaf. */
const listChildren = (node: SidebarListShown | { id: string }) => ('items' in node ? [...node.items, ...node.collections] : undefined);

/**
 * The screens before and after screen `id` in the sidebar's own order, at any depth (organize-the-sidebar
 * leaf-before-and-after): after a course's last lesson comes the next course's first, inside the top-level list that holds
 * it. Nothing around it when the page named no lists (offerScreensFrom) or the screen is in none.
 */
export async function screensBeforeAndAfter(id: string): Promise<ScreensAround> {
  if (!SCREEN_LISTS) return NOTHING_AROUND;
  const read = await activeRecordsSource().read([SCREEN_LISTS]);
  const data = read.records?.[SCREEN_LISTS] as SidebarListsData | undefined;
  if (!Array.isArray(data?.sidebar_collections)) return NOTHING_AROUND;
  const rows = offered();
  const lists = sidebarListsShown(rows as ScreenRow[], { ...data, sidebar_content_host_by_section_id: data.sidebar_content_host_by_section_id ?? {} }, 'sidebar');
  const around = leafBeforeAndAfter(lists, id, { childrenOf: listChildren, idOf: (node: { id: string }) => node.id });
  const rowOf = (leaf: { id: string } | null) => (leaf ? rows.find(row => row.id === leaf.id) ?? null : null);
  return { before: rowOf(around.before), after: rowOf(around.after) };
}

/** The screens before and after the screen a pane holds, read again when the offered screens change. `entry` is the
 *  screen module's key and `input` its input, the pair the pane mounted it with (surfaceOf names its row). */
export function useScreensAround(entry: string, input: Record<string, unknown>): ScreensAround {
  const rows = useOfferedScreens();
  const id = useMemo(() => surfaceOf(rows as Surface[], entry, input), [rows, entry, input]);
  const [around, setAround] = useState<ScreensAround>(NOTHING_AROUND);
  useEffect(() => {
    let gone = false;
    setAround(NOTHING_AROUND);
    if (id) void screensBeforeAndAfter(id).then(found => { if (!gone) setAround(found); }, () => {});
    return () => { gone = true; };
  }, [id, rows]);
  return around;
}

/** The target a DATA-described effect opens a screen through (a tour button's `perform`: `{ target: OPEN_SCREEN_TARGET,
 *  operation: 'open', params: { id, input, title } }`), so a button that opens a list is DATA, never a new control. */
export const OPEN_SCREEN_TARGET = 'workspace.open-screen';
answerTarget(OPEN_SCREEN_TARGET, payload => {
  const { id, input, title } = (payload ?? {}) as { id?: unknown; input?: unknown; title?: unknown };
  if (typeof id !== 'string' || !offered().some(item => item.id === id)) return { opened: false };
  openScreenOn(id, input && typeof input === 'object' ? input as Record<string, unknown> : {}, typeof title === 'string' ? title : undefined);
  return { opened: true };
});

/** Opens the screen `id` in the arrangement. */
export function openScreen(id: string): void {
  window.dispatchEvent(new CustomEvent(PLACEABLE_SURFACE_MIME, { cancelable: true, detail: { id } }));
}

/** The request that opens one stored file in its own tab (file-screen.tsx): `id` is its identity (or its path), with
 *  the name (a path or a file name) and media type the opener already knows, so the tab names the file and starts
 *  showing it before any read, and keeps its name when the person's files hold it under none. */
export function fileTab({ id, name, type, at, transcriptFileId, recordingOwner }: { id: string; name?: string | null; type?: string | null; at?: number; transcriptFileId?: string | null; recordingOwner?: { part: string; recorded_file_id: string; recorded_at?: string } }) {
  return {
    id: 'trillion.file',
    ...(name ? { title: name.slice(name.lastIndexOf('/') + 1) } : {}),
    // The file itself, so a place that takes files (a message box) attaches it when the tab is dragged onto it.
    file: { id, ...(name ? { name } : {}), ...(type ? { type } : {}) },
    surfaceInput: { id, ...(name ? { name } : {}), ...(type ? { type } : {}), ...(at && at > 0 ? { at } : {}), ...(transcriptFileId ? { transcriptFileId } : {}), ...(recordingOwner ? { recordingOwner } : {}) },
  };
}

/** Opens one stored file in its own tab (fileTab). */
export function openFile(file: Parameters<typeof fileTab>[0]): void {
  window.dispatchEvent(new CustomEvent(PLACEABLE_SURFACE_MIME, { cancelable: true, detail: fileTab(file) }));
}

/** Opens the screen `id` on one item: `input` is added to the screen's own input, and `title` names its tab. Any screen
 *  this person is offered opens so, a tool's own screen too (its row's id is the tool's id). */
export function openScreenOn(id: string, input: Record<string, unknown>, title?: string): void {
  const surface = offered().find(item => item.id === id);
  if (!surface) return;
  window.dispatchEvent(new CustomEvent(PLACEABLE_SURFACE_MIME, { cancelable: true, detail: { ...surface, ...(title ? { title } : {}), surfaceInput: { ...surface.surface_input, ...input } } }));
}

/**
 * Opens the screen an address of this workspace names (`/decisions/<id>` opens that decision in its tab), as the sidebar
 * would; answers false, opening nothing, when the address is no screen of the workspace. `openPlacement` (a layer and
 * size) opens it as a window over the work instead of a tab.
 */
export function openAddress(address: string, openPlacement?: Record<string, unknown>): boolean {
  const url = new URL(address, location.origin);
  if (url.origin !== location.origin) return false;
  const routed = screenOfAddress(offered(), url.pathname, url.search) as { row: { id: string; surface_input?: Record<string, unknown> }; input: Record<string, string> | null } | null;
  if (!routed) return false;
  if (openPlacement) {
    // Asked for as a window over the work (a notification's Open): the arrangement places it in its overlay layer.
    window.dispatchEvent(new CustomEvent(PLACEABLE_SURFACE_MIME, { cancelable: true, detail: { ...routed.row, openPlacement, ...(routed.input ? { surfaceInput: { ...routed.row.surface_input, ...routed.input } } : {}) } }));
    return true;
  }
  if (routed.input) openScreenOn(routed.row.id, routed.input);
  else openScreen(routed.row.id);
  return true;
}

/** A way forward that opens the screen `id`: "Open Files". */
export const goTo = (label: string, id: string): StateAction => ({ label, run: () => openScreen(id) });
