// tools/cross-techniques-with-a-goal/do-work/cross-the-library.mjs
//
// Purpose
//   Crosses a person's whole library with several goals at once, on their own computer, so a workflow step does in one
//   run what was written by hand each time (read every library source, shape the rows, load the vocabulary, cross each
//   goal). One JSON request on standard input, { result } (or { error }) on the last line:
//     { cli,                                                         the command the person installed (it names their door)
//       (no program is ever an input: this computer's run-sql settings name its local SQL reader (local_reader), run-sql-in-my-database's sql-reader.mjs; without it the SQL goes through `cli`
//       sources: [{ database, schema?, table, where?, computer? }],   the library row of the person's where_each_kind_lives map
//       map?: { database, pin? },                                     or: read the sources from that map row in this database
//       goals: [{ id, goal, constraints? }],                          (none when list_only)
//       list_only?: true,                                             only read and list the rows: no crossing, no vocabulary
//       describe?: { models, vocabulary_file, concurrency? },         first give crossing fields to the rows that lack them
//                                                                     (describe-the-library.mjs), written back onto each row
//       vocabulary: { database, pin? } | vocabulary_file,             the person's crossing vocabulary rows (vocabulary-rows.mjs), or a file of it
//       cache_folder,                                                 where shaped rows and crossings are kept by digest
//       model?: { job? } }                                            what tool:ask-a-model is asked as
//   -> { rows_digest, read: { <source>: n }, crossed_rows: [id], not_crossed: [{ id, why }],
//        crossings: [{ id, goal, techniques, pairs, ruled_out, unknown, cached, seconds }],
//        rows: [{ id, kind, has_crossing_fields }],                  every row read, crossed or not (kind is its table)
//        described?: { described, not_described, written } }         with describe: what was described and written back
//
// Non-negotiable invariants
//   1. No source, table, field, person or goal is named here: the sources and goals are the caller's, how a row is read is
//      DATA (library-reading.json), the crossing is cross.mjs with technique-conventions.json.
//   2. Every row of every source is read (page by page until a page comes back short) and accounted for: a row holding
//      the crossing fields is crossed; only the
//      fields a row is read by (library-reading.json) are asked for; any other is listed in not_crossed with why. Never a sample.
//   3. Each source's rows are kept by the source's content digest (its row count and the md5 of its rows, read in one
//      query), the crossed rows by their content digest (BLAKE3 of the shaped rows and the vocabulary), and each crossing
//      by the digest of those rows, its goal and its constraints: an unchanged source is not read again, the same library
//      and goal cross once, and a changed row gives a new digest and a new crossing.
//   4. The rows are read and written by the person's own SQL reader on this computer (local_reader in the computer's run-sql settings, sql-reader.mjs: the code and
//      the vault's reader are here, so no door is asked and no reply has a size limit), else through the person's own
//      tool:run-sql-in-my-database (their installed command, input `cli`), never a login of this file's; the writer is the
//      person's tool:ask-a-model. No key is read here.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { crossTechniquesWithAGoal } from './cross.mjs';
import { describeRows, isStale, stampOf, stampRows } from './describe-the-library.mjs';
import { refuseAProgramInTheInput, throughTheReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';
import { keepFile } from './keep-a-file.mjs';
import { readVocabulary } from './vocabulary-rows.mjs';
import { localModelSettings } from '../../models-on-this-computer/read-data/models-on-this-computer.mjs';
import { writer } from './meaning.mjs';
import { sourceText } from './say-why.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const json = file => JSON.parse(readFileSync(file, 'utf8'));
export const READING = json(path.join(HERE, 'library-reading.json'));
const CONVENTIONS = json(path.join(HERE, 'technique-conventions.json'));
const digest = value => makeHashCodeHexFromBytes(new TextEncoder().encode(JSON.stringify(value)));
// Only changes to the crossing implementation or its writer should invalidate
// otherwise identical work. Source and vocabulary content are checked separately.
const crossingRevision = digest(['cross.mjs', 'meaning.mjs', 'vocabulary.mjs'].map(name =>
  makeHashCodeHexFromBytes(readFileSync(path.join(HERE, name)))));

function complete(result) {
  return Array.isArray(result?.unadapted) && !result.unadapted.length && !result.batch_errors?.length;
}

function cachedCrossing(file, key) {
  try {
    const saved = json(file);
    if (complete(saved?.result) && saved.check === digest([key, saved.result])) return saved.result;
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
  }
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const keep = (file, value) => keepFile(file, JSON.stringify(value));

/** The person's installed command `cli`, run with `args` and `input` on standard input; its answer is the JSON after its first line. */
export const commandOf = cli => (args, input) => {
  if (typeof cli !== 'string' || !/^[A-Za-z0-9._-]+$/.test(cli)) return Promise.reject(new Error('cli is the command the person installed (one word).'));
  return new Promise((resolve, reject) => {
    const child = execFile(cli, args, { maxBuffer: 1 << 28 }, (error, stdout, stderr) => {
      const text = String(stdout);
      const at = text.indexOf('{');
      if (at < 0) return reject(new Error((text + stderr).trim().slice(-400) || error?.message || `${cli} gave no answer`));
      try { resolve(JSON.parse(text.slice(at))); } catch (bad) { reject(bad); }
    });
    child.stdin.end(JSON.stringify(input));
  });
};

/** One SQL read of the person's own database: { database, sql, pin? } -> rows. A read changes nothing, so one whose
 *  outcome the door could not tell (a lost answer) is asked again, up to three times. */
export async function readRows({ database, sql, pin = null }, run) {
  let answer;
  for (let attempt = 1; ; attempt++) {
    try { answer = await run(['run-an-engine-operation', 'tools:run', '-', ...(pin ? ['--pin', pin] : [])], { tool: 'tool:run-sql-in-my-database', input: { database, sql } }); break; }
    catch (error) { if (attempt >= 3) throw error; }
  }
  const result = answer.result ?? answer;
  if (answer.error || result.error) throw new Error(`${database}: ${JSON.stringify(answer.error ?? result.error).slice(0, 300)}`);
  if (!Array.isArray(result.rows)) throw new Error(`${database}: missing SQL rows`);
  return result.rows;
}

/** One write to the person's own database, committed: { database, statements, pin? } -> the tool's answer. The SQL tool takes 1
 *  to 200 statements a call, so the statements go 200 at a time, each batch committed; a statement writes only its own row's
 *  fields, so a later batch failing leaves only whole rows written. */
export async function writeRows({ database, statements, pin = null }, run) {
  const all = statements ?? [];
  let result = { rows: [] };
  for (let at = 0; at < all.length; at += READING.statements_per_call) {
    const answer = await run(['run-an-engine-operation', 'tools:run', '-', ...(pin ? ['--pin', pin] : [])], { tool: 'tool:run-sql-in-my-database', input: { database, statements: all.slice(at, at + READING.statements_per_call), then: 'commit' } });
    result = answer.result ?? answer;
    const refused = answer.error ?? result.error ?? (result.rows ?? []).find(row => row?.error)?.error;
    if (refused) throw new Error(`${database}: ${JSON.stringify(refused).slice(0, 300)}`);
  }
  return result;
}

/** A source's computer as a pin: the first word of the map's `computer` (for example "my-server (1.2.3.4, host)"). */
const pinOf = source => (typeof source.computer === 'string' && source.computer.trim() ? source.computer.trim().split(/\s+/)[0] : null);
const list = value => (typeof value === 'string' ? (() => { try { return JSON.parse(value); } catch { return null; } })() : value);
const first = (row, fields) => fields.map(field => row[field]).find(value => (typeof value === 'string' && value.trim()) || typeof value === 'number');
const firstSourceWords = (row, reading) => {
  const limits = { ...CONVENTIONS.reading, max_chars: reading.words_max_chars };
  for (const field of reading.words_fields) {
    const words = sourceText(row[field], limits);
    if (words) return words;
  }
  return '';
};

/** One library row as a crossing row, or why it cannot be crossed. */
export function crossingRow(row, source, reading = READING) {
  const raw = first(row, reading.id_fields);
  if (raw === undefined) return { why: 'the row has no id field' };
  const schemaPart = source.schema && source.schema !== 'public' ? `${source.schema}.` : '';
  const prefix = reading.id_form.replace('{database}', source.database).replace('{schema_part}', schemaPart).replace('{table}', source.table).replace('{id}', '');
  const id = String(raw).startsWith(prefix) ? String(raw) : `${prefix}${raw}`;
  // A crossing field kept beside a table's own column of the same name is read from crossing_<field> first.
  const fields = Object.fromEntries(reading.crossing_fields.map(field => [field, list(row[`crossing_${field}`] ?? row[field])]));
  const missing = reading.required.filter(field => !Array.isArray(fields[field]) || !fields[field].length);
  if (missing.length) return { id, why: `no ${missing.join(' or ')}` };
  // A description kept with a stamp (describe-the-library invariant 5) holds only while the row's words and the describer are those it was made from.
  if (isStale(row, reading)) return { id, why: 'its words or the describer changed since it was described', stale: true };
  return { id, row: {
    id, name: String(first(row, reading.name_fields) ?? raw).slice(0, reading.name_max_chars),
    description: firstSourceWords(row, reading),
    mechanism: fields.mechanism, operates_on: fields.operates_on,
    needs: Array.isArray(fields.needs) ? fields.needs.filter(need => need && typeof need === 'object') : [],
    produces: Array.isArray(fields.produces) ? fields.produces : [],
    from_medium: typeof fields.from_medium === 'string' ? fields.from_medium : String(fields.from_medium ?? ''),
  } };
}

function filterOf(source) {
  for (const part of [source.schema ?? 'public', source.table])
    if (typeof part !== 'string' || !IDENT.test(part)) throw new Error(`${part} is not a plain table name`);
  return source.where ? ` WHERE ${source.where}` : '';
}

// Keep the reader's concurrency bound for both version queries and cache misses.
async function eachLane(items, visit) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, READING.read_lanes) }, async () => {
    while (next < items.length) await visit(items[next++]);
  }));
}

// One statement snapshot per database and computer. UNION ALL has no ordering guarantee.
async function versions(items, read) {
  const groups = Map.groupBy(items, item => JSON.stringify([item.source.database, pinOf(item.source)]));
  await eachLane([...groups.values()], async group => {
    const { source } = group[0];
    const sql = group.map(({ source: s, where }, i) =>
      `SELECT count(*) AS n, md5(coalesce(string_agg(md5(to_jsonb(t)::text), '' ORDER BY md5(to_jsonb(t)::text)), '')) AS d, ${i} AS ordinal FROM "${s.schema ?? 'public'}"."${s.table}" t${where}`
    ).join('\nUNION ALL\n');
    const rows = await read({ database: source.database, pin: pinOf(source), sql });
    const seen = new Set();
    for (const { ordinal, n, d } of rows) {
      if (!Number.isInteger(ordinal) || !group[ordinal] || seen.has(ordinal) || !/^\d+$/.test(n)
          || !Number.isSafeInteger(Number(n)) || typeof d !== 'string' || !d)
        throw new Error(`${source.database}: invalid source version`);
      seen.add(ordinal);
      const item = group[ordinal];
      const version = { n: Number(n), d };
      if (item.version && (item.version.n !== version.n || item.version.d !== d))
        throw new Error(`${item.source.table}: source changed during paging`);
      item.version = version;
    }
    if (seen.size !== group.length) throw new Error(`${source.database}: incomplete source versions`);
  });
}

function cachedRows(item, folder, reading) {
  const { source, where, version } = item;
  const key = digest([source.database, pinOf(source), source.schema ?? 'public', source.table, where, wantedFields(reading), version]);
  item.file = path.join(folder, `source-${key.slice(3, 35)}.json`);
  item.key = key;
  if (!existsSync(item.file)) return;
  try {
    const cached = json(item.file);
    if (Array.isArray(cached?.rows) && cached.rows.length === version.n && cached.check === digest([key, cached.rows]))
      item.rows = cached.rows;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

async function readSources(sources, { read, reading = READING, cacheFolder }) {
  const items = sources.map(source => ({ source, where: filterOf(source) }));
  if (cacheFolder) {
    await versions(items, read);
    for (const item of items) cachedRows(item, cacheFolder, reading);
  }
  const misses = items.filter(item => !item.rows);
  await eachLane(misses, async item => {
    item.rows = await pages(item.source, item.where, { read, reading });
    if (item.version && item.rows.length !== item.version.n) throw new Error(`${item.source.table}: incomplete source rows`);
  });
  if (cacheFolder && misses.length) {
    await versions(misses, read);
    for (const { file, key, rows } of misses) keep(file, { rows, check: digest([key, rows]) });
  }
  return items.map(item => item.rows);
}

export async function sourceRows(source, options = {}) {
  return (await readSources([source], options))[0];
}

/** The row's own fields the reading needs (its id, name, words and crossing fields), never the rest of the row. */
const wantedFields = reading => {
  const fields = [...new Set([reading.stamp_field, ...reading.id_fields, ...reading.name_fields, ...reading.words_fields, ...reading.crossing_fields, ...reading.crossing_fields.map(field => `crossing_${field}`)])];
  for (const field of fields) if (!IDENT.test(field)) throw new Error(`${field} is not a plain field name`);
  return fields;
};

/** Pages of rows: a page shorter than asked ends the source. */
async function pages(source, where, { read, reading }) {
  const rows = [];
  const keys = wantedFields(reading).map(field => `'${field}'`).join(', ');
  const size = reading.page_rows;
  for (let offset = 0; ;) {
    const page = await read({ database: source.database, pin: pinOf(source),
      sql: `SELECT (SELECT coalesce(jsonb_object_agg(k, v), '{}'::jsonb) FROM jsonb_each(to_jsonb(t)) AS e(k, v) WHERE k = ANY (ARRAY[${keys}])) AS row FROM "${source.schema ?? 'public'}"."${source.table}" t${where} ORDER BY to_jsonb(t)::text LIMIT ${size} OFFSET ${offset}` });
    rows.push(...page.map(item => (typeof item.row === 'string' ? JSON.parse(item.row) : item.row)));
    if (page.length < size) return rows;
    offset += size;
  }
}

/** The whole tool (see Purpose). `deps` are seams for tests: read, write, now, and home (where the run-sql settings are read). */
export async function crossTheLibrary(input, deps = {}) {
  const { goals, vocabulary_file: vocabularyFile, cache_folder: cacheFolder } = input ?? {};
  const listOnly = input?.list_only === true;
  const account = commandOf(input?.cli);
  refuseAProgramInTheInput(input);
  const run = throughTheReader(account, deps.home);
  const read = deps.read ?? (request => readRows(request, run));
  let sources = input?.sources;
  if (!sources && input?.map?.database) {
    const [row] = await read({ database: input.map.database, pin: input.map.pin ?? null, sql: "SELECT sources FROM public.where_each_kind_lives WHERE kind = 'library'" });
    sources = list(row?.sources);
  }
  if (!Array.isArray(sources) || !sources.length) throw new Error('sources are the library row of the person\'s where_each_kind_lives map: [{ database, schema, table, where? }].');
  if (!listOnly && (!Array.isArray(goals) || !goals.length || goals.some(goal => !goal?.id || !goal?.goal))) throw new Error('goals are [{ id, goal, constraints? }], at least one.');
  if (!listOnly && !input?.vocabulary?.database && (!vocabularyFile || !existsSync(vocabularyFile))) throw new Error('vocabulary is { database } (the person\'s crossing vocabulary rows), or vocabulary_file a file of it on this computer.');
  if (!cacheFolder) throw new Error('cache_folder is where the crossed rows and crossings are kept by digest.');
  mkdirSync(cacheFolder, { recursive: true });
  const vocabulary = listOnly ? { vocabularies: {} } : input?.vocabulary?.database ? await readVocabulary({ ...input.vocabulary, vectors: false }, { read, cacheFolder }) : json(vocabularyFile);
  const terms = Object.fromEntries(Object.entries(vocabulary.vocabularies).map(([name, voc]) => [name,
    { ...(Array.isArray(voc) ? {} : voc), terms: (Array.isArray(voc) ? voc : voc.terms ?? []).map(({ vector: _vector, ...term }) => term) }]));
  const lexicon = { ...vocabulary, vocabularies: terms };
  const readCounts = {}, crossed = [], notCrossed = [], listed = [];
  // Sources are read a few at a time (READING.read_lanes): ten reads at once through one door came back with outcomes it
  // could not tell (measured 2026-12-02 02:10 CST), one at a time each answered in about 1 s.
  const perSource = await readSources(sources, { read, cacheFolder });
  let described = null;
  if (input.describe) {
    // Only rows that cannot be crossed (no required crossing fields) are described (invariant 1 of describe-the-library).
    // A row that holds the fields but no stamp is stamped with its words as they are now, no model asked (a row read before stamps existed).
    const idOf = row => READING.id_fields.find(field => row[field] !== undefined && row[field] !== null);
    const lacking = perSource.map((rows, at) => ({ source: { ...sources[at], pin: pinOf(sources[at]) }, rows: rows.flatMap(row => {
      const made = crossingRow(row, sources[at]);
      const idField = idOf(row);
      return !made.row && made.id && idField ? [{ id: made.id, row, idField, rawId: row[idField] }] : [];
    }) })).filter(item => item.rows.length);
    const unstamped = perSource.flatMap((rows, at) => rows.flatMap(row => {
      const made = crossingRow(row, sources[at]);
      const idField = idOf(row);
      return made.row && !row[READING.stamp_field] && idField ? [{ source: { ...sources[at], pin: pinOf(sources[at]) }, id: made.id, row, idField, rawId: row[idField] }] : [];
    }));
    const write = deps.writeRows ?? (request => writeRows(request, run));
    const stamped = await stampRows(unstamped, { read, write });
    unstamped.forEach(item => { item.row[READING.stamp_field] = stampOf(item.row); });
    described = await describeRows({ sources: lacking, describe: input.describe }, { read, write, cacheFolder, ...(deps.describe ?? {}) });
    described.stamped = stamped;
    const fieldsOf = new Map(described.described.map(item => [item.id, item.fields]));
    perSource.forEach((rows, at) => rows.forEach(row => {
      const made = crossingRow(row, sources[at]);
      if (!made.row && fieldsOf.has(made.id)) Object.assign(row, fieldsOf.get(made.id), { [READING.stamp_field]: stampOf(row) });
    }));
  }
  perSource.forEach((rows, at) => {
    const source = sources[at];
    readCounts[`${source.database}.${source.schema ?? 'public'}.${source.table}`] = rows.length;
    for (const row of rows) {
      const made = crossingRow(row, source);
      if (made.id) listed.push({ id: made.id, kind: source.table, has_crossing_fields: Boolean(made.row) });
      if (made.row) crossed.push(made.row);
      else notCrossed.push({ id: made.id ?? null, why: made.why });
    }
  });
  crossed.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const rowsDigest = digest({ rows: crossed, vocabulary: lexicon });
  const rowsFile = path.join(cacheFolder, `rows-${rowsDigest.slice(3, 35)}.json`);
  const shaped = JSON.stringify({ rows: crossed });
  if (!existsSync(rowsFile) || readFileSync(rowsFile, 'utf8') !== shaped) keepFile(rowsFile, shaped);
  if (listOnly) return { rows_digest: rowsDigest, rows_file: rowsFile, read: readCounts, crossed_rows: crossed.map(row => row.id), not_crossed: notCrossed, crossings: [], rows: listed, ...(described ? { described } : {}) };
  // The writer is the one road (meaning.mjs): the job names the answer's length and time (default cross-the-library-writing), and an answer cut by
  // length or by the time limit says so in those words.
  const job = input.model?.job ?? 'cross-the-library-writing';
  const write = deps.write ?? writer({ job });
  const settings = localModelSettings();
  const owners = sources.map(source => [source.database, pinOf(source), source.schema ?? 'public', source.table, filterOf(source)]);
  const revision = digest([crossingRevision, owners, job, settings.jobs?.[job] ?? settings.jobs?.default, settings.answerers, settings.chat]);
  const now = deps.now ?? (() => Date.now());
  const crossings = await Promise.all(goals.map(async ({ id, goal, constraints = [] }) => {
    const key = digest({ rows: rowsDigest, goal, constraints, revision, conventions: CONVENTIONS });
    const file = path.join(cacheFolder, `cross-${key.slice(3, 35)}.json`);
    const started = now();
    const saved = cachedCrossing(file, key);
    if (saved) return { id, goal, ...saved, cached: true, seconds: 0 };
    if (!crossed.length) throw new Error('no library row holds the crossing fields, so nothing can be crossed (describe the rows first).');
    const result = await crossTechniquesWithAGoal({ goal, constraints, rows: crossed, vocabulary: lexicon, models: { write } }, CONVENTIONS);
    if (complete(result)) keep(file, { result, check: digest([key, result]) });
    return { id, goal, ...result, cached: false, seconds: Math.round((now() - started) / 100) / 10 };
  }));
  return { rows_digest: rowsDigest, rows_file: rowsFile, read: readCounts, crossed_rows: crossed.map(row => row.id), not_crossed: notCrossed, crossings, rows: listed, ...(described ? { described } : {}) };
}

if (process.argv[1] && startedAsThisProgram()) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    console.log(JSON.stringify({ result: await crossTheLibrary(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }));
  } catch (error) {
    console.log(JSON.stringify({ error: String(error?.message ?? error) }));
    process.exitCode = 1;
  }
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
