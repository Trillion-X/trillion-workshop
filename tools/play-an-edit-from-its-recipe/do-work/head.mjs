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
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SQL_HERE = fileURLToPath(new URL('../../run-sql-in-my-database/do-work/sql_here.py', import.meta.url));
export const EDIT_PATH = 'src/rebuild/timeline/edit.json';
const VERSION_ID = /^1f:[0-9a-f]{64}$/;
const PIECE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;
const DATABASE = /^[a-z0-9_]+$/;

/** Rows of one statement, as the held connection answers them (each row an object). */
export function askDatabase(database, sql, params) {
  const run = spawnSync('python3', ['-I', SQL_HERE, '--request'], {
    input: JSON.stringify({ database, sql, params }), encoding: 'utf8', maxBuffer: 1 << 28, timeout: 120000,
  });
  if (run.status !== 0) throw new Error(`The version layer could not be read from ${database}: ${(run.stderr || run.stdout).trim().split('\n')[0]}`);
  return run.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
}

/** The version a ref (or a version id) names for a piece, with its parent's saved edit. */
export function readHead({ database, piece, ref = 'main' }, ask = askDatabase) {
  if (!DATABASE.test(database ?? '')) throw new Error('Name the database that keeps the piece (--database), a held database name such as ethos_for_who_runs_it.');
  if (!PIECE.test(piece ?? '')) throw new Error('Name the piece (--piece PIECE_ID, the part after project_folder:).');
  const thing = `project_folder:${piece}`;
  let rows;
  if (VERSION_ID.test(ref)) {
    rows = ask(database, 'select id, generation, parents, content->\'files\' as files from versions where id = $1 and thing = $2', [ref, thing]);
  } else if (REF.test(ref)) {
    rows = ask(database, 'select v.id, v.generation, v.parents, v.content->\'files\' as files from versions v join ref_heads h on h.head = v.id and h.thing = v.thing where h.thing = $1 and h.ref = $2', [thing, ref]);
  } else throw new Error(`${ref} is neither a ref name nor a version id (1f: and 64 hex digits).`);
  if (rows.length === 0) throw new Error(`${thing} has no version at ${ref}.`);
  const row = rows[0];
  const editIdentity = row.files?.[EDIT_PATH];
  if (!VERSION_ID.test(editIdentity ?? '')) throw new Error(`The version ${row.id} of ${thing} holds no saved edit at ${EDIT_PATH}.`);
  const parent = row.parents?.[0] ?? null;
  let parentEditIdentity = null;
  if (parent) {
    const found = ask(database, 'select content->\'files\'->>$2 as edit from versions where id = $1', [parent, EDIT_PATH]);
    parentEditIdentity = VERSION_ID.test(found[0]?.edit ?? '') ? found[0].edit : null;
  }
  return { thing, ref, head: row.id, generation: Number(row.generation), parent, files: row.files, editIdentity, parentEditIdentity };
}
