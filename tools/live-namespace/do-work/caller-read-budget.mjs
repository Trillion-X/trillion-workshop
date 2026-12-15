import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const books = new Map();
/** The folder of the caller book, and where the recordings asked for a copy they do not have yet are noted (wanted.jsonl) and the copies are made. */
export const proxyFolder = (environment = process.env) =>
  environment.FILES_PROXY_STATE || join(homedir(), '.local', 'state', 'live-namespace', 'proxies');
/** The allowance an internal program states when its own work has no byte limit (a stated cap still only lowers it). */
export const noLimitBytes = Number.MAX_SAFE_INTEGER;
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
  db.exec('PRAGMA busy_timeout = 3000');
  // Every stream on this computer reads and writes this one book. Write-ahead, a reader never waits on a writer (Dec 9 2026: in the
  // default rollback journal a stream's status read found the book locked past its busy wait while other streams wrote). The mode
  // is kept in the file, so it is switched once; while another stream holds the book open the switch waits for a later start.
  try { db.exec('PRAGMA journal_mode = WAL'); } catch (failure) { if (failure.errcode !== 5) throw failure; }
  db.exec(`CREATE TABLE IF NOT EXISTS callers (
      caller TEXT PRIMARY KEY, cap INTEGER, direct INTEGER NOT NULL, copies INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS releases (
      label TEXT PRIMARY KEY, cap_bytes INTEGER NOT NULL, lane TEXT NOT NULL, lead TEXT NOT NULL, released_at TEXT NOT NULL, run TEXT
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS release_is_not_changed BEFORE UPDATE ON releases
      BEGIN SELECT RAISE(ABORT, 'a release is written once and never re-opened'); END;
    CREATE TRIGGER IF NOT EXISTS release_is_not_removed BEFORE DELETE ON releases
      BEGIN SELECT RAISE(ABORT, 'a release is written once and never re-opened'); END`);
  // A book made before releases were bound to a run has no `run` column: those releases stay unbound.
  if (!db.prepare('PRAGMA table_info(releases)').all().some(column => column.name === 'run')) db.exec('ALTER TABLE releases ADD COLUMN run TEXT');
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

const refusal = (code, message) => Object.assign(new Error(code + ': ' + message), { code, permanent: true });

/** The release of a caller label: {label, cap_bytes, lane, lead, released_at} and, when it was released to one run, that `run`; or null
 * when no lead has released it. A release bound to a run has no byte limit (`noLimitBytes`), whatever a row written before that
 * rule recorded: a run's reads are never capped (grade_rule:a-ceiling-once-removed-is-structurally-blocked-from-returning). Dec 15
 * 2026, 4:09 PM CST: run 1797338226-78975553431000 failed at checks#version-preview with read_cap_reached after Workshop #1128 and
 * #1129 had removed the cap from the run's preview label, because its checks read under labels that still carried one. */
export function releaseOf(folder, label) {
  const row = existsSync(fileOf(folder)) && budgetBook(folder).prepare('SELECT * FROM releases WHERE label = ?').get(label);
  if (!row) return null;
  const { run, ...release } = row;
  return run === null ? release : { ...release, cap_bytes: noLimitBytes, run };
}

/** A lead releases one caller label: the most bytes it may read from Files, the lane it is for, and the lead who gave it (made_by).
 * With `run` the release is bound to that workflow run: the stream serves the label only to a request that names the run
 * (`caller_not_yours` to any other), and it has no byte limit, so no cap_bytes is read for it; with none it is the lane's, open to
 * whoever names the label, and cap_bytes is needed. Written once and never re-opened: a new allowance is a new label. A missing
 * field, or a label already released, is refused. */
export function releaseCaller(folder, release = {}) {
  const { label, lane, lead, run = null } = release;
  if (run !== null && (typeof run !== 'string' || run.trim() === '')) throw refusal('release_missing_field', 'run is a workflow run id when given');
  const capBytes = run === null ? release.cap_bytes : noLimitBytes;
  const word = value => typeof value === 'string' && value.trim() !== '';
  for (const [field, value] of Object.entries({ label, lane, lead })) {
    if (!word(value)) throw refusal('release_missing_field', field + ' is needed');
  }
  if (label.length > 80) throw refusal('release_missing_field', 'label is at most 80 characters');
  if (!validBytes(capBytes)) throw refusal('release_missing_field', 'cap_bytes is needed, whole nonnegative bytes');
  try {
    budgetBook(folder).prepare('INSERT INTO releases (label, cap_bytes, lane, lead, released_at, run) VALUES (?, ?, ?, ?, ?, ?)')
      .run(label, capBytes, lane, lead, new Date().toISOString(), run);
  } catch (failure) {
    if (/UNIQUE|PRIMARY/i.test(String(failure.message))) throw refusal('caller_already_released', 'the label ' + label + ' is released once; a new allowance is a new label');
    throw failure;
  }
  return releaseOf(folder, label);
}

/** A run's own release at its start: the label is `prefix-run` (a recipe step's `files_read` states the prefix), the lane is the
 * recipe, and the lead is the run's started_by (verified by the engine that started it). It is bound to that run: only a request
 * that names the run reads under the label, with no byte limit. Once per run: a restart is a new run with a new label, and a second
 * release of the label is refused. */
export function releaseForARun(folder, { prefix, run, recipe, started_by: startedBy } = {}) {
  for (const [field, value] of Object.entries({ prefix, run, recipe, started_by: startedBy })) {
    if (typeof value !== 'string' || value.trim() === '') throw refusal('release_missing_field', field + ' is needed');
  }
  return releaseCaller(folder, { label: prefix + '-' + run, lane: recipe, lead: startedBy, run });
}

/** What an internal program states where it starts its own caller label: the release when the label has none (a restart keeps
 * the one it has), and never a change to it. `lead` names the program that starts, `capBytes` is its allowance. */
export function releaseOnStart(folder, release) {
  return releaseOf(folder, release.label) ?? releaseCaller(folder, release);
}

export function callerReadBudget(folder, caller) {
  const row = existsSync(fileOf(folder)) && budgetBook(folder).prepare(
    'SELECT cap, direct, copies FROM callers WHERE caller = ?',
  ).get(caller);
  return row || { cap: null, direct: 0, copies: legacyDrainBytes(folder, caller) };
}

/** A cap states what may still be read, so it never reads below what was already spent: a cap lowered after spending leaves the label
 * with nothing more to read, and `cap` stays what the book can honour (lane-colour-grade showed 598 MB spent against 300 MB, Dec 4 2026).
 * Reserve a caller's maximum before starting a source read. The same atomic update admits foreground ranges and the
 * detached preview drain. The settlement can return any bytes known not to have been requested. A crashed reader leaves
 * its reservation charged so it cannot spend the same release twice when restarted. Keep one caller label per release. */
export function reserveCallerRead(folder, caller, bytes, { cap = null, copy = false } = {}) {
  if (!(validBytes(bytes) && (cap === null || validBytes(cap)))) throw new TypeError('Files budgets count whole nonnegative bytes.');
  const db = budgetBook(folder);
  // Before any byte: a label no lead has released reads nothing. A lane's release states the cap, and a stated cap only lowers it.
  // A run's release has no limit: no stated cap lowers it, and a cap a book kept for it before that rule is replaced.
  const release = releaseOf(folder, caller);
  if (!release) throw refusal('caller_not_released', 'no lead has released the caller ' + caller);
  if (release.run !== undefined) {
    db.prepare('INSERT INTO callers VALUES (?, ?, 0, ?) ON CONFLICT (caller) DO UPDATE SET cap = excluded.cap')
      .run(caller, noLimitBytes, legacyDrainBytes(folder, caller));
  } else {
    db.prepare(`INSERT INTO callers VALUES (?, ?, 0, ?) ON CONFLICT (caller) DO UPDATE SET
      cap = max(min(coalesce(cap, excluded.cap), excluded.cap), direct + copies)`
    ).run(caller, cap === null ? release.cap_bytes : Math.min(cap, release.cap_bytes), legacyDrainBytes(folder, caller));
  }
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

/** `node caller-read-budget.mjs release '{"label":..,"cap_bytes":..,"lane":..,"lead":..}' [proxy folder]` writes one lane release, and
 * with `"run"` one bound to that run (no limit; no cap_bytes is read); `release-run '{"prefix":..,"run":..,"recipe":..,"started_by":..}'`
 * writes a run's own at its start. */
const isProgram = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isProgram()) {
  const [verb, json, folder] = process.argv.slice(2);
  try {
    if (!['release', 'release-run'].includes(verb) || !json) {
      throw refusal('release_missing_field', 'usage: release \'{"label","cap_bytes","lane","lead"}\' | release-run \'{"prefix","run","cap_bytes","recipe","started_by"}\' [proxy folder]');
    }
    console.log(JSON.stringify((verb === 'release' ? releaseCaller : releaseForARun)(folder ?? proxyFolder(), JSON.parse(json))));
  } catch (failure) {
    console.error(JSON.stringify({ code: failure.code ?? 'release_refused', message: failure.message }));
    process.exitCode = 1;
  }
}
