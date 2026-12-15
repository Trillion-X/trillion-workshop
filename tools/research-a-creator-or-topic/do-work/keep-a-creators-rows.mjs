// tools/research-a-creator-or-topic/do-work/keep-a-creators-rows.mjs
//
// Keeps the rows pull-in-a-creator.mjs kept in Files ({table, row} per line; each rows file named by its Files identity or name) in the person's own database. Each table goes to one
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
//   CONNECTION_ADDRESS | node keep-a-creators-rows.mjs --into passages FILE...
//   CONNECTION_ADDRESS | node keep-a-creators-rows.mjs --schema public FILE...
// The other tables (inspiration_videos, video_files, analysed_video_screenshots, video_channels) are kept in schema public
// of the database that holds the creative library (where_each_kind_lives kind creator_research names it).
import { readFileSync, realpathSync } from 'node:fs';
import { readWholeText } from './pull-in-a-creator.mjs';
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

function captionCues(lines) {
  if (!Array.isArray(lines) || !lines.length || lines.some(line => !Array.isArray(line) || line.length !== 2)) {
    throw new Error('caption_lines needs pairs of cue time and words');
  }
  let length = 0;
  let previous = -1;
  return lines.map(([start, text]) => {
    if (!Number.isFinite(start) || start < 0 || start < previous || typeof text !== 'string' || !text.trim()) {
      throw new Error('caption_lines must contain ordered, nonnegative cue times and words');
    }
    const words = text.trim().replace(/\s+/g, ' ');
    const at = length;
    length += words.length + 1;
    previous = start;
    return { at, start, words };
  });
}

function captionStarts(cues, pieces) {
  const joined = cues.map(cue => cue.words).join(' ');
  let index = 0;
  let offset = 0;
  const starts = pieces.map(piece => {
    const words = piece.replace(/\s+/g, ' ');
    if (joined.slice(offset, offset + words.length) !== words) {
      throw new Error('caption_lines do not match the transcript text');
    }
    while (index + 1 < cues.length && cues[index + 1].at <= offset) index += 1;
    const start = cues[index].start;
    offset += words.length + 1;
    return start;
  });
  if (offset !== joined.length + 1) throw new Error('caption_lines do not match the transcript text');
  return starts;
}

/** The passages of one video_transcripts row. Untimed imports keep their existing IDs and shape. */
export function passagesOf(row) {
  const cues = row.caption_lines === undefined ? null : captionCues(row.caption_lines);
  const expected = cues?.map(cue => cue.words).join(' ');
  const pieces = cut(row.text ?? expected);
  const starts = cues === null ? null : captionStarts(cues, pieces);
  const sourceKind = `transcript-${row.kind ?? ''}${row.study_only === true ? '-study-only' : ''}`;
  return pieces.map((words, index) => ({
    came_from: `${row.id}#${index + 1}`, words, source_kind: sourceKind, source_url: row.source_url ?? null,
    creator: row.creator ?? null, published: row.published ?? null, title: row.video ?? null,
    ...(starts === null ? {} : { start_s: starts[index] }),
  }));
}

export async function keepPassages(client, rows) {
  const passages = rows.map(row => ({ id: row.id, list: passagesOf(row) }));
  const list = passages.flatMap(entry => entry.list);
  for (let i = 0; i < list.length; i += 500) {
    await client.query(`insert into passages (id, came_from, words, source_kind, source_url, creator, published, title, start_s)
      select md5(n.came_from), n.came_from, n.words, n.source_kind, n.source_url, n.creator, n.published, n.title, n.start_s
        from jsonb_to_recordset($1::jsonb) as n(came_from text, words text, source_kind text, source_url text, creator text, published text,
          title text, start_s double precision)
      on conflict (id) do update set words = excluded.words,
        source_kind = case when passages.source_kind like '%-study-only' then passages.source_kind else excluded.source_kind end,
        source_url = excluded.source_url, creator = excluded.creator, published = excluded.published, title = excluded.title,
        start_s = case when excluded.start_s is not null then excluded.start_s
                      when passages.words = excluded.words and passages.source_url is not distinct from excluded.source_url then passages.start_s end,
        end_s = case when passages.words = excluded.words and passages.source_url is not distinct from excluded.source_url
                       and (excluded.start_s is null or passages.start_s = excluded.start_s) then passages.end_s end`,
    [JSON.stringify(list.slice(i, i + 500))]);
  }
  const counts = passages.map(entry => ({ id: entry.id, last: entry.list.length }));
  const past = await client.query(`select count(*)::int as n from passages p join jsonb_to_recordset($1::jsonb) as c(id text, last int)
    on split_part(p.came_from, '#', 1) = c.id and split_part(p.came_from, '#', 2) ~ '^[0-9]+$'
      and split_part(p.came_from, '#', 2)::int > c.last`, [JSON.stringify(counts)]);
  return { passages: list.length, past_last: past.rows[0].n };
}

const handleOf = handle => String(handle ?? '').trim().replace(/^@/, '').replace(/^.*\/(?=[^/]+$)/, '').toLowerCase();

const CHANNEL_ID = /^UC[\w-]{22}$/;
/** The YouTube channel id a row names: its channel_id, else a handle that is itself a channel id (a creator file may name a channel by id). */
const channelIdOf = row => row.channel_id || (CHANNEL_ID.test(String(row.handle ?? '').trim().replace(/^.*\/(?=[^/]+$)/, '')) ? String(row.handle).trim().replace(/^.*\//, '') : '');
/** What a duplicate row holds that the row it is merged onto does not yet: carried over once, so the one row holds the whole channel. */
const CARRIED = ['videos_known', 'transcripts', 'analysed_items', 'subscribed_by', 'library_folder', 'seen_in', 'channel_url'];
const empty = value => value === null || value === undefined || value === '';

/** A channel the library already holds is never given a second row. A video_channels row names a platform and a channel: it is kept on
 *  the row already there for that platform and handle, channel id (also when the handle is the channel id) or, for an older row that
 *  holds neither handle nor channel id, the same channel name, preferring the row that has a channel_id. Another row for the same
 *  channel is not deleted: its extra says duplicate_of and the row it was merged onto, and what it held that the one row lacks
 *  (counts, folder, link) is carried onto that row. */
export async function onTheChannelsAlreadyHeld(client, schema, rows) {
  const out = [];
  for (const row of rows) {
    const channelId = channelIdOf(row);
    const handleIsId = channelId !== '' && !row.channel_id && handleOf(row.handle) === channelId.toLowerCase();
    const held = (await client.query(
      `select to_jsonb(v) as j from ${schema}.video_channels v where platform = $1
         and (($2::text <> '' and lower(regexp_replace(coalesce(handle, ''), '^@|^.*/', '')) = $2)
           or ($3::text <> '' and (channel_id = $3 or handle = $3))
           or ($4::text <> '' and coalesce(handle, '') = '' and coalesce(channel_id, '') = '' and lower(btrim(coalesce(channel, ''))) = $4))
         order by id`,
      [row.platform, handleOf(row.handle), channelId, String(row.channel ?? '').trim().toLowerCase()])).rows.map(r => r.j);
    if (!held.length) { out.push(handleIsId ? { ...row, channel_id: channelId } : row); continue; }
    // The row that holds a real handle and a channel id is the channel's row; a row a pull made from a channel id alone is not.
    const real = h => !empty(h.channel_id) && /^@/.test(h.handle ?? '');
    const canonical = held.find(h => h.id === row.id && real(h)) ?? held.find(real) ?? held.find(h => h.id === row.id) ?? held.find(h => h.channel_id) ?? held[0];
    const merged = { ...row, id: canonical.id };
    if (handleIsId) { delete merged.handle; merged.channel_id = canonical.channel_id || channelId; }
    for (const other of held.filter(h => h.id !== canonical.id)) {
      for (const column of CARRIED) if (empty(canonical[column]) && empty(merged[column]) && !empty(other[column])) merged[column] = other[column];
    }
    out.push(merged);
    for (const other of held.filter(h => h.id !== canonical.id)) {
      let extra = {};
      try { extra = JSON.parse(other.extra ?? '{}') ?? {}; } catch { extra = { earlier_extra: other.extra }; }
      out.push({ id: other.id, extra: JSON.stringify({ ...extra, duplicate_of: canonical.id }) });
    }
  }
  return out;
}

export async function keepInSchema(client, schema, table, rows, columns, now = () => new Date()) {
  columns[table] ??= (await client.query("select column_name from information_schema.columns where table_schema = $1 and table_name = $2 and column_name <> 'id'", [schema, table])).rows.map(r => r.column_name);
  // A row says when it was kept: a table with a kept_at column gets the time of this keeping where the row names none.
  if (columns[table].includes('kept_at')) rows = rows.map(row => (row.kept_at ? row : { ...row, kept_at: now().toISOString() }));
  if (table === 'video_channels') rows = await onTheChannelsAlreadyHeld(client, schema, rows);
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
const FILES_FILE = /^(?:1f:[0-9a-f]{64}|\/\d{4}-\d{2}-\d{2}\/[^\0]+)$/;

/** A rows file's lines, read from Files by its identity (1f: and 64 hex) or its name (/YYYY-MM-DD/name). A path on this computer is refused: the
 *  rows pull-in-a-creator.mjs keeps are in Files and nowhere else. `files` is a Files reader (files-stream.mjs readerFor). */
export async function rowLines(files, argument) {
  if (!FILES_FILE.test(argument)) throw new Error(`${argument} is not a Files identity or a Files name (/YYYY-MM-DD/name)`);
  return (await readWholeText(files, argument)).split('\n').filter(Boolean);
}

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
    console.error('usage: --into passages FILES... | --schema NAME FILES...   (each a Files identity 1f:... or a Files name /YYYY-MM-DD/name)');
    return 2;
  }
  const reader = await (await import('../../live-namespace/do-work/files-stream.mjs')).readerFor();
  const require = createRequire(new URL('../../run-sql-in-my-database/index.js', import.meta.url));
  const pg = require('pg');
  const client = new pg.Client({ connectionString: readFileSync(0, 'utf8').trim(), statement_timeout: 120_000 });
  await client.connect();
  const columns = {};
  try {
    for (const file of files) {
      const byTable = rowsToKeep(await rowLines(reader, file), intoPassages);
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
