/**
 * live-namespace/do-work/local-identity-cache.mjs
 *
 * Purpose
 *   A folder on this computer that keeps what was read by an identity once, so a program that reads the same identity again
 *   does not cross the network again: the bytes of a kept file (`1f:...`, read through Files) and the rows of the history
 *   store's versions (their id is a hash of what they hold). One owner, so every reader of identities keeps and evicts the same
 *   way (Dec 9 2026: a merge of the Ethos forehand short spent 101 to 113 s of 156 to 230 s reading the same versions and files
 *   again; the three versions of one merge are 1.3 MB and crossed the network at about 0.1 MB a second).
 *
 * Invariants
 *   1. A key names its value for ever (an identity is a hash of what it names), so a value is never changed or expired by age:
 *      it is kept until the folder's byte budget needs its room.
 *   2. The folder and its byte budget are this computer's setting (identityCacheHere), rendered from the scratch-roots `caches`
 *      row; this file reads no DATA file and picks no folder. A cache with no folder is no cache: get answers null, put keeps
 *      nothing.
 *   3. A value is written whole (a temporary name, then a rename), so a reader never sees half of one; a file that cannot be
 *      read back as what was kept is a miss, never an error.
 *   4. Past the budget the least recently read values are removed first until the folder is at nine tenths of the budget.
 *
 * Use
 *   const cache = openIdentityCache({ dir, budgetBytes });   // or openIdentityCache(null) for no cache
 *   cache.get(key) -> Buffer | null;   cache.put(key, bytes);   cache.trim();   cache.stats() -> {hits, misses, kept}
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** The file name of a key: its characters made safe for a file name (an identity holds ":"). */
const nameOf = key => `${key.replace(/[^A-Za-z0-9._-]/g, '_')}`;

/**
 * This computer's cache: `identity_cache` {dir, budget_mb} in the run-sql tool's computer settings file (the one place a computer
 * keeps its settings, in the OS account's own home, never $HOME), rendered there from the work place's declared `caches` row with
 * sql_here.py --keep-settings, so no caller passes a folder or a budget and none can forget them. Null when this computer keeps
 * none (a program then keeps no cache); a file that names a malformed one is refused by name.
 */
export function identityCacheHere(home = userInfo().homedir) {
  const file = join(home, '.config', 'run-sql-in-my-database', 'settings.json');
  let kept;
  try { kept = JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`this computer's run-sql settings ${file} could not be read as JSON`);
  }
  const cache = kept?.identity_cache;
  if (cache === undefined) return null;
  if (!cache || typeof cache.dir !== 'string' || !isAbsolute(cache.dir) || !(typeof cache.budget_mb === 'number' && cache.budget_mb > 0)) {
    throw new Error(`this computer's run-sql settings (${file}) name a malformed identity_cache: {dir: an absolute folder, budget_mb: megabytes above zero}`);
  }
  return { dir: cache.dir, budgetBytes: Math.floor(cache.budget_mb * 1024 * 1024) };
}

export function openIdentityCache(options) {
  const counts = { hits: 0, misses: 0, kept: 0 };
  if (!options) return { get: () => null, put: () => {}, trim: () => {}, stats: () => ({ ...counts, dir: null }) };
  const { dir, budgetBytes } = options;
  mkdirSync(dir, { recursive: true });
  let total = null, sequence = 0;
  const listing = () => readdirSync(dir).filter(name => !name.endsWith('.part')).flatMap(name => {
    try { const info = statSync(join(dir, name)); return [{ name, size: info.size, at: info.mtimeMs }]; } catch { return []; }
  });
  const trim = () => {
    const files = listing();
    let size = files.reduce((sum, file) => sum + file.size, 0);
    if (size > budgetBytes) {
      for (const file of files.sort((a, b) => a.at - b.at)) {
        if (size <= budgetBytes * 0.9) break;
        rmSync(join(dir, file.name), { force: true });
        size -= file.size;
      }
    }
    total = size;
  };
  return {
    get(key) {
      const path = join(dir, nameOf(key));
      try {
        const bytes = readFileSync(path);
        try { const now = new Date(); utimesSync(path, now, now); } catch { /* a value another program just removed is still read */ }
        counts.hits += 1;
        return bytes;
      } catch {
        counts.misses += 1;
        return null;
      }
    },
    put(key, bytes) {
      const path = join(dir, nameOf(key));
      if (existsSync(path)) return;
      const part = `${path}.${process.pid}.${sequence += 1}.part`;
      try {
        writeFileSync(part, bytes);
        renameSync(part, path);
      } catch (error) {
        rmSync(part, { force: true });
        if (!existsSync(dir)) throw error;
        return;
      }
      counts.kept += 1;
      if (total === null) trim();
      else total += bytes.length;
      if (total > budgetBytes) trim();
    },
    trim,
    stats: () => ({ ...counts, dir }),
  };
}
