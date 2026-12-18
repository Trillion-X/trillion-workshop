// tools/cross-techniques-with-a-goal/do-work/describe-the-library.mjs
//
// Purpose
//   Gives crossing fields to the library rows that lack them, by itself, so a run never waits for a person to describe
//   rows: cross-the-library.mjs hands in only the rows it could not cross (rows that already hold the fields are skipped
//   by code), the writer proposes their fields a few rows a call with several calls at once (say-why.mjs makeProposer),
//   the proposals are folded into the person's shared vocabulary one after another (makeSettler, so two rows never add the
//   same term twice), and each settled row's fields are written back onto its own row where it is kept.
//
//     describeRows({ sources: [{ source, rows }], describe: { models, vocabulary: { database, pin? } | vocabulary_file, concurrency?, run?, made_by? } },
//                  { read, write, cacheFolder? })
//       -> { described: [{ id, fields }], not_described: [{ id, why }], written: { <source>: n }, admitted }
//
// Non-negotiable invariants
//   1. Only rows without the required crossing fields are sent to the writer; a row that has them is never asked about.
//   2. A row's fields are written only onto that row (its own id field, in its own table) and only the five crossing
//      fields. A crossing field never overwrites a column of the table's own: it goes in a column of its name only when
//      that column is missing (added as jsonb) or already jsonb holding crossing fields; when the table has its own
//      column of that name of another type, the field goes in crossing_<field> (jsonb) instead. Dec 2 2026: crossing
//      `needs` overwrote 23 content_formats rows' own words in their text column `needs`.
//   3. The vocabulary is the person's (its terms carry their meaning vectors): rows in their database (vocabulary-rows.mjs,
//      new terms added insert-only after the settle), or a file saved after the settle.
//   4b. describe.max_rows caps a run: the rest come back in not_described as deferred, never as an error.
//   4. No source, table, person or model is named here: they are the caller's.
//   5. A description is a kept fact keyed by the row's id, the BLAKE3 of the words it was made from (wordsKey) and the describer's
//      version (library-reading.json describer_version), kept on the row as crossing_stamp { words, describer, at }. A row whose
//      stamp matches its words now is never described again; one whose words or describer changed is described once more; one
//      that holds the fields but no stamp is stamped without asking a model (stampRows). So a run asks a model only about
//      what changed, and a run with nothing changed asks none.
//   6. The writer reads the source content, never the description it is replacing. The source column types identify
//      the same derived columns the writer owns (invariant 2); text source columns of those names remain readable.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { existsSync, readFileSync } from 'node:fs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { keepFile } from './keep-a-file.mjs';
import { embedder, writer } from './meaning.mjs';
import { askingJudge, forRows, makeProposer, makeSettler } from './say-why.mjs';
import { withoutProvisional } from './vocabulary.mjs';
import { keepNewTerms, readVocabulary, termKeys } from './vocabulary-rows.mjs';

const FIELDS = ['mechanism', 'operates_on', 'needs', 'produces', 'from_medium'];
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const conventionsFile = new URL('./technique-conventions.json', import.meta.url);
const READING = json(new URL('./library-reading.json', import.meta.url));
const STAMP = READING.stamp_field;

/** The words a row's description was made from: its name and words fields exactly as the row holds them (never its crossing fields). */
export const wordsKey = (row, reading = READING) => makeHashCodeHexFromBytes(new TextEncoder().encode(JSON.stringify(
  [...reading.name_fields, ...reading.words_fields].map(field => [field, row[field] ?? null]))));
/** The stamp a description made now carries. */
export const stampOf = (row, reading = READING, at = new Date().toISOString()) => ({ words: wordsKey(row, reading), describer: reading.describer_version, at });
/** Whether a row's stamp says its description was made from other words or by another describer. A row with no stamp is not stale. */
export const isStale = (row, reading = READING) => {
  const stamp = typeof row[STAMP] === 'string' ? (() => { try { return JSON.parse(row[STAMP]); } catch { return null; } })() : row[STAMP];
  return Boolean(stamp && typeof stamp === 'object' && (stamp.words !== wordsKey(row, reading) || stamp.describer !== reading.describer_version));
};

const sourceKey = source => `${source.database}.${source.schema ?? 'public'}.${source.table}`;
async function sourceColumns(source, { read, columnsBySource }) {
  const schema = source.schema ?? 'public';
  for (const part of [schema, source.table]) if (!IDENT.test(part)) throw new Error(`${part} is not a plain name`);
  const key = sourceKey(source);
  if (!columnsBySource.has(key)) columnsBySource.set(key, Object.fromEntries((await read({ database: source.database, pin: source.pin ?? null,
    sql: `SELECT column_name AS c, data_type AS t FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = '${source.table}'` })).map(row => [row.c, row.t])));
  return columnsBySource.get(key);
}

/** The model's source row, excluding only the columns this describer owns. A table's original text `needs`, for example,
 *  stays present when its derived `crossing_needs` is removed. The original row and the words used by its stamp are unchanged. */
export function descriptionInputRow(row, columns) {
  const derived = new Set([STAMP, ...FIELDS.map(field => `crossing_${field}`),
    ...FIELDS.filter(field => !columns[field] || columns[field] === 'jsonb')]);
  return Object.fromEntries(Object.entries(row).filter(([field]) => !derived.has(field)));
}

/** Written back source by source: the column types are read afresh once per table after the model call, so a schema change
 *  while it was answering cannot let a derived value overwrite a new source column; one statement per row, 200 to a call (writeRows).
 *  items: [{ id, idField, rawId, fields | null, stamp }]; an item with no fields only gets its stamp. -> { <source>: n } */
async function writeBack(groups, { read, write }) {
  const written = {};
  const columnsBySource = new Map();
  for (const [key, { source, items }] of groups) {
    const schema = source.schema ?? 'public';
    for (const part of [schema, source.table, ...items.map(item => item.idField)]) if (!IDENT.test(part)) throw new Error(`${part} is not a plain name`);
    const columns = await sourceColumns(source, { read, columnsBySource });
    if (columns[STAMP] && columns[STAMP] !== 'jsonb') throw new Error(`${source.table}.${STAMP} is not jsonb`);
    const columnOf = field => (!columns[field] || columns[field] === 'jsonb' ? field : `crossing_${field}`);
    const statements = [...FIELDS.map(columnOf), STAMP].filter(column => !columns[column]).map(column => ({ sql: `ALTER TABLE "${schema}"."${source.table}" ADD COLUMN IF NOT EXISTS ${column} jsonb` }));
    for (const item of items) {
      const names = [...(item.fields ? FIELDS.map(columnOf) : []), STAMP];
      const values = [...(item.fields ? FIELDS.map(field => JSON.stringify(item.fields[field])) : []), JSON.stringify(item.stamp)];
      statements.push({ sql: `UPDATE "${schema}"."${source.table}" SET ${names.map((name, at) => `${name} = $${at + 1}::jsonb`).join(', ')} WHERE ${item.idField}::text = $${names.length + 1}`,
        params: [...values, String(item.rawId)] });
    }
    await write({ database: source.database, pin: source.pin ?? null, statements });
    written[key] = items.length;
  }
  return written;
}
const groupBySource = items => {
  const groups = new Map();
  for (const item of items) {
    const key = `${item.source.database}.${item.source.schema ?? 'public'}.${item.source.table}`;
    if (!groups.has(key)) groups.set(key, { source: item.source, items: [] });
    groups.get(key).items.push(item);
  }
  return groups;
};

/** Rows that hold the crossing fields and no stamp are stamped with the words they hold now, no model asked.
 *  rows: [{ source, id, row, idField, rawId }] -> { <source>: n } */
export async function stampRows(rows, { read, write }) {
  if (!rows.length) return {};
  return writeBack(groupBySource(rows.map(item => ({ ...item, fields: null, stamp: stampOf(item.row) }))), { read, write });
}

export async function describeRows({ sources, describe }, { read, write, propose = null, settle = null, cacheFolder = null }) {
  const all = sources.flatMap(({ source, rows }) => rows.map(item => ({ source, ...item })));
  // describe.max_rows caps one run: the first rows by id are described, the rest are handed back as deferred (not described, and
  // not an error), so a piece goes on with the rows already described and a describe wake takes the others (Dec 3 2026: 252 rows
  // took 27 minutes inside a piece's own path).
  const cap = Number.isInteger(describe?.max_rows) && describe.max_rows >= 0 ? describe.max_rows : Infinity;
  const ordered = [...all].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const todo = ordered.slice(0, cap);
  const deferred = ordered.slice(cap).map(item => ({ id: item.id, why: `deferred: over this run's cap of ${cap} rows; the describe wake takes it` }));
  if (!todo.length) return { described: [], not_described: deferred, written: {}, admitted: [], deferred: deferred.length };
  if (!propose || !settle) {
    if (!describe?.vocabulary?.database && (!describe?.vocabulary_file || !existsSync(describe.vocabulary_file))) throw new Error('describe.vocabulary is { database } (the person\'s crossing vocabulary rows), or describe.vocabulary_file a file of it with its meaning vectors.');
    if (!describe?.models?.writing || !describe?.models?.meaning) throw new Error('describe.models are { writing, meaning }: the chat model that writes the fields and the embedding model the vocabulary was made with.');
  }
  const conventions = forRows(json(conventionsFile), {});
  const rows = !propose && describe.vocabulary?.database ? describe.vocabulary : null;
  const lexicon = propose ? null : rows ? await readVocabulary(rows, { read, cacheFolder }) : json(describe.vocabulary_file);
  const known = rows ? termKeys(lexicon) : null;
  const embed = propose ? null : embedder(describe.models.meaning);
  const writeModel = propose ? null : writer(describe.models.writing);
  const proposeRows = propose ?? makeProposer({ lexicon, conventions, write: writeModel, embed });
  const settleRows = settle ?? makeSettler({ lexicon, conventions, embed, judge: askingJudge(writeModel, conventions) });
  const columnsBySource = new Map();
  const sourceRows = [];
  for (const item of todo) {
    const columns = await sourceColumns(item.source, { read, columnsBySource });
    sourceRows.push({ ...descriptionInputRow(item.row, columns), id: item.id });
  }
  const proposed = await proposeRows(sourceRows, { concurrency: describe?.concurrency ?? 4 });
  const notDescribed = [...deferred, ...(proposed.unread ?? []).map(id => ({ id: String(id?.id ?? id), why: 'the writer did not read it' }))];
  const settled = await settleRows(proposed.proposed.filter(item => item.proposed).map(({ row, proposed: answer }) => ({ id: String(row.id), proposed: answer })));
  let termsAdded = 0;
  if (rows) termsAdded = await keepNewTerms(lexicon, known, { ...rows, run: describe.run ?? null, madeBy: describe.made_by ?? 'tool:cross-the-library-with-goals' }, { write });
  else if (lexicon) {
    keepFile(describe.vocabulary_file, `${JSON.stringify({ ...lexicon, vocabularies: Object.fromEntries(Object.entries(lexicon.vocabularies).map(([name, voc]) => [name, withoutProvisional(voc)])) }, null, 1)}\n`);
  }
  const byId = new Map(todo.map(item => [item.id, item]));
  const described = [];
  for (const row of settled.rows) {
    const fields = Object.fromEntries(FIELDS.map(field => [field, row[field] ?? null]));
    if (!Array.isArray(fields.mechanism) || !fields.mechanism.length || !Array.isArray(fields.operates_on) || !fields.operates_on.length) {
      notDescribed.push({ id: row.id, why: 'the settled fields have no mechanism or operates_on' });
    } else described.push({ id: row.id, fields });
  }
  for (const id of settled.waiting ?? []) notDescribed.push({ id, why: 'a term is still waiting to be judged' });
  const written = await writeBack(groupBySource(described.map(item => {
    const { source, idField, rawId, row } = byId.get(item.id);
    return { ...item, source, idField, rawId, stamp: stampOf(row) };
  })), { read, write });
  return { described, not_described: notDescribed, written, admitted: settled.admitted ?? [], terms_added: termsAdded, deferred: deferred.length };
}
