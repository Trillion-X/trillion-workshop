// tools/screens/show/owned-screen-links.ts
//
// The app's own screens open each other by their pages: a placeable-surface request for a screen the app shows alone
// (native-screen-program.json) opens that screen's page. A screen with a page of its own opens it; every guide row
// opens the one guide page with its row id (web/src/workspace/guide-page.json), so a guide screen needs no page of its
// own. Home, Find and the guide page install it from here.

import { PLACEABLE_SURFACE_MIME } from '../../ui/show/placeable-surface-intent/placeable-surface-intent';
import program from '../web/src/workspace/native-screen-program.json';
import guide from '../web/src/workspace/guide-page.json';

type Row = (typeof program.surfaces)[number];

function ownPage(row: Row): string | undefined {
  const page = (row as { page_address?: unknown }).page_address;
  if (typeof page !== 'string' || !/^\/pages\/tool:[a-z0-9][a-z0-9-]*\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.html$/.test(page)) return;
  return page;
}
const isGuide = (row: Row) => row.package_entry?.entry_name === guide.entry;

/** The guide page's address for a row, with the words of the request's own input the row does not already hold. */
function guidePage(row: Row, input: Record<string, unknown> = {}) {
  const held = (row.surface_input ?? {}) as Record<string, unknown>;
  const own = Object.entries(input).filter((entry): entry is [string, string] =>
    typeof entry[1] === 'string' && entry[0] !== guide.row && !Object.hasOwn(held, entry[0]));
  return `${guide.page}?${new URLSearchParams([[guide.row, row.id], ...own])}`;
}

export function installOwnedScreenLinks() {
  const visible = program.surfaces.filter(row => ownPage(row) || isGuide(row));
  window.addEventListener(PLACEABLE_SURFACE_MIME, event => {
    if (event.defaultPrevented) return;
    const request = (event as CustomEvent).detail;
    const row = visible.find(item => item.id === request?.id);
    if (!row) return;
    event.preventDefault();
    location.assign(ownPage(row) ?? guidePage(row, request?.surface_input));
  });
  return { [program.address_label]: visible };
}
