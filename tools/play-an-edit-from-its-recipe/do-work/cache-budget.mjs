/**
 * file: tools/play-an-edit-from-its-recipe/do-work/cache-budget.mjs
 *
 * PURPOSE: Keeps the player's cache folder inside a byte budget. Everything in the cache can be made again from the recipe (a
 * segment, a sound, a joined preview, a caption proxy, a small file read from Files by its identity), so the folder is a cache
 * and never a store: when it is over its budget the least recently played files go first, and a file a page is playing right
 * now is never taken. The budget is declared as DATA by the work place that holds the cache (scratch-roots.json, the
 * `caches` row of the video-editing root) and handed to the player as `--budget-mb`; this module reads no DATA file itself.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. Only files under the cache folder are ever removed, and only by this program (the cache's owner).
 * 2. A path named in `protect` (the preview a page plays, the layer files it draws) is not removed, so playback never loses a
 *    file under it; if the protected files alone are over the budget the budget is reported as not met, never forced.
 * 3. Recency is a file's modified time, set to now by `touchPlayed` whenever a head is loaded or played.
 */
import { existsSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

/** Every file under `folder` with its size, its recency and its device and inode (a hard link counts once). */
export function cacheFiles(folder) {
  const found = [];
  const seen = new Set();
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat || !stat.isFile()) continue;
      const twin = `${stat.dev}:${stat.ino}`;
      // A hard link shares the bytes of its other names: its size is counted once, and removing one name frees nothing.
      found.push({ path, bytes: seen.has(twin) ? 0 : stat.size, links: stat.nlink, modified: stat.mtimeMs });
      seen.add(twin);
    }
  };
  if (existsSync(folder)) walk(folder);
  return found;
}

/** Set the recency of `paths` to now: they were just played. */
export function touchPlayed(paths, now = Date.now()) {
  const when = new Date(now);
  for (const path of paths) { try { utimesSync(path, when, when); } catch { /* a file that is gone needs no recency */ } }
}

/**
 * Remove the least recently played files until the folder is within `budgetBytes`. `protect` is a set of paths never removed.
 * Answers {budget, before, after, met, evicted: [{path, bytes}]}.
 */
export function evictToBudget({ folder, budgetBytes, protect = new Set(), remove = rmSync }) {
  if (!Number.isFinite(budgetBytes) || budgetBytes < 0) throw new Error('The cache budget is a number of bytes, 0 or more.');
  const files = cacheFiles(folder);
  const before = files.reduce((sum, file) => sum + file.bytes, 0);
  let total = before;
  const evicted = [];
  // A file with another name (a grade table a head links to) frees nothing when one name goes, so it is not a candidate.
  for (const file of files.filter(item => !protect.has(item.path) && item.links <= 1).sort((a, b) => a.modified - b.modified)) {
    if (total <= budgetBytes) break;
    remove(file.path, { force: true });
    total -= file.bytes;
    evicted.push({ path: file.path, bytes: file.bytes });
  }
  return { budget: budgetBytes, before, after: total, met: total <= budgetBytes, evicted };
}
