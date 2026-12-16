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
// Only installed owner declarations may name a grant source. A source can
// report its own rows, never a different owner's access or an audience.
export async function readOfferedAccess(rows: OfferedRow[], read: typeof fetch = fetch) {
  return readSurfaceAccess(rows.map(row => row.screen?.surface as Record<string, unknown> | undefined), read);
}

export async function readSurfaceAccess(surfaces: (Record<string, unknown> | undefined)[], read: typeof fetch = fetch) {
  const sources = new Map<string, Set<string>>();
  for (const surface of surfaces) {
    const path = surface?.access_source;
    const ref = surface?.required_access_ref;
    if (typeof path !== 'string' || !/^\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(path)
      || path.split('/').some(part => part === '.' || part === '..')
      || typeof ref !== 'string' || !ref || ref.startsWith('audience:')) continue;
    if (!sources.has(path)) sources.set(path, new Set());
    sources.get(path)!.add(ref);
  }
  // A source that answers 403 is signed in and refuses this person: its refs are kept in `refused` with the source's own
  // plain words, so an address naming one of its screens says so instead of drawing nothing.
  const refused: Refused[] = [];
  const access = await Promise.all([...sources].map(async ([path, allowed]) => {
    const response = await read(path, {mode:'same-origin', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(8000)});
    if (response.status === 403) {
      const said = await response.json().then((body: { error?: unknown }) => body?.error, () => null);
      refused.push({refs:[...allowed], words: typeof said === 'string' && said.trim() && said.length <= REFUSAL_MOST ? said.trim() : null});
      return [];
    }
    if ([401,404].includes(response.status)) return [];
    if (!response.ok) throw Error('Screen access could not load.');
    const answer = await response.json();
    if (!Array.isArray(answer?.access_refs)) throw Error('Invalid screen access response.');
    return answer.access_refs.filter((ref: unknown) => typeof ref === 'string' && allowed.has(ref)) as string[];
  }));
  return {access_refs:[...new Set(access.flat())], refused};
}

/** A source's refusal of this person: the refs it declares and its own words (null when it gave none a person can read). */
export type Refused = { refs: string[]; words: string | null };
const REFUSAL_MOST = 200;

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
