// harness/ai-auth.mjs
//
// Purpose
//   The logins one AI run uses on this computer, as take-open-work.json `ai_auth` names them for that AI: a pool of
//   Claude subscription tokens (one token per run, the first free one) or a pool of Codex logins (`codex_logins`, the
//   first free one; its own private CODEX_HOME for the run, written back to the vault under its own name when the run
//   refreshed it). `codex_login` names a single login. Every login is one lock: a login is used by one
//   run at a time, so two runs never refresh the same single-use token. An AI with no `ai_auth` row uses its own
//   sign-in and nothing here runs.
//   A login that reached its usage limit rests on its own (take-open-work.mjs keeps the rest under the login's name), so a
//   run takes the first login of the pool that is neither held by another run nor resting; a login with no rest kept is
//   untested, never full, and is used. Another login of the same AI still runs while one rests.
//
// Non-negotiable invariants
//   1. A value leaves the vault only into the run's environment (a token) or the run's private folder (Codex's auth.json,
//      mode 0600 in a 0700 folder), and that folder is removed when the run ends.
//   2. A refreshed Codex login is written back to the vault before its lock is released; if the write fails the lock and
//      the folder stay for the existing pass to recover, so the new token is never lost.
//   3. Nothing here reads a computer name: the names and the vault command come from the computer's config.
//   4. The OS serializes each login's owner changes and writeback. A live worker is never displaced by age, and a
//      failed writeback remains recoverable by the existing pass before that same login can be used again.
import { chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { readVaultValue, writeVaultValue } from './vault-value.mjs';
import { symlinkSync } from 'node:fs';
import { homedir } from 'node:os';

const lockName = name => name.replace(/[^A-Za-z0-9_-]/g, '_');
const PROTOCOL = 'ai-login-use-v1';
const living = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};
const syncFolder = path => { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } };
const require = createRequire(import.meta.url);
let flockSync;

// The owner JSON is replaced during settlement, so it cannot itself be the mutex inode. Keep one separate guard
// file for each login and never unlink or replace it. The OS releases its lock when this process exits, even if it
// dies during vault writeback. No timestamp permits another coordinator to enter a live settlement.
function withOwnerGuard(folder, login, operation) {
  flockSync ??= require('fs-ext').flockSync;
  const guards = join(folder, 'auth-guards');
  mkdirSync(guards, { recursive: true, mode: 0o700 });
  const parent = lstatSync(guards);
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('The login guard folder is not an ordinary folder.');
  const fd = openSync(join(guards, lockName(login)), constants.O_CREAT | constants.O_RDWR
    | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('The login guard is not an ordinary file.');
    flockSync(fd, 'exnb');
    return operation();
  } finally { closeSync(fd); }
}

const guardBusy = error => ['EAGAIN', 'EWOULDBLOCK'].includes(error?.code);

// Publish a complete owner atomically at the existing login-lock path. A legacy directory is deliberately held:
// its age proves neither worker exit nor successful refresh writeback. No wall-clock age grants a second login.
function keepOwner(path, value, exclusive = false) {
  const stage = `${path}.${process.pid}.${randomUUID()}.pending`;
  const fd = openSync(stage, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  try {
    if (exclusive) linkSync(stage, path); else renameSync(stage, path);
    syncFolder(join(path, '..'));
    return true;
  } catch (error) { if (exclusive && error.code === 'EEXIST') return false; throw error; }
  finally { rmSync(stage, { force: true }); }
}

function readOwner(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) return null;
    const owner = JSON.parse(readFileSync(path, 'utf8'));
    return owner?.protocol === PROTOCOL && typeof owner.run_id === 'string'
      && /^[A-Za-z0-9_-]+$/.test(owner.run_id) && typeof owner.login === 'string'
      && ['codex', 'claude'].includes(owner.kind) ? owner : null;
  } catch { return null; }
}

function requireOwner(path, owner) {
  const current = readOwner(path);
  if (!current || current.run_id !== owner.run_id || current.login !== owner.login)
    throw new Error('The original login owner changed; its use cannot be released.');
  return current;
}

function completeOwner(folder, path, owner, vault) {
  return withOwnerGuard(folder, owner.login, () => completeOwnedLogin(folder, path, owner, vault));
}

function completeOwnedLogin(folder, path, owner, vault) {
  owner = requireOwner(path, owner);
  if (living(owner.worker_pid)) throw new Error('The original login worker is still alive.');
  if (owner.kind === 'codex' && owner.ready && !owner.settled) {
    const home = join(folder, 'codex-homes', owner.run_id), file = join(home, 'auth.json');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The original login writeback is not an ordinary file.');
    // The same bytes can be put again after a lost reply. Do not remove the retained refresh before success.
    if (makeHashCodeHexFromBytes(readFileSync(file)) !== owner.before_identity) writeVaultValue(vault, owner.login, file);
  }
  owner = { ...requireOwner(path, owner), settled: true };
  keepOwner(path, owner);
  if (owner.kind === 'codex') rmSync(join(folder, 'codex-homes', owner.run_id), { recursive: true, force: true });
  requireOwner(path, owner);
  rmSync(path);
  syncFolder(join(path, '..'));
}

/** Finish abandoned login uses in the existing pass. A live worker wins over coordinator disappearance and
 * old timestamps; a refreshed login remains held until writeback succeeds. This never selects another account. */
export function recoverAiAuth({ folder, vault, records = [], log = () => {} }) {
  const locks = join(folder, 'auth-locks');
  let names;
  try { names = readdirSync(locks); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const recovered = [];
  for (const name of names) {
    const path = join(locks, name), owner = readOwner(path);
    if (!owner || name !== lockName(owner.login)) continue;
    const record = records.find(row => row.auth_use?.run_id === owner.run_id && row.auth_use?.login === owner.login);
    if (living(owner.worker_pid) || living(record?.pid)) continue;
    // A live coordinator may still be between taking the login and launching its worker. Its actual ended receipt
    // is permission to finish; age or a busy account is not. With a missing coordinator, no unrecorded gate can exec.
    if (!owner.worker_pid && living(owner.coordinator_pid) && !record?.ended_at) continue;
    try { completeOwner(folder, path, owner, vault); recovered.push(owner.run_id); }
    catch { log({ did: 'login writeback awaits recovery', login: owner.login, run_id: owner.run_id }); }
  }
  for (const record of records) {
    const use = record.auth_use;
    if (record.ended_at && use?.protocol === PROTOCOL && typeof use.login === 'string'
      && !existsSync(join(locks, lockName(use.login)))) recovered.push(use.run_id);
  }
  return [...new Set(recovered)];
}

/** The names of the logins an AI's `ai_auth` row pools, in the order they are tried (empty for an AI on its own sign-in). */
export function loginsOf(auth) {
  if (Array.isArray(auth?.claude_token_names)) return auth.claude_token_names;
  if (Array.isArray(auth?.codex_logins)) return auth.codex_logins;
  return typeof auth?.codex_login === 'string' ? [auth.codex_login] : [];
}

/** The logins of the pool that rest at `now` (`resting`: { login: until ISO }), with the earliest reset among them. */
export function restingLogins(auth, resting = {}, now = new Date().toISOString()) {
  const logins = loginsOf(auth);
  const rest = logins.filter(name => resting?.[name] > now);
  return { logins, resting: rest, all: logins.length > 0 && rest.length === logins.length, earliest: rest.map(name => resting[name]).sort()[0] ?? null };
}

/**
 * The logins for one run of the AI `auth` describes (its `ai_auth` row). Answers { env, done, login } where env joins the
 * run's environment, done() ends the run's use of the logins (writes a refreshed login back, removes the run's folder,
 * releases the lock) and login names the login taken (null on the AI's own sign-in). A login resting at `now` is passed
 * over. Answers null when every login the AI may use is resting or in use by another run. Throws when the vault does not
 * answer; nothing is taken then.
 */
export function acquireAiAuth(auth, { folder, runId, vault, resting = {}, now = new Date().toISOString() }) {
  if (!auth) return { env: {}, done() {}, login: null };
  if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error('A login use needs its exact safe run identity.');
  const locks = join(folder, 'auth-locks');
  mkdirSync(locks, { recursive: true });
  const awake = name => !(resting?.[name] > now);
  const take = (name, kind) => {
    const path = join(locks, lockName(name));
    const owner = { protocol: PROTOCOL, run_id: runId, login: name, kind, coordinator_pid: process.pid, worker_pid: null, ready: false };
    try { return withOwnerGuard(folder, name, () => keepOwner(path, owner, true) ? { path, owner } : null); }
    catch (error) { if (guardBusy(error)) return null; throw error; }
  };
  const update = (held, fields) => withOwnerGuard(folder, held.owner.login, () => {
    const current = requireOwner(held.path, held.owner);
    if (fields.worker_pid && current.worker_pid && current.worker_pid !== fields.worker_pid)
      throw new Error('The login already belongs to another worker.');
    keepOwner(held.path, { ...current, ...fields });
  });
  const use = (held, env) => ({
    env, login: held.owner.login,
    receipt: { protocol: PROTOCOL, run_id: runId, login: held.owner.login },
    started(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('The login worker has no actual process identity.');
      update(held, { worker_pid: pid });
    },
    done() { completeOwner(folder, held.path, held.owner, vault); },
  });
  if (Array.isArray(auth.claude_token_names)) {
    for (const name of auth.claude_token_names.filter(awake)) {
      const held = take(name, 'claude');
      if (!held) continue;
      let token;
      try { token = readVaultValue(vault, name).trim(); } catch (error) { completeOwner(folder, held.path, held.owner, vault); throw error; }
      update(held, { ready: true });
      return use(held, { [auth.claude_env ?? 'CLAUDE_CODE_OAUTH_TOKEN']: token });
    }
    return null;
  }
  const logins = loginsOf(auth);
  if (logins.length) {
    // The first login no other run holds and none rests: one login per run, and a refreshed login goes back under its own name.
    let held;
    for (const login of logins.filter(awake)) { held = take(login, 'codex'); if (held) break; }
    if (!held) return null;
    const name = held.owner.login;
    const home = join(folder, 'codex-homes', runId);
    const file = join(home, 'auth.json');
    let before;
    try {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      chmodSync(home, 0o700);
      // The run's chats outlive the run (its login does not): `chats_folder` is where this AI keeps them, and the private
      // home's `sessions` is a link to it, so a later turn finds the chat and resumes it. Without it every Codex chat was
      // removed with its run's home: the always-on's second turn waited for a chat that no longer existed (5:09 AM CST
      // Nov 22 2026). Removing the home removes only the link.
      if (typeof auth.chats_folder === 'string' && auth.chats_folder) {
        const chats = auth.chats_folder.replace(/^~(?=\/|$)/, homedir());
        mkdirSync(chats, { recursive: true, mode: 0o700 });
        symlinkSync(chats, join(home, 'sessions'));
      }
      const text = readVaultValue(vault, name);
      writeFileSync(file, text, { mode: 0o600 });
      const fd = openSync(file, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
      before = makeHashCodeHexFromBytes(Buffer.from(text));
      update(held, { ready: true, before_identity: before });
    } catch (error) {
      completeOwner(folder, held.path, held.owner, vault);
      throw error;
    }
    return use(held, { CODEX_HOME: home });
  }
  throw new Error('The AI names no login the runner knows (claude_token_names, or codex_logins / codex_login).');
}
