import { isDeepStrictEqual } from 'node:util';

/** The layout (including Undo) may only open the parts and inputs this host allows. */
export function requireOfferedLayoutParts(layout, parts, { allowsInvocation } = {}) {
  const byId = new Map(parts.map(part => [part.id, part]));
  for (const snapshot of [layout, ...(layout.arrangementHistory?.entries ?? []).map(entry => entry.snapshot)]) {
    for (const tab of Object.values(snapshot.tabs)) {
      if (!tab.packageEntry && !tab.materialTarget && !tab.target) continue;
      const part = byId.get(tab.metadata?.placeable_surface_id);
      const input = tab.metadata?.surfaceInput;
      const usesCatalog = part
        && isDeepStrictEqual(tab.packageEntry, part.packageEntry)
        && (tab.target ?? null) === (part.target ?? null)
        && (tab.materialTarget ?? null) === (part.materialTarget ?? null)
        && (input === undefined || isDeepStrictEqual(input, part.surfaceInput ?? {}));
      if (usesCatalog || allowsInvocation?.(tab, parts) === true) continue;
      throw new TypeError(`Choose a part and input the app offers for tab "${tab.title}".`);
    }
  }
}
