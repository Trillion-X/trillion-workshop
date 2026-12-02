// tools/research-a-creator-or-topic/do-work/keep-a-creators-rows.mjs
//
// Keeps the rows pull-in-a-creator.mjs wrote ({table, row} per line) in the person's own database. Each table goes to one
// place only:
//   --into passages   keeps the video_transcripts rows as passages (the table every transcript, X like and bookmark of
//                     the person is searched in: id = md5(came_from), came_from = TRANSCRIPT_ID#N, words cut into
//                     passages of at most about 2,000 characters at a sentence end, as the Nov 21 2026 move cut them).
//                     A transcript kept again writes its passages: the same ids are updated, new ones are added, and
//                     passages past its new last one stay as they were (counted as `past_last`). Nothing is ever deleted
//                     (Dec 1 2026: copy and keep tools never remove rows the batch did not name; a scratch copy of this
//                     pattern wiped 115 customer comments and 279 changelog rows).
//   --schema NAME     keeps every other table's rows in NAME.TABLE: a row whose id is there is updated (a value it
//                     leaves empty keeps the old one); a new id is inserted. video_transcripts is never kept here.
// 500 rows per statement, one transaction per file. The connection address is read from standard input, so it is never
// on the command line; for passages it is the person's own database (where_each_kind_lives kind transcripts names it).
//
//   CONNECTION_ADDRESS | node keep-a-creators-rows.mjs --into passages FILE.jsonl...
//   CONNECTION_ADDRESS | node keep-a-creators-rows.mjs --schema public FILE.jsonl...
// The other tables (inspiration_videos, video_files, analysed_video_screenshots, video_channels) are kept in schema public
// of the database that holds the creative library (where_each_kind_lives kind creator_research names it).
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const PASSAGE_TABLES = new Set(['video_transcripts']);

/** The Nov 21 2026 cut: pieces of at most about 2,000 characters, each ending at the first sentence end or line found at
 * or after its 1,500th character when there is one, else at a space: the cut the Nov 21 2026 move used. */
export function cut(text) {
  let rest = String(text ?? '').trim();
  const out = [];
  while (rest.length > 2000) {
    const window = rest.slice(1000, 2000);
    let at = null;
    for (const match of window.matchAll(/[.!?]\s|\n/g)) {
      at = match.index + match[0].length;
      if (at >= 500) break;
    }
    if (at === null) {
      const space = window.lastIndexOf(' ', 599);
      at = space > 0 ? space + 1 : 600;
    }
    at += 1000;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** The passages of one video_transcripts row. */
export function passagesOf(row) {
  return cut(row.text).map((words, index) => ({
    came_from: `${row.id}#${index + 1}`, words, source_kind: `transcript-${row.kind ?? ''}`, source_url: row.source_url ?? null,
    creator: row.creator ?? null, published: row.published ?? null, title: row.video ?? null,
  }));
}

export async function keepPassages(client, rows) {
  const list = rows.flatMap(passagesOf);
  for (let i = 0; i < list.length; i += 500) {
    await client.query(`insert into passages (id, came_from, words, source_kind, source_url, creator, published, title)
      select md5(n.came_from), n.came_from, n.words, n.source_kind, n.source_url, n.creator, n.published, n.title
        from jsonb_to_recordset($1::jsonb) as n(came_from text, words text, source_kind text, source_url text, creator text, published text, title text)
      on conflict (id) do update set words = excluded.words, source_kind = excluded.source_kind, source_url = excluded.source_url,
        creator = excluded.creator, published = excluded.published, title = excluded.title`, [JSON.stringify(list.slice(i, i + 500))]);
  }
  const counts = rows.map(row => ({ id: row.id, last: passagesOf(row).length }));
  const past = await client.query(`select count(*)::int as n from passages p join jsonb_to_recordset($1::jsonb) as c(id text, last int)
    on split_part(p.came_from, '#', 1) = c.id and split_part(p.came_from, '#', 2) ~ '^[0-9]+$'
      and split_part(p.came_from, '#', 2)::int > c.last`, [JSON.stringify(counts)]);
  return { passages: list.length, past_last: past.rows[0].n };
}

async function keepInSchema(client, schema, table, rows, columns) {
  columns[table] ??= (await client.query("select column_name from information_schema.columns where table_schema = $1 and table_name = $2 and column_name <> 'id'", [schema, table])).rows.map(r => r.column_name);
  const set = columns[table].map(name => `"${name}" = coalesce(n."${name}", t."${name}")`).join(', ');
  let updated = 0, inserted = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const part = JSON.stringify(rows.slice(i, i + 500));
    updated += (await client.query(`update ${schema}.${table} t set ${set} from jsonb_populate_recordset(null::${schema}.${table}, $1::jsonb) n where t.id = n.id`, [part])).rowCount;
    inserted += (await client.query(`insert into ${schema}.${table} select n.* from jsonb_populate_recordset(null::${schema}.${table}, $1::jsonb) n where not exists (select 1 from ${schema}.${table} t where t.id = n.id)`, [part])).rowCount;
  }
  return { updated, inserted };
}

/** The rows of the files a run keeps, grouped by table: only the passage tables with --into passages, only the others with --schema. */
export function rowsToKeep(lines, intoPassages) {
  const byTable = {};
  for (const line of lines) {
    const { table, row } = JSON.parse(line);
    if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new Error(`not a table name: ${table}`);
    if (PASSAGE_TABLES.has(table) !== intoPassages) continue;
    (byTable[table] ??= new Map()).set(row.id, row);
  }
  return byTable;
}

async function main(argv) {
  const [flag, place, ...files] = argv;
  const intoPassages = flag === '--into' && place === 'passages';
  if (!(intoPassages || (flag === '--schema' && /^[a-z_][a-z0-9_]*$/.test(place ?? ''))) || !files.length) {
    console.error('usage: --into passages FILE.jsonl... | --schema NAME FILE.jsonl...');
    return 2;
  }
  const require = createRequire(new URL('../../run-sql-in-my-database/index.js', import.meta.url));
  const pg = require('pg');
  const client = new pg.Client({ connectionString: readFileSync(0, 'utf8').trim(), statement_timeout: 120_000 });
  await client.connect();
  const columns = {};
  try {
    for (const file of files) {
      const byTable = rowsToKeep(readFileSync(file, 'utf8').split('\n').filter(Boolean), intoPassages);
      await client.query('begin');
      for (const [table, rows] of Object.entries(byTable)) {
        const kept = intoPassages ? await keepPassages(client, [...rows.values()]) : await keepInSchema(client, place, table, [...rows.values()], columns);
        console.log(JSON.stringify({ file, table, into: intoPassages ? 'passages' : `${place}.${table}`, ...kept }));
      }
      await client.query('commit');
    }
    return 0;
  } catch (error) {
    await client.query('rollback').catch(() => {});
    console.error(error.message);
    return 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) process.exitCode = await main(process.argv.slice(2));
