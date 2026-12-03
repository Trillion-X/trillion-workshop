import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const books = new Map();
const fileOf = folder => join(folder, 'caller-read-budget.sqlite');
const validBytes = value => Number.isSafeInteger(value) && value >= 0;

function legacyDrainBytes(folder, caller) {
  try {
    const rows = JSON.parse(readFileSync(join(folder, 'spent-by-caller.json'), 'utf8'));
    return Object.hasOwn(rows, caller) && validBytes(rows[caller]) ? rows[caller] : 0;
  } catch (failure) {
    if (failure.code === 'ENOENT') return 0;
    throw failure;
  }
}

function budgetBook(folder) {
  if (books.has(folder)) return books.get(folder);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') ?? {};
  if (!DatabaseSync) throw new Error('This Node program cannot enforce a combined Files read budget.');
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(fileOf(folder));
  db.exec(`PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS callers (
      caller TEXT PRIMARY KEY, cap INTEGER, direct INTEGER NOT NULL, copies INTEGER NOT NULL
    ) STRICT`);
  books.set(folder, db);
  return db;
}

/** Claim the one preview drain. Hold the database's writer lock only while inspecting and writing the existing owner marker. */
export function claimPreviewDrain(folder) {
  const db = budgetBook(folder);
  const lock = join(folder, 'drain.lock');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (existsSync(lock)) {
      const pid = Number(readFileSync(lock, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          return { running: pid };
        } catch (failure) {
          if (failure.code !== 'ESRCH') throw failure;
        }
      }
      unlinkSync(lock);
    }
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
    return { release: () => unlinkSync(lock) };
  } finally {
    db.exec('ROLLBACK');
  }
}

export function callerReadBudget(folder, caller) {
  const row = existsSync(fileOf(folder)) && budgetBook(folder).prepare(
    'SELECT cap, direct, copies FROM callers WHERE caller = ?',
  ).get(caller);
  return row || { cap: null, direct: 0, copies: legacyDrainBytes(folder, caller) };
}

/** Reserve a caller's maximum before starting a source read. The same atomic update admits foreground ranges and the
 * detached preview drain. The settlement can return any bytes known not to have been requested. A crashed reader leaves
 * its reservation charged so it cannot spend the same release twice when restarted. Keep one caller label per release. */
export function reserveCallerRead(folder, caller, bytes, { cap = null, copy = false } = {}) {
  if (!(validBytes(bytes) && (cap === null || validBytes(cap)))) throw new TypeError('Files budgets count whole nonnegative bytes.');
  const db = budgetBook(folder);
  db.prepare(`INSERT INTO callers VALUES (?, ?, 0, ?) ON CONFLICT (caller) DO UPDATE SET
    cap = CASE WHEN excluded.cap IS NULL THEN cap WHEN cap IS NULL THEN excluded.cap ELSE min(cap, excluded.cap) END`
  ).run(caller, cap, legacyDrainBytes(folder, caller));
  const field = copy ? 'copies' : 'direct';
  const granted = db.prepare(`UPDATE callers SET ${field} = ${field} + ? WHERE caller = ?
    AND (cap IS NULL OR ? <= cap - direct - copies)`).run(bytes, caller, bytes).changes;
  if (!granted) return null;
  let open = true;
  return used => {
    if (!open) return;
    if (!validBytes(used) || used > bytes) throw new Error('Files read more bytes than its reservation.');
    db.prepare(`UPDATE callers SET ${field} = ${field} - ? WHERE caller = ?`).run(bytes - used, caller);
    open = false;
  };
}
