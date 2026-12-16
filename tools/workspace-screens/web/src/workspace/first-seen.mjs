// src/workspace/first-seen.mjs
//
// PURPOSE
//   Keeps the moment each sidebar row was first offered to this person (the `sidebar-seen` record) with one write per
//   row that is new to the record, never one per decision. The first time it is kept every row counts as long known; a
//   row that appears after that is seen from the moment it appears.
//
//   Why (Dec 16 2026, 1:49 AM CST, the signed-in Media screen in Arc): the page wrote the whole `sidebar-seen` record
//   again on every sidebar decision, about every 1.5 to 13 seconds while a screen was open, each time with every row at
//   0. The keeper read the record from the page's cache, which never held it, so every row always looked missing. Each
//   write held one of the two door slots Media's pictures and library reads wait for.
//
// NON-NEGOTIABLE INVARIANTS
//   1. What the record holds is read from its owner once (`readOwner`), never decided from a cache that may not hold it.
//   2. A write happens only for rows the record does not hold, through the owner's compare-and-retry update (`update`),
//      so rows kept from another device are never written over.
//   3. One keep at a time; a decision while one is running writes nothing (the next decision keeps what is still new).
//   4. A failed read or write keeps nothing as known, so the next decision tries again.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

const asRecord = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);

/**
 * @param {{ readOwner: () => Promise<{ found: boolean, value?: unknown }>, update: (transform: (current: unknown) => unknown) => Promise<unknown>, longKnown: number }} owner
 * @returns {(ids: readonly string[], now: number) => Promise<void>}
 */
export function firstSeenKeeper({ readOwner, update, longKnown }) {
  let known = null;
  let keeping = null;
  return function keep(ids, now) {
    if (known && ids.every(id => known.has(id))) return Promise.resolve();
    if (keeping) return keeping;
    keeping = (async () => {
      if (!known) {
        const held = await readOwner();
        known = new Set(Object.keys(asRecord(held.found ? held.value : null) ?? {}));
      }
      const missing = ids.filter(id => !known.has(id));
      if (!missing.length) return;
      const kept = asRecord(await update(current => {
        const seen = asRecord(current);
        const at = seen ? now : longKnown;
        return { ...(seen ?? {}), ...Object.fromEntries(missing.filter(id => !seen || !(id in seen)).map(id => [id, at])) };
      }));
      for (const id of Object.keys(kept ?? {})) known.add(id);
    })().catch(() => { known = null; }).finally(() => { keeping = null; });
    return keeping;
  };
}
