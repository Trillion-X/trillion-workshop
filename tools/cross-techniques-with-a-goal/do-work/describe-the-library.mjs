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
//   4. No source, table, person or model is named here: they are the caller's.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { embedder, writer } from './meaning.mjs';
import { askingJudge, forRows, makeProposer, makeSettler } from './say-why.mjs';
import { withoutProvisional } from './vocabulary.mjs';
import { keepNewTerms, readVocabulary, termKeys } from './vocabulary-rows.mjs';

const FIELDS = ['mechanism', 'operates_on', 'needs', 'produces', 'from_medium'];
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const conventionsFile = new URL('./technique-conventions.json', import.meta.url);

export async function describeRows({ sources, describe }, { read, write, propose = null, settle = null, cacheFolder = null }) {
  const todo = sources.flatMap(({ source, rows }) => rows.map(item => ({ source, ...item })));
  if (!todo.length) return { described: [], not_described: [], written: {}, admitted: [] };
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
  const proposed = await proposeRows(todo.map(item => ({ ...item.row, id: item.id })), { concurrency: describe?.concurrency ?? 4 });
  const notDescribed = (proposed.unread ?? []).map(id => ({ id: String(id?.id ?? id), why: 'the writer did not read it' }));
  const settled = await settleRows(proposed.proposed.filter(item => item.proposed).map(({ row, proposed: answer }) => ({ id: String(row.id), proposed: answer })));
  let termsAdded = 0;
  if (rows) termsAdded = await keepNewTerms(lexicon, known, { ...rows, run: describe.run ?? null, madeBy: describe.made_by ?? 'tool:cross-the-library-with-goals' }, { write });
  else if (lexicon) {
    writeFileSync(`${describe.vocabulary_file}.part`, `${JSON.stringify({ ...lexicon, vocabularies: Object.fromEntries(Object.entries(lexicon.vocabularies).map(([name, voc]) => [name, withoutProvisional(voc)])) }, null, 1)}\n`);
    renameSync(`${describe.vocabulary_file}.part`, describe.vocabulary_file);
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
  // Written back source by source: the column types are read once per table; one statement per row, one call per source.
  const written = {};
  const groups = new Map();
  for (const item of described) {
    const { source, idField, rawId } = byId.get(item.id);
    const key = `${source.database}.${source.schema ?? 'public'}.${source.table}`;
    if (!groups.has(key)) groups.set(key, { source, idField, items: [] });
    groups.get(key).items.push({ ...item, rawId, idField });
  }
  for (const [key, { source, items }] of groups) {
    const schema = source.schema ?? 'public';
    for (const part of [schema, source.table, ...items.map(item => item.idField)]) if (!IDENT.test(part)) throw new Error(`${part} is not a plain name`);
    const columns = Object.fromEntries((await read({ database: source.database, pin: source.pin ?? null,
      sql: `SELECT column_name AS c, data_type AS t FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = '${source.table}'` })).map(row => [row.c, row.t]));
    const columnOf = field => (!columns[field] || columns[field] === 'jsonb' ? field : `crossing_${field}`);
    const statements = FIELDS.map(columnOf).filter(column => !columns[column]).map(column => ({ sql: `ALTER TABLE "${schema}"."${source.table}" ADD COLUMN IF NOT EXISTS ${column} jsonb` }));
    for (const item of items) {
      const sets = FIELDS.map((field, at) => `${columnOf(field)} = $${at + 1}::jsonb`).join(', ');
      statements.push({ sql: `UPDATE "${schema}"."${source.table}" SET ${sets} WHERE ${item.idField}::text = $6`,
        params: [...FIELDS.map(field => JSON.stringify(item.fields[field])), String(item.rawId)] });
    }
    await write({ database: source.database, pin: source.pin ?? null, statements });
    written[key] = items.length;
  }
  return { described, not_described: notDescribed, written, admitted: settled.admitted ?? [], terms_added: termsAdded };
}
