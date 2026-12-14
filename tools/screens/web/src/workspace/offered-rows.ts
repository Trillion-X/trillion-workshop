// src/workspace/offered-rows.ts
//
// PURPOSE
//   The screen rows tools offer in their part.json `offers`, as the page that offers them was given them (a page served
//   from files reads them when it is built: account-workspace.ts, scripts/build-workspace.mjs `offered-screen-rows`).
//   A tool's own screen (tool-screen.tsx) opens such a row from here: a screen a tool offers is not one of the account's
//   catalogue tools, so the account's door does not describe it. A page given none (the Mac release's page, whose
//   screen rows come with it) finds none here.

import { declaredSurfaceOffered } from '../../../../ui/show/placeable-surface-intent/placeable-surface-record.ts';

export type OfferedRow = { id: string; label?: string; description?: string; job?: string; screen?: { kind: string } & Record<string, unknown> };

type ModuleLoader = () => Promise<any>;
let access: readonly string[] | undefined;
let excluded = new Set<string>();
export function allowsDescriptor(row: OfferedRow): boolean {
  if (excluded.has(row.id)) return false;
  const surface = row.screen?.surface;
  return access === undefined || surface === undefined || (!!surface && typeof surface === 'object' &&
    declaredSurfaceOffered(surface as Record<string, unknown>, access));
}
let given = new Map<string, OfferedRow>();
let code = new Map<OfferedRow, ModuleLoader>();

/** The rows the page offers; mounted once at its entry. */
export function setOfferedRows(rows: OfferedRow[], modules: Record<string, ModuleLoader> = {}, held?: readonly string[]): void {
  const next = new Map<string, OfferedRow>();
  const loaders = new Map<OfferedRow, ModuleLoader>();
  for (const row of rows) {
    if (next.has(row.id)) throw Error('Duplicate screen offer ' + row.id);
    next.set(row.id, row);
    if (Object.hasOwn(modules, row.id)) loaders.set(row, modules[row.id]);
  }
  access = held;
  excluded = new Set();
  for (const row of rows) {
    if (allowsDescriptor(row)) continue;
    excluded.add(row.id);
    next.delete(row.id);
    loaders.delete(row);
  }
  given = next;
  code = loaders;
}

/** Only the exact supplied row can request the module it shipped with. */
export const offeredModule = (row: OfferedRow) => code.get(row);

export function offeredRow(id: string): OfferedRow | undefined { return given.get(id); }
