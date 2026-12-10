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
 *   2. The folder is the one the caller declares (the scratch-roots caches row) and its byte budget is a number the caller
 *      gives; this file reads no DATA file and picks no folder. A cache with no folder is no cache: get answers null, put keeps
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
import { join } from 'node:path';

/** The file name of a key: its characters made safe for a file name (an identity holds ":"). */
const nameOf = key => `${key.replace(/[^A-Za-z0-9._-]/g, '_')}`;

/** What a program is given on its command line to open the cache: `--cache DIR --budget-mb N`; both or neither. */
export function cacheFromArguments(argv) {
  const at = flag => { const k = argv.indexOf(flag); return k < 0 ? null : argv[k + 1] ?? ''; };
  const dir = at('--cache'), budget = at('--budget-mb');
  if (dir === null && budget === null) return null;
  const megabytes = Number(budget);
  if (!dir || !dir.startsWith('/') || !Number.isFinite(megabytes) || megabytes <= 0) {
    throw new Error('--cache DIR (an absolute folder) and --budget-mb N (megabytes, above zero) go together.');
  }
  return { dir, budgetBytes: Math.floor(megabytes * 1024 * 1024) };
}

/** The arguments that hand a cache to a program started by this one (cacheFromArguments reads them back). */
export const argumentsOfCache = options => (options ? ['--cache', options.dir, '--budget-mb', String(options.budgetBytes / (1024 * 1024))] : []);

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
