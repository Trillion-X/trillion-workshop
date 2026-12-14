/**
 * file: tools/play-an-edit-from-its-recipe/do-work/head.mjs
 *
 * PURPOSE: The piece's timeline head, read the way workflow:make-one-piece-of-content-from-audience-to-publish reads it for
 * `edit#prior-cut` (T20-10): the version a ref of `project_folder:PIECE` is at, its saved edit by Files identity
 * (`src/rebuild/timeline/edit.json` in the version's file map), and that version's parent and its saved edit, which is what a
 * change is shown against. The ref is `main` or any ref name; a version id (1f:...) names that version itself, to compare.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. The database is reached directly with run-sql-in-my-database's own `sql_here.py --request` (code on this computer runs
 *    directly), with parameters ($1, $2), never text put into SQL. No second reader of the version layer is written here.
 * 2. Nothing is written. A ref with no version, or a version with no saved edit, is refused in words.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SQL_HERE = fileURLToPath(new URL('../../run-sql-in-my-database/do-work/sql_here.py', import.meta.url));
export const EDIT_PATH = 'src/rebuild/timeline/edit.json';
const VERSION_ID = /^1f:[0-9a-f]{64}$/;
const PIECE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;
const DATABASE = /^[a-z0-9_]+$/;

// One kept connection (sql_here.py --lines answers one request per line on a connection it keeps open), so the vault read and the
// connect are paid once, not for every head.
let reader = null;
function reading() {
  if (reader && reader.child.exitCode === null) return reader;
  const child = spawn('python3', ['-I', SQL_HERE, '--lines'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = [];
  let said = '';
  child.stderr.on('data', chunk => { said = (said + chunk).slice(-1500); });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { if (line.trim().startsWith('{')) waiting.shift()?.resolve(JSON.parse(line)); });
  child.on('exit', () => { while (waiting.length) waiting.shift().reject(new Error(`The version layer reader stopped: ${said.trim().split('\n').slice(-1)[0] ?? ''}`)); });
  reader = { child, waiting };
  return reader;
}

/** Rows of one statement on the kept connection; `readOnly` runs it in a read-only session without a transaction around it,
 *  otherwise sql_here.py commits the one statement. */
async function statement(database, sql, params, readOnly) {
  const { child, waiting } = reading();
  const answer = await new Promise((resolve, reject) => {
    waiting.push({ resolve, reject });
    child.stdin.write(`${JSON.stringify({ database, sql, params, ...(readOnly ? { read_only: true } : {}) })}\n`);
  });
  if (answer.error !== undefined) throw new Error(`${database} ${readOnly ? 'could not be read' : 'did not keep the row'}: ${answer.error}`);
  const rows = answer.result?.rows ?? answer.result;
  return Array.isArray(rows) ? rows : [];
}

/** Rows of one read, as the held connection answers them (each row an object). The version layer is only read. */
export const askDatabase = (database, sql, params) => statement(database, sql, params, true);

/** Rows of one write, committed: the only write is a comment kept as a seed (feedbackRow in play-an-edit.mjs). */
export const writeDatabase = (database, sql, params) => statement(database, sql, params, false);

/** Stop the kept connection. */
export function stopReading() { reader?.child.kill(); reader = null; }

/** The version a ref (or a version id) names for a piece, with its parent's saved edit. */
export async function readHead({ database, piece, ref = 'main' }, ask = askDatabase) {
  if (!DATABASE.test(database ?? '')) throw new Error('Name the database that keeps the piece (--database), a held database name such as ethos_for_who_runs_it.');
  if (!PIECE.test(piece ?? '')) throw new Error('Name the piece (--piece PIECE_ID, the part after project_folder:).');
  const thing = `project_folder:${piece}`;
  // One statement reads the version, its saved edit and its parent's saved edit. The version's file map is large (432 KB for a
  // piece with 80 versions), so it is not read here: readFiles(names) reads only the entries the edit names, once the edit is known.
  const columns = "v.id, v.generation, v.parents, v.content->'files'->>$3 as edit_identity, p.content->'files'->>$3 as parent_edit";
  let rows;
  if (VERSION_ID.test(ref)) {
    rows = await ask(database, `select ${columns} from versions v left join versions p on p.id = v.parents[1] where v.id = $1 and v.thing = $2`, [ref, thing, EDIT_PATH]);
  } else if (REF.test(ref)) {
    rows = await ask(database, `select ${columns} from ref_heads h join versions v on v.id = h.head and v.thing = h.thing left join versions p on p.id = v.parents[1] where h.thing = $1 and h.ref = $2`, [thing, ref, EDIT_PATH]);
  } else throw new Error(`${ref} is neither a ref name nor a version id (1f: and 64 hex digits).`);
  if (rows.length === 0) throw new Error(`${thing} has no version at ${ref}.`);
  const row = rows[0];
  const editIdentity = row.edit_identity;
  if (!VERSION_ID.test(editIdentity ?? '')) throw new Error(`The version ${row.id} of ${thing} holds no saved edit at ${EDIT_PATH}.`);
  const parent = row.parents?.[0] ?? null;
  const parentEditIdentity = VERSION_ID.test(row.parent_edit ?? '') ? row.parent_edit : null;
  /** The entries of this version's file map under these names (a name the version does not hold is absent). */
  const readFiles = async names => {
    const wanted = [...new Set(names)].filter(name => typeof name === 'string' && name);
    if (wanted.length === 0) return {};
    const entries = await ask(database, 'select f.key, f.value from versions v, jsonb_each_text(v.content->\'files\') f where v.id = $1 and v.thing = $2 and f.key = any($3)', [row.id, thing, wanted]);
    return Object.fromEntries(entries.map(entry => [entry.key, entry.value]));
  };
  return { thing, ref, head: row.id, generation: Number(row.generation), parent, readFiles, editIdentity, parentEditIdentity };
}
