// tools/start-a-computer/do-work/contained-hold-proof.mjs
//
// The read-only gate used by the contained SSH worker before every command in a
// mutating phase. The database credential belongs only to this process. A caller's
// nonce or phase receipt is never proof by itself: one fresh, fixed query must find
// the canonical exclusive advisory lock and the exact computer row it protects.
//
// Non-Negotiable Invariants:
// - LOCK_CLASS and holderIn come from the unchanged canonical hold owner. The
//   coordinator adds holder_nonce to holdComputerRow's holder object; that owner
//   writes it to its own holding session's marker and keeps the actual lock alive.
// - One query observes both the current computer JSON and the currently granted
//   lock in this database, held by another backend. No SQL or relation name comes
//   from input. Shared locks, missing/ambiguous holders, a hidden/unmarked query,
//   another nonce, and another row identity all refuse the next SSH command.
// - The computer projection is exactly sqlRowStore.read's computer: _what, name,
//   address, os, arch, optional truthy libc, and parsed runs. The existing JSON
//   identity owner makes its canonical BLAKE3 identity; key order is immaterial.
// - When site_identity is supplied, the same query also proves the exact
//   sqlRowStore.read siteSetting string, or null when absent. It is hashed as a
//   string, never parsed or normalized, so a different rendering input cannot
//   borrow a matching computer identity. The site value is never returned.
// - A proof answers only while its caller's absolute deadline still stands and
//   lasts no longer than ten seconds. It is an observation, never a lease. The
//   worker must use a fresh native request key for every check and must not cache
//   this answer as permission for another command.
// - No row, holder marker, nonce, connection value or database diagnostic is
//   returned or attached to an error. The CLI owner mounts fd3, opens the existing
//   proxy-aware pg client with bounded statement/connection timeouts, and closes
//   that client on every outcome. This pure adapter receives only its query.
// - This observes the original hold; it never takes, extends, ends or reacquires
//   it. A loss after effects started retains the canonical uncertain-outcome path.
//   The observation is not atomic remote fencing against arbitrary owner writes.

import { timingSafeEqual } from 'node:crypto';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { LOCK_CLASS, holderIn } from './hold-a-computer-row.mjs';

export const HOLD_PROOF_MS = 10_000;
export const HOLDER_NONCE = /^[0-9a-f]{64}$/;
export const ROW_IDENTITY = /^1f:[0-9a-f]{64}$/;
const NAME = /^[a-zA-Z0-9_.:-]{1,128}$/;
const FIELDS = new Set(['computer', 'holder_nonce', 'row_identity', 'site_identity', 'credential_name', 'deadline_ms']);
const ROW_TEXT_BYTES = 4 * 1024 * 1024;

// The key pair is the canonical int4 hash pair exposed as unsigned OIDs. The
// current-database and exclusive-mode clauses prevent a similarly named lock in
// another database, or a shared advisory reader, from authorizing this writer.
export const HOLD_PROOF_SQL = `with held as (
  select a.pid, a.query
  from pg_catalog.pg_locks l
  join pg_catalog.pg_stat_activity a on a.pid = l.pid
  where l.locktype = 'advisory' and l.granted and l.mode = 'ExclusiveLock' and l.objsubid = 2
    and a.datname = pg_catalog.current_database() and l.database = a.datid
    and l.pid <> pg_catalog.pg_backend_pid()
    and l.classid::bigint = (pg_catalog.hashtext($1)::bigint & 4294967295)
    and l.objid::bigint = (pg_catalog.hashtext($2)::bigint & 4294967295)
)
select c.name, c.address, c.os, c.arch, c.libc, c.what_this_is,
  case when pg_catalog.octet_length(c.runs::text) <= 4194304 then c.runs::text else null end as runs,
  (select value::text from public.setting where name = 'site') as site,
  held.pid as holder_pid, held.query as holder_query
from public.computer c left join held on true where c.name = $2`;

const ERRORS = Object.freeze({
  input: ['computer_row_hold_input_refused', 'The computer-row hold check has invalid or unsupported input.'],
  expired: ['computer_row_hold_deadline', 'The computer-row hold check did not finish within its deadline.'],
  unavailable: ['computer_row_hold_unavailable', 'The live computer-row hold could not be read.'],
  mismatch: ['computer_row_hold_not_verified', 'The live computer-row hold and current row could not be verified.'],
});
function refused(kind) {
  const [code, message] = ERRORS[kind];
  return Object.assign(new Error(message), { code, safeMessage: message, exit: 3 });
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Identity of sqlRowStore.read's exact computer object, before or after its CAS. */
export const computerIdentity = computer => makeHashCodeHexFromJson(computer);

function checkedInput(input, started) {
  if (!object(input) || Object.keys(input).some(key => !FIELDS.has(key)) ||
      !['computer', 'credential_name', 'holder_nonce', 'row_identity'].every(key => typeof input[key] === 'string') ||
      !NAME.test(input.computer ?? '') || !NAME.test(input.credential_name ?? '') ||
      !HOLDER_NONCE.test(input.holder_nonce ?? '') || !ROW_IDENTITY.test(input.row_identity ?? '') ||
      (Object.hasOwn(input, 'site_identity') && (typeof input.site_identity !== 'string' || !ROW_IDENTITY.test(input.site_identity))) ||
      !Number.isSafeInteger(started) || !Number.isSafeInteger(input.deadline_ms)) throw refused('input');
  if (input.deadline_ms <= started) throw refused('expired');
  if (input.deadline_ms - started > HOLD_PROOF_MS) throw refused('input');
}

function computerOf(row, name) {
  if (!object(row) || row.name !== name || typeof row.address !== 'string' ||
      typeof row.os !== 'string' || typeof row.arch !== 'string' ||
      !(typeof row.what_this_is === 'string' || row.what_this_is === null) ||
      !(typeof row.libc === 'string' || row.libc === null) ||
      typeof row.runs !== 'string' || Buffer.byteLength(row.runs, 'utf8') > ROW_TEXT_BYTES) throw refused('mismatch');
  let runs;
  try { runs = JSON.parse(row.runs); } catch { throw refused('mismatch'); }
  if (!object(runs)) throw refused('mismatch');
  return { _what: row.what_this_is, name: row.name, address: row.address, os: row.os, arch: row.arch,
    ...(row.libc ? { libc: row.libc } : {}), runs };
}

/**
 * Verify the real current hold and row using a fixed pg-style query function.
 * Input contains a credential name solely to bind the outer mount; it is never
 * SQL and the query receives only the canonical lock class and computer name.
 */
export async function verifyHold(input, { query, now = Date.now } = {}) {
  const started = now();
  checkedInput(input, started);
  if (typeof query !== 'function') throw refused('input');
  // Copy the immutable request facts before awaiting external code. A mutated
  // input object may not change which proof this invocation is checking.
  const { computer, holder_nonce: nonce, row_identity: identity, site_identity: siteIdentity, deadline_ms: deadline } = input;
  let timer, elapsed = false, answer;
  try {
    answer = await Promise.race([
      Promise.resolve().then(() => query(HOLD_PROOF_SQL, [LOCK_CLASS, computer])),
      new Promise((_, reject) => {
        timer = setTimeout(() => { elapsed = true; reject(refused('expired')); }, deadline - started);
      }),
    ]);
  } catch {
    throw refused(elapsed ? 'expired' : 'unavailable');
  } finally {
    clearTimeout(timer);
  }
  const checked = now();
  if (!Number.isSafeInteger(checked) || checked < started || checked >= deadline) throw refused('expired');
  // Ambiguous rows refuse even if one of them has the requested nonce.
  if (!object(answer) || !Array.isArray(answer.rows) || answer.rows.length !== 1) throw refused('mismatch');
  const [row] = answer.rows;
  if (!object(row) || !Number.isSafeInteger(row.holder_pid) || row.holder_pid <= 0 ||
      typeof row.holder_query !== 'string') throw refused('mismatch');
  const holder = holderIn(row.holder_query);
  const observed = holder?.holder_nonce;
  if (typeof observed !== 'string' || !HOLDER_NONCE.test(observed) ||
      !timingSafeEqual(Buffer.from(observed, 'hex'), Buffer.from(nonce, 'hex'))) throw refused('mismatch');
  let observedIdentity;
  try { observedIdentity = computerIdentity(computerOf(row, computer)); } catch { throw refused('mismatch'); }
  if (observedIdentity !== identity) throw refused('mismatch');
  if (siteIdentity !== undefined) {
    const site = row.site ?? null;
    if (site !== null && (typeof site !== 'string' || Buffer.byteLength(site, 'utf8') > ROW_TEXT_BYTES)) throw refused('mismatch');
    if (makeHashCodeHexFromJson(site) !== siteIdentity) throw refused('mismatch');
  }
  // Parsing/hashing is bounded but still part of the deadline.
  const finished = now();
  if (!Number.isSafeInteger(finished) || finished < checked || finished >= deadline) throw refused('expired');
  return { held: true, row_matches: true, checked_at: new Date(finished).toISOString() };
}

/** Inspection has no exclusive hold. Prove its snapshot against the same canonical row before each read, never against caller hashes alone. */
export const SNAPSHOT_PROOF_SQL = `select c.name, c.address, c.os, c.arch, c.libc, c.what_this_is,
  case when pg_catalog.octet_length(c.runs::text) <= 4194304 then c.runs::text else null end as runs,
  (select value::text from public.setting where name = 'site') as site
from public.computer c where c.name = $1`;

export async function verifySnapshot(input, { query, now = Date.now } = {}) {
  const started = now(), fields = new Set(['operation', 'computer', 'row_identity', 'site_identity', 'credential_name', 'deadline_ms']);
  if (!object(input) || Object.keys(input).some(key => !fields.has(key)) || input.operation !== 'snapshot' ||
      typeof input.computer !== 'string' || !NAME.test(input.computer) || typeof input.credential_name !== 'string' || !NAME.test(input.credential_name) ||
      typeof input.row_identity !== 'string' || !ROW_IDENTITY.test(input.row_identity) ||
      typeof input.site_identity !== 'string' || !ROW_IDENTITY.test(input.site_identity) ||
      !Number.isSafeInteger(started) || !Number.isSafeInteger(input.deadline_ms) || typeof query !== 'function') throw refused('input');
  if (input.deadline_ms <= started) throw refused('expired');
  if (input.deadline_ms - started > HOLD_PROOF_MS) throw refused('input');
  const { computer, row_identity: identity, site_identity: siteIdentity, deadline_ms: deadline } = input;
  let timer, elapsed = false, answer;
  try {
    answer = await Promise.race([
      Promise.resolve().then(() => query(SNAPSHOT_PROOF_SQL, [computer])),
      new Promise((_, reject) => { timer = setTimeout(() => { elapsed = true; reject(refused('expired')); }, deadline - started); }),
    ]);
  } catch { throw refused(elapsed ? 'expired' : 'unavailable'); }
  finally { clearTimeout(timer); }
  const checked = now();
  if (!Number.isSafeInteger(checked) || checked < started || checked >= deadline) throw refused('expired');
  if (!object(answer) || !Array.isArray(answer.rows) || answer.rows.length !== 1) throw refused('mismatch');
  const [row] = answer.rows;
  let observedIdentity;
  try { observedIdentity = computerIdentity(computerOf(row, computer)); } catch { throw refused('mismatch'); }
  const site = row.site ?? null;
  if (observedIdentity !== identity || (site !== null && (typeof site !== 'string' || Buffer.byteLength(site, 'utf8') > ROW_TEXT_BYTES)) ||
      makeHashCodeHexFromJson(site) !== siteIdentity) throw refused('mismatch');
  const finished = now();
  if (!Number.isSafeInteger(finished) || finished < checked || finished >= deadline) throw refused('expired');
  return { read_only: true, row_matches: true, checked_at: new Date(finished).toISOString() };
}

