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

// The version, its saved edit, its parent's saved edit and the names its file map holds, as one row. The map's values are many (608
// entries, 204 KB, for Effortless Forehands Part 1, Dec 16 2026), so they are not read here: readFiles(names) reads only the entries
// the edit names that the map holds, once the edit is known; every other string the edit holds is known to be no file without a read.
const HEAD_COLUMNS = "v.id, v.generation, v.parents, v.content->'files'->>$EDIT as edit_identity, p.content->'files'->>$EDIT as parent_edit, "
  + "(select coalesce(jsonb_agg(k), '[]'::jsonb) from jsonb_object_keys(v.content->'files') k) as keys";

/**
 * The refs moved after `after` (row_changes positions) and, in the same statement, the head each open line has moved to: for every
 * line ({thing, ref, shown}: the version its page shows), when a ref of it moved and its head is no longer `shown`, the head row
 * (readHead's columns) and the entries of the head's file map that differ from the shown one's (`changed`: each added or changed).
 * One read for a move, where hearing it, reading the head and reading its files were three: each a round trip to the database (0.33
 * to 0.83 s from this Mac to Elestio, Dec 16 2026). Answers {moved: [{position, ref, source}], heads: [row]}.
 */
export async function readMovedHeads({ database, after, lines }, ask = askDatabase) {
  const columns = HEAD_COLUMNS.replaceAll('$EDIT', '$5');
  const rows = await ask(database, `with moved as (
      select position, after->>'key' as ref, after->>'source' as source from row_changes
      where position > $1 and table_name = 'statements' and after->>'place' = 'refs' and after->>'source' like 'ref:project_folder:%'),
    open as (select * from unnest($2::text[], $3::text[], $4::text[]) as o(thing, ref, shown))
    select 'moved' as kind, position, ref, source, null::text as thing, null::text as id, null::bigint as generation, null::text[] as parents,
      null::text as edit_identity, null::text as parent_edit, null::jsonb as keys, null::jsonb as changed from moved
    union all
    select 'head', null, o.ref, null, o.thing, ${columns},
      case when s.id is null then null else (select coalesce(jsonb_object_agg(f.key, f.value), '{}'::jsonb) from jsonb_each_text(v.content->'files') f
        where (s.content->'files'->>f.key) is distinct from f.value) end
    from open o join ref_heads h on h.thing = o.thing and h.ref = o.ref join versions v on v.id = h.head and v.thing = h.thing
      left join versions p on p.id = v.parents[1] left join versions s on s.id = o.shown and s.thing = o.thing
    where v.id is distinct from o.shown and exists (select 1 from moved m where m.ref = o.ref and split_part(m.source, '#', 1) = 'ref:' || o.thing)`,
  [after, lines.map(line => line.thing), lines.map(line => line.ref), lines.map(line => line.shown ?? null), EDIT_PATH]);
  return {
    moved: rows.filter(row => row.kind !== 'head').map(({ position, ref, source }) => ({ position, ref, source })),
    heads: rows.filter(row => row.kind === 'head'),
  };
}

/**
 * The version a ref (or a version id) names for a piece, with its parent's saved edit. `prefetched` is a head row readMovedHeads
 * already read for this line, and `known` the file entries read of the version it differs from ({id, files}), so a move costs no
 * read of its own: a name the head's map does not hold is absent, an entry comes from the difference or from what was known, and only
 * a held name never read of the shown version is read.
 */
export async function readHead({ database, piece, ref = 'main', prefetched = null, known = null }, ask = askDatabase) {
  if (!DATABASE.test(database ?? '')) throw new Error('Name the database that keeps the piece (--database), a held database name such as ethos_for_who_runs_it.');
  if (!PIECE.test(piece ?? '')) throw new Error('Name the piece (--piece PIECE_ID, the part after project_folder:).');
  const thing = `project_folder:${piece}`;
  const columns = HEAD_COLUMNS.replaceAll('$EDIT', '$3');
  let rows;
  if (prefetched && prefetched.thing === thing) rows = [prefetched];
  else if (VERSION_ID.test(ref)) {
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
  const holds = Array.isArray(row.keys) ? new Set(row.keys) : null;
  const changed = row.changed && known ? row.changed : null;
  /** The entries of this version's file map under these names (a name the version does not hold is absent). */
  const readFiles = async names => {
    const wanted = [...new Set(names)].filter(name => typeof name === 'string' && name && (!holds || holds.has(name)));
    const found = {}, unknown = [];
    for (const name of wanted) {
      if (changed && Object.hasOwn(changed, name)) found[name] = changed[name];
      // Held by both and not changed: the value the shown version held.
      else if (changed && holds && Object.hasOwn(known.files, name)) found[name] = known.files[name];
      else unknown.push(name);
    }
    if (unknown.length === 0) return found;
    const entries = await ask(database, 'select f.key, f.value from versions v, jsonb_each_text(v.content->\'files\') f where v.id = $1 and v.thing = $2 and f.key = any($3)', [row.id, thing, unknown]);
    return { ...found, ...Object.fromEntries(entries.map(entry => [entry.key, entry.value])) };
  };
  return { thing, ref, head: row.id, generation: Number(row.generation), parent, readFiles, editIdentity, parentEditIdentity };
}
