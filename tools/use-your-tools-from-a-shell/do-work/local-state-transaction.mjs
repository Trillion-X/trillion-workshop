// Run in the command's own process when its node has SQLite without a flag (`sqliteHere`, Node 22.13 and later), else by the
// existing Node executable with its public --experimental-sqlite flag (available since Node22.6).
// JSON is the only state truth. SQLite holds no application rows: BEGIN IMMEDIATE supplies process-lifetime exclusion
// for one exact-byte compare-and-replace, released by COMMIT/close/crash. Never rename/remove its coordination inode.
// Request bytes arrive only on stdin. Errors never print input, state, filenames, SQLite messages or credentials.
import { constants, openSync, closeSync, fstatSync, lstatSync, fchmodSync, ftruncateSync, fsyncSync, readFileSync,
  writeFileSync, renameSync, rmSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const refuse = code => { throw Object.assign(new Error(code), { stateCode: code }); };
const regular = (fd, maximum = Infinity) => {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum || (process.getuid && stat.uid !== process.getuid())) refuse('invalid-file');
  return stat;
};
const decode = (text, most) => {
  if (text === null) return null;
  if (typeof text !== 'string' || text.length > Math.ceil(most / 3) * 4) refuse('invalid-request');
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length > most || bytes.toString('base64') !== text) refuse('invalid-request');
  try { JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { refuse('invalid-json'); }
  return bytes;
};

let sqlite;
/** node:sqlite when this node has it without a flag, else null; read once. Its one ExperimentalWarning is not said: a command's
 *  standard error is for what the person needs, and the state it keeps is no experiment of theirs. */
export function sqliteHere() {
  if (sqlite !== undefined) return sqlite;
  const said = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    if (type === 'ExperimentalWarning' && /SQLite/.test(String(warning?.message ?? warning))) return;
    return said.call(this, warning, ...rest);
  };
  try { sqlite = process.getBuiltinModule('node:sqlite') ?? null; } catch { sqlite = null; } finally { process.emitWarning = said; }
  return sqlite;
}

/** Seams are synchronous test observations at real lock/publication boundaries, never input-controlled commands. */
export function exchangeLocalState(request, { afterLock = () => {}, beforePublish = () => {}, afterPublish = () => {} } = {}) {
  const { file, expected, replacement, max_bytes, writer_wait_ms } = request ?? {};
  if (typeof file !== 'string' || !isAbsolute(file) || !Number.isSafeInteger(max_bytes) || max_bytes < 1
      || !Number.isSafeInteger(writer_wait_ms) || writer_wait_ms < 1 || writer_wait_ms > 2_147_483_647) refuse('invalid-request');
  const before = decode(expected, max_bytes), after = decode(replacement, max_bytes);
  const lock = `${file}.coordination.sqlite`, temporary = `${file}.new`;
  let fd, db, acquired = false;
  try {
    fd = openSync(lock, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const opened = regular(fd), named = lstatSync(lock);
    if (!named.isFile() || named.dev !== opened.dev || named.ino !== opened.ino) refuse('invalid-file');
    fchmodSync(fd, 0o600);
    // busy_timeout exists in the initial Node22.6 API as SQL, unlike later DatabaseSync constructor options.
    const { DatabaseSync } = sqliteHere() ?? refuse('transaction-failed');
    db = new DatabaseSync(lock);
    db.exec(`PRAGMA busy_timeout=${writer_wait_ms}; BEGIN IMMEDIATE`);
    acquired = true;
    afterLock();
    let current = null, reading;
    try {
      reading = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      regular(reading, max_bytes); current = readFileSync(reading);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    finally { if (reading !== undefined) closeSync(reading); }
    if (!(before === null ? current === null : current !== null && before.equals(current))) return { exchanged: false };
    beforePublish();
    if (after === null) rmSync(file, { force: true });
    else {
      let writing;
      try {
        writing = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        regular(writing); fchmodSync(writing, 0o600); ftruncateSync(writing, 0);
        writeFileSync(writing, after); fsyncSync(writing); closeSync(writing); writing = undefined;
        renameSync(temporary, file);
      } finally { if (writing !== undefined) closeSync(writing); rmSync(temporary, { force: true }); }
    }
    afterPublish();
    return { exchanged: true };
  } finally {
    try { if (acquired) db.exec('COMMIT'); } finally { try { db?.close(); } finally { if (fd !== undefined) closeSync(fd); } }
  }
}

if (process.argv[1] && startedAsThisProgram()) {
  process.umask(0o077);
  try {
    const answer = exchangeLocalState(JSON.parse(readFileSync(0, 'utf8')));
    process.stdout.write(JSON.stringify({ ok: true, ...answer }));
  } catch (error) {
    const code = error.stateCode ?? (error.errcode === 5 || error.code === 'SQLITE_BUSY' ? 'busy' : 'transaction-failed');
    process.stdout.write(JSON.stringify({ ok: false, code }));
    process.exitCode = 4;
  }
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
