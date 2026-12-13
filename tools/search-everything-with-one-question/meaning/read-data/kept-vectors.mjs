// tools/search-everything-with-one-question/meaning/read-data/kept-vectors.mjs
//
// Purpose
//   The kept-vectors lane of the one search: rows an owner keeps in its own database (a moment of a recording, a timed
//   transcript segment, any row with words) are searched by meaning with vectors that were made once and kept in a
//   vector column of the owner's own table, never made again per question. An index is one semantic-index-descriptor
//   row in the owner's database whose facts carry `kept_vectors` (shape below). Nothing here names an owner, a table or
//   a model: all of it is the descriptor's DATA and read-data/settings.json.
//
//   descriptor facts: {
//     index_id, model_id, place?: 'said' | 'seen' | 'written',
//     kept_vectors: {
//       table, id, text,                       the owner's table, its id column and the column holding the words
//       vector_column, digest_column,          where the vector and the digest (md5) of the words it was made from are kept
//       joins?: [{ table, alias, on: [their_column, our_column] }],
//       points_to: { file, name?, start?, end? }  each { column, alias? } (alias t is the descriptor's own table)
//       seconds_per_unit?: number               start/end times the unit (0.001 for milliseconds); 1 when absent
//       only_rows_matching?: { [column]: [exact text values] }, // optional data-defined row membership
//       embedding_form?: 'document_form' | 'raw_form', // verify against current stored vectors before making more
//       only_rows_with?: [column]               columns a row must hold (not null) to belong to the index
//     }
//   }
//
// How one question is answered: the question is made a vector once per text model (settings `text_encoders`, or a
// `query_vectors` entry the caller handed in), then each owner database is asked ONCE: a rolled-back transaction makes a
// temporary function that reads the descriptor rows and runs one nearest-vectors query per descriptor (its vector column,
// cosine distance), and answers the hits and, per descriptor, how many rows have no vector made from their current words
// (`missing`). The database is reached only through the host's run of tool:run-sql-in-my-database.
//
// How vectors are kept (refreshKeptVectors): the vector and digest columns are added when absent (with an HNSW cosine
// index), then only rows whose words have no vector, or whose words changed since (digest differs), are embedded with the
// model's document form and written back. A refresh of an index already kept embeds nothing.

const IDENT = /^[a-z_][a-z0-9_]*$/;
const ident = (value, what) => {
  if (typeof value !== 'string' || !IDENT.test(value)) throw Object.assign(new Error(`${what} must be a plain lower-case name, not ${JSON.stringify(value)}.`), { code: 'bad_descriptor' });
  return value;
};
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

// The answer of a tool run, the way the host hands it (host.run gives the result; a CLI host may give the whole answer).
const resultOf = answer => (answer && typeof answer === 'object' && 'result' in answer && !('rows' in answer) ? answer.result : answer);

// One text model's vectors for texts, in the form its DATA names ({text} replaced), from its Ollama-style endpoint.
export async function embedTexts(encoder, texts, form = 'query_form', fetchImpl = globalThis.fetch) {
  const shaped = texts.map(text => (encoder[form] ?? '{text}').replace('{text}', () => String(text)));
  const response = await fetchImpl(`${encoder.endpoint.replace(/\/$/, '')}/api/embed`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: encoder.model_id, input: shaped, keep_alive: encoder.keep_alive ?? '30m', truncate: true }),
  }).catch(error => { throw fail('encoder_unreachable', `${encoder.model_id} at ${encoder.endpoint} did not answer: ${error.message}`); });
  if (!response.ok) throw fail('encoder_refused', `${encoder.model_id} answered ${response.status}.`);
  const { embeddings, model } = await response.json();
  if (typeof model === 'string' && model.replace(/:latest$/, '') !== encoder.model_id.replace(/:latest$/, '')) {
    throw fail('query_model_mismatch', `Asked for ${encoder.model_id}, but ${model} answered.`);
  }
  if (!Array.isArray(embeddings) || embeddings.length !== texts.length || embeddings.some(vector => !Array.isArray(vector) || vector.length !== encoder.dims || !vector.every(Number.isFinite))) {
    throw fail('query_model_mismatch', `${encoder.model_id} did not answer ${texts.length} vectors of ${encoder.dims} numbers.`);
  }
  return embeddings;
}

// Six significant digits keep every cosine the same to the fifth place and a vector near 7 KB (768 numbers).
const vectorText = vector => `[${vector.map(value => Number(value.toPrecision(6))).join(',')}]`;

// The temporary function each owner database runs for one question: DATA-driven, made and dropped in one rolled-back
// transaction. Its descriptor table, facts column and kind come from settings, quoted as names here.
function searchFunction(where) {
  const table = ident(where.descriptor_table, 'kept_vectors.descriptor_table');
  const facts = ident(where.facts_column, 'kept_vectors.facts_column');
  const kind = ident(where.kind_column, 'kept_vectors.kind_column');
  return `create function pg_temp.search_kept_vectors(queries jsonb, k int, descriptor_kind text, only_ids jsonb, only_tables jsonb) returns setof jsonb language plpgsql as $f$
declare d record; kv jsonb; j jsonb; joins text; per float8; q text; n bigint; row_filter text; c text;
  ref text; file_ref text; name_ref text; start_ref text; end_ref text; matching record; quoted_matches text;
begin
  for d in select x.${facts} as facts from ${table} x where x.${kind} = descriptor_kind and x.${facts} ? 'kept_vectors'
      and queries ? (x.${facts}->>'model_id') and (only_ids is null or only_ids ? (x.${facts}->>'index_id'))
      and (only_tables is null or only_tables ? (x.${facts}->'kept_vectors'->>'table')) loop
    begin
      kv := d.facts->'kept_vectors';
      joins := '';
      for j in select * from jsonb_array_elements(coalesce(kv->'joins', '[]'::jsonb)) loop
        joins := joins || format(' left join %I %I on %I.%I = t.%I', j->>'table', j->>'alias', j->>'alias', j->'on'->>0, j->'on'->>1);
      end loop;
      per := coalesce((kv->>'seconds_per_unit')::float8, 1);
      row_filter := '';
      for c in select * from jsonb_array_elements_text(coalesce(kv->'only_rows_with', '[]'::jsonb)) loop
        row_filter := row_filter || format(' and t.%I is not null', c);
      end loop;
      for matching in select * from jsonb_each(coalesce(kv->'only_rows_matching', '{}'::jsonb)) loop
        if jsonb_typeof(matching.value) <> 'array' or jsonb_array_length(matching.value) = 0 or exists (select 1 from jsonb_array_elements(matching.value) value where jsonb_typeof(value) <> 'string') then
          raise exception 'only_rows_matching values must be nonempty arrays of strings';
        end if;
        select string_agg(format('%L', value), ',') into quoted_matches from jsonb_array_elements_text(matching.value) value;
        row_filter := row_filter || format(' and (t.%I)::text = any(array[%s]::text[])', matching.key, quoted_matches);
      end loop;
      file_ref := format('(%I.%I)::text', coalesce(kv->'points_to'->'file'->>'alias', 't'), kv->'points_to'->'file'->>'column');
      name_ref := case when kv->'points_to' ? 'name' then format('(%I.%I)::text', coalesce(kv->'points_to'->'name'->>'alias', 't'), kv->'points_to'->'name'->>'column') else 'null' end;
      start_ref := case when kv->'points_to' ? 'start' then format('(%I.%I)::text', coalesce(kv->'points_to'->'start'->>'alias', 't'), kv->'points_to'->'start'->>'column') else 'null' end;
      end_ref := case when kv->'points_to' ? 'end' then format('(%I.%I)::text', coalesce(kv->'points_to'->'end'->>'alias', 't'), kv->'points_to'->'end'->>'column') else 'null' end;
      q := format($q$select jsonb_build_object('index_id', %L, 'place', %L, 'row', (t.%I)::text, 'text', left((t.%I)::text, 400),
          'file', %s, 'name', %s,
          'start', case when %s ~ '^-?[0-9]+(\\.[0-9]+)?$' then (%s)::float8 * %s end,
          'end', case when %s ~ '^-?[0-9]+(\\.[0-9]+)?$' then (%s)::float8 * %s end,
          'score', 1 - (t.%I <=> $1::vector))
        from %I t%s where t.%I is not null and t.%I is not distinct from md5((t.%I)::text)%s order by t.%I <=> $1::vector limit $2$q$,
        d.facts->>'index_id', coalesce(d.facts->>'place', 'said'), kv->>'id', kv->>'text', file_ref, name_ref,
        start_ref, start_ref, per, end_ref, end_ref, per, kv->>'vector_column',
        kv->>'table', joins, kv->>'vector_column', kv->>'digest_column', kv->>'text', row_filter, kv->>'vector_column');
      return query execute q using queries->>(d.facts->>'model_id'), k;
      execute format('select count(*) from %I t where coalesce((t.%I)::text, '''') <> '''' and (t.%I is null or t.%I is distinct from md5((t.%I)::text))%s',
        kv->>'table', kv->>'text', kv->>'vector_column', kv->>'digest_column', kv->>'text', row_filter) into n;
      return next jsonb_build_object('index_id', d.facts->>'index_id', 'missing', n);
    exception when others then
      return next jsonb_build_object('index_id', d.facts->>'index_id', 'error', sqlerrm);
    end;
  end loop;
end $f$`;
}

// The owner databases and tables an owner's map names for the kinds a search reads: the map's rows (settings.kept_vectors.map:
// its table, kind and sources columns, and the kinds) in the database `map_in`, each source with a database giving that
// database and its table. [{ database, computer?, tables: [table, ...] }], one per database, in the map's order.
export async function placesFromMap({ map_in: mapIn, computer = null }, { host, settings }) {
  if (typeof host?.run !== 'function') throw fail('no_database_reach', 'This run cannot run tool:run-sql-in-my-database, so it cannot read the owner map.');
  const map = settings.kept_vectors.map;
  const table = ident(map.table, 'kept_vectors.map.table'), kind = ident(map.kind_column, 'kept_vectors.map.kind_column'), sources = ident(map.sources_column, 'kept_vectors.map.sources_column');
  const answer = resultOf(await host.run(settings.kept_vectors.sql_tool, { database: mapIn,
    sql: `select s->>'database' as database, s->>'table' as source_table from ${table} w, jsonb_array_elements(w.${sources}) s where w.${kind} = any($1::text[]) and s->>'database' is not null and s->>'table' is not null`,
    params: [map.kinds] }, { pin: computer }));
  const places = new Map();
  for (const row of answer?.rows ?? []) {
    const place = places.get(row.database) ?? { database: row.database, ...(computer ? { computer } : {}), tables: [] };
    if (!place.tables.includes(row.source_table)) place.tables.push(row.source_table);
    places.set(row.database, place);
  }
  return [...places.values()];
}

// The rows of the given recordings in every place `places` names (placesFromMap's answer), read the way each place's own
// kept-vectors descriptors describe them: the descriptor names the table, its id and text columns, the joins, and which
// columns point to the recording, its name, start and end (with seconds_per_unit), and its membership filters. Each
// descriptor over a named table is one select limited to the recordings (a parameter, never SQL); a row two descriptors
// share comes back once. Answers { records: [{ id: "DATABASE.TABLE:ROW_ID", type: TABLE, index_id: the descriptor's index, value: the row, plus media,
// name, start_s, end_s and text from the descriptor's columns }], unread: [{ database, table?, reason }] }: a mapped
// table no descriptor describes, or a database that cannot be read, is named in unread, never filled from another place.
export async function rowsOfRecordings({ places, recordings }, { host, settings }) {
  if (typeof host?.run !== 'function') throw fail('no_database_reach', 'This run cannot run tool:run-sql-in-my-database, so it cannot read the mapped places.');
  if (!Array.isArray(recordings) || !recordings.length || !recordings.every(item => typeof item === 'string' && item)) throw fail('no_recordings', 'recordings is required: the Files identities whose rows are read.');
  const where = settings.kept_vectors;
  const [table, facts, kind] = [ident(where.descriptor_table, 'descriptor_table'), ident(where.facts_column, 'facts_column'), ident(where.kind_column, 'kind_column')];
  const records = new Map();
  const unread = [];
  await Promise.all((places ?? []).map(async place => {
    const run = body => host.run(where.sql_tool, { database: place.database, ...body }, { pin: place.computer ?? null }).then(resultOf);
    try {
      const found = await run({ sql: `select ${facts}::jsonb as facts from ${table} where ${kind} = $1 and ${facts}::jsonb ? 'kept_vectors'`, params: [where.kind] });
      const descriptors = (found?.rows ?? []).map(row => typeof row.facts === 'string' ? JSON.parse(row.facts) : row.facts).map(given => ({ ...given.kept_vectors, index_id: given.index_id ?? null }));
      const tables = Array.isArray(place.tables) ? place.tables : [...new Set(descriptors.map(kv => kv.table))];
      for (const mapped of tables) {
        const over = descriptors.filter(kv => kv.table === mapped && kv.points_to?.file?.column);
        if (!over.length) {
          // A table a descriptor joins (a header table such as the entries of segments) is read through that descriptor.
          if (descriptors.some(kv => (kv.joins ?? []).some(join => join.table === mapped))) continue;
          const known = where.map.not_read_by_words?.[mapped];
          unread.push({ database: place.database, table: mapped, reason: known ?? 'no kept-vectors descriptor in this database says which column names the recording' });
          continue;
        }
        for (const kv of over) {
          const t = ident(kv.table, 'table');
          const aliases = new Set(['t']);
          const joins = (kv.joins ?? []).map(join => {
            const alias = ident(join.alias, 'joins.alias');
            aliases.add(alias);
            return ` left join ${ident(join.table, 'joins.table')} ${alias} on ${alias}.${ident(join.on?.[0], 'joins.on')} = t.${ident(join.on?.[1], 'joins.on')}`;
          }).join('');
          const ref = point => {
            if (!point?.column) return 'null';
            const alias = ident(point.alias ?? 't', 'points_to.alias');
            if (!aliases.has(alias)) throw fail('bad_descriptor', `points_to names the alias ${alias}, which no join makes.`);
            return `(${alias}.${ident(point.column, 'points_to.column')})::text`;
          };
          const number = point => `case when ${ref(point)} ~ '^-?[0-9]+(\\.[0-9]+)?$' then (${ref(point)})::float8 * $2::float8 end`;
          const membership = rowConditions(kv, 't.', 3);
          const answer = await run({ sql: `select ((to_jsonb(t) - $3::text[]) || jsonb_build_object('media', ${ref(kv.points_to.file)}, 'name', ${ref(kv.points_to.name)}, 'start_s', ${number(kv.points_to.start)}, 'end_s', ${number(kv.points_to.end)}, 'text', (t.${ident(kv.text, 'text')})::text))::text as value, (t.${ident(kv.id, 'id')})::text as row_id from ${t} t${joins} where ${ref(kv.points_to.file)} = any($1::text[])${membership.sql}`,
            params: [recordings, Number(kv.seconds_per_unit ?? 1), [kv.vector_column, kv.digest_column].filter(Boolean), ...membership.params] });
          for (const row of answer?.rows ?? []) {
            const id = `${place.database}.${t}:${row.row_id}`;
            if (records.has(id)) continue;
            records.set(id, { id, type: t, ...(kv.index_id ? { index_id: kv.index_id } : {}), value: JSON.parse(row.value) });
          }
        }
      }
    } catch (error) { unread.push({ database: place.database, reason: error.message }); }
  }));
  return { records: [...records.values()], unread };
}

// One question over every kept-vectors index of the owner databases named in `places` ([{ database, computer?, tables? }];
// with tables, only the descriptors over those tables):
// { hits: [{ index_id, place, row, text, file, name, start, end, score }], missing: [{ index_id, database, missing }],
//   errors: [{ database, index_id?, error }] }. `vectors` maps a model id to the question's vector.
export async function searchKeptVectors({ places, vectors, limit, index_ids = null }, { host, settings }) {
  if (typeof host?.run !== 'function') throw fail('no_database_reach', 'This run cannot run tool:run-sql-in-my-database, so it cannot ask the owner database.');
  const where = settings.kept_vectors;
  const answers = await Promise.all(places.map(async place => {
    try {
      const answer = resultOf(await host.run(where.sql_tool, {
        database: place.database,
        statements: [
          { sql: searchFunction(where) },
          { sql: 'select r from pg_temp.search_kept_vectors($1::jsonb, $2::int, $3::text, $4::jsonb, $5::jsonb) r', params: [JSON.stringify(Object.fromEntries(Object.entries(vectors).map(([model, vector]) => [model, vectorText(vector)]))), limit, where.kind, index_ids ? JSON.stringify(index_ids) : null, Array.isArray(place.tables) ? JSON.stringify(place.tables) : null] },
        ],
      }, { pin: place.computer }));
      const [made, asked] = answer?.rows ?? [];
      if (made?.error || asked?.error) return { database: place.database, error: made?.error ?? asked?.error };
      return { database: place.database, rows: (asked?.rows ?? []).map(row => (typeof row.r === 'string' ? JSON.parse(row.r) : row.r)) };
    } catch (error) { return { database: place.database, error: error.message }; }
  }));
  const hits = [], missing = [], errors = [];
  for (const answer of answers) {
    if (answer.error) { errors.push({ database: answer.database, error: answer.error }); continue; }
    for (const row of answer.rows) {
      if (row.error) errors.push({ database: answer.database, index_id: row.index_id, error: row.error });
      else if ('missing' in row) { if (Number(row.missing) > 0) missing.push({ database: answer.database, index_id: row.index_id, missing: Number(row.missing) }); }
      else hits.push({ ...row, database: answer.database });
    }
  }
  return { hits: hits.sort((a, b) => b.score - a.score), missing, errors };
}

// Make and keep the vectors of one owner database's kept-vectors indexes: columns added when absent, then only rows whose
// words have no vector from their current words are embedded (document form) and written. Answers per index how many rows
// were embedded and how long it took.
// Every row-selection and write uses the same data-defined membership. Values are parameters, never SQL.
function rowConditions(kv, qualifier = '', offset = 0) {
  let sql = (kv.only_rows_with ?? []).map(column => ` and ${qualifier}${ident(column, 'only_rows_with')} is not null`).join('');
  const params = [];
  const matching = kv.only_rows_matching ?? {};
  if (typeof matching !== 'object' || matching === null || Array.isArray(matching)) throw fail('bad_descriptor', 'only_rows_matching must map columns to arrays of exact strings.');
  for (const [column, values] of Object.entries(matching)) {
    if (!Array.isArray(values) || !values.length || !values.every(value => typeof value === 'string')) throw fail('bad_descriptor', 'only_rows_matching values must be nonempty arrays of strings.');
    params.push(values);
    sql += ` and (${qualifier}${ident(column, 'only_rows_matching')})::text = any($${offset + params.length}::text[])`;
  }
  return { sql, params };
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.every(Number.isFinite) || !b.every(Number.isFinite)) return -1;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return aa && bb ? dot / Math.sqrt(aa * bb) : -1;
}

// Confirm a few current saved vectors against the actual encoder before making new vectors.
// If neither supported form agrees, keep all existing vectors untouched.
async function verifiedForm(encoder, kv, samples, fetchImpl) {
  const declared = kv.embedding_form;
  if (declared && !['document_form', 'raw_form'].includes(declared)) throw fail('bad_descriptor', 'embedding_form must be document_form or raw_form.');
  if (!samples.length) return declared ?? 'document_form';
  const forms = declared ? [declared] : ['document_form', 'raw_form'];
  const kept = samples.map(row => typeof row.kept === 'string' ? JSON.parse(row.kept) : row.kept);
  for (const form of forms) {
    const vectors = await embedTexts(encoder, samples.map(row => row.text), form, fetchImpl);
    if (vectors.every((vector, i) => cosine(vector, kept[i]) >= 0.99999)) return form;
  }
  throw fail('existing_vector_form_mismatch', `The current ${encoder.model_id} does not reproduce the existing vectors for this index; no new vectors were written.`);
}

export async function refreshKeptVectors({ database, computer, index_ids = null, batch = 128, max_batches = null }, { host, settings, fetchImpl }) {
  if (!Number.isSafeInteger(batch) || batch < 1 || (max_batches !== null && (!Number.isSafeInteger(max_batches) || max_batches < 1))) throw fail('bad_batch', 'batch and max_batches must be positive whole numbers.');
  const where = settings.kept_vectors;
  const sql = async (body, then, tries = 0) => {
    let answer;
    try { answer = resultOf(await host.run(where.sql_tool, { database, ...body, ...(then ? { then } : {}) }, { pin: computer })); }
    catch (error) {
      if (tries < (where.busy_retries ?? 0) && /too many clients|connection/i.test(error.message)) { await new Promise(done => setTimeout(done, 2000 * (tries + 1))); return sql(body, then, tries + 1); }
      throw error;
    }
    return answer;
  };
  const table = ident(where.descriptor_table, 'descriptor_table');
  const facts = ident(where.facts_column, 'facts_column');
  const kind = ident(where.kind_column, 'kind_column');
  const found = await sql({ sql: `select ${facts} as facts from ${table} where ${kind} = $1 and ${facts} ? 'kept_vectors'`, params: [where.kind] });
  const done = [];
  for (const { facts: given } of found.rows) {
    const descriptor = typeof given === 'string' ? JSON.parse(given) : given;
    if (index_ids && !index_ids.includes(descriptor.index_id)) continue;
    const encoder = settings.text_encoders.find(item => item.model_id === descriptor.model_id);
    if (!encoder) { done.push({ index_id: descriptor.index_id, error: `no text encoder for ${descriptor.model_id} in settings` }); continue; }
    const kv = descriptor.kept_vectors;
    const [t, id, text, vec, digest] = [ident(kv.table, 'table'), ident(kv.id, 'id'), ident(kv.text, 'text'), ident(kv.vector_column, 'vector_column'), ident(kv.digest_column, 'digest_column')];
    const membership = rowConditions(kv);
    const pageMembership = rowConditions(kv, '', 1);
    const writeMembership = rowConditions(kv, 'p.', 3);
    const missing = `coalesce((${text})::text, '') <> '' and (${vec} is null or ${digest} is distinct from md5((${text})::text))`;
    const began = Date.now();
    await sql({ statements: [
      { sql: `alter table ${t} add column if not exists ${vec} vector(${Number(encoder.dims)}), add column if not exists ${digest} text` },
      { sql: `create index if not exists ${ident(`${t}_${vec}_cosine`.slice(0, 63), 'index name')} on ${t} using hnsw (${vec} vector_cosine_ops)` },
    ] }, 'commit');
    let embedded = 0, computed = 0, batches = 0, form = null, error = null;
    while (max_batches === null || batches < max_batches) {
      const page = await sql({ sql: `select (${id})::text as id, (${text})::text as text from ${t} where ${missing}${pageMembership.sql} order by ${id} limit $1`, params: [batch, ...pageMembership.params] });
      if (!page.rows.length) break;
      if (!form) {
        const samples = await sql({ sql: `select (${text})::text as text, (${vec})::text as kept from ${t} where coalesce((${text})::text, '') <> '' and ${vec} is not null and ${digest} = md5((${text})::text)${membership.sql} order by ${id} limit 3`, params: membership.params });
        try { form = await verifiedForm(encoder, kv, samples.rows, fetchImpl); }
        catch (e) { if (e.code !== 'existing_vector_form_mismatch') throw e; error = e.message; break; }
      }
      // Compute each exact text once per page; preserve each row's id and digest.
      const unique = [...new Set(page.rows.map(row => row.text))];
      const vectors = await embedTexts(encoder, unique, form, fetchImpl);
      const byText = new Map(unique.map((words, i) => [words, vectors[i]]));
      computed += unique.length;
      // Recheck words, membership and staleness at write time, and count committed rows only.
      const update = `with changed as (update ${t} p set ${vec} = v.vec::vector, ${digest} = md5(v.words) from (select unnest($1::text[]) as id, unnest($2::text[]) as vec, unnest($3::text[]) as words) v where (p.${id})::text = v.id and (p.${text})::text = v.words and (p.${vec} is null or p.${digest} is distinct from md5((p.${text})::text))${writeMembership.sql} returning 1) select count(*)::int as persisted from changed`;
      let part = { ids: [], vecs: [], words: [], bytes: 0 };
      const flush = async () => {
        if (part.ids.length) {
          const saved = await sql({ sql: update, params: [part.ids, part.vecs, part.words, ...writeMembership.params] });
          const persisted = Number(saved.rows?.[0]?.persisted);
          if (!Number.isSafeInteger(persisted) || persisted < 0 || persisted > part.ids.length) throw fail('write_readback_mismatch', 'The vector write did not report a valid committed row count.');
          embedded += persisted;
        }
        part = { ids: [], vecs: [], words: [], bytes: 0 };
      };
      for (const row of page.rows) {
        const vector = vectorText(byText.get(row.text));
        const bytes = Buffer.byteLength(row.id) + vector.length + Buffer.byteLength(row.text) + 64;
        if (part.bytes + bytes > where.request_bytes) await flush();
        part.ids.push(row.id); part.vecs.push(vector); part.words.push(row.text); part.bytes += bytes;
      }
      await flush();
      batches++;
    }
    const left = await sql({ sql: `select count(*)::bigint as remaining from ${t} where ${missing}${membership.sql}`, params: membership.params });
    done.push({ index_id: descriptor.index_id, embedded, computed, batches, remaining: Number(left.rows[0].remaining), ...(form ? { embedding_form: form } : {}), ...(error ? { error } : {}), seconds: Math.round((Date.now() - began) / 100) / 10 });
  }
  return { database, indexes: done };
}
