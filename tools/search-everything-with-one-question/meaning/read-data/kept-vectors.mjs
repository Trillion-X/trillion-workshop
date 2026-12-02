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
  const { embeddings } = await response.json();
  if (!Array.isArray(embeddings) || embeddings.length !== texts.length || embeddings.some(vector => !Array.isArray(vector) || vector.length !== encoder.dims)) {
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
  ref text; file_ref text; name_ref text; start_ref text; end_ref text;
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
      file_ref := format('(%I.%I)::text', coalesce(kv->'points_to'->'file'->>'alias', 't'), kv->'points_to'->'file'->>'column');
      name_ref := case when kv->'points_to' ? 'name' then format('(%I.%I)::text', coalesce(kv->'points_to'->'name'->>'alias', 't'), kv->'points_to'->'name'->>'column') else 'null' end;
      start_ref := case when kv->'points_to' ? 'start' then format('(%I.%I)::text', coalesce(kv->'points_to'->'start'->>'alias', 't'), kv->'points_to'->'start'->>'column') else 'null' end;
      end_ref := case when kv->'points_to' ? 'end' then format('(%I.%I)::text', coalesce(kv->'points_to'->'end'->>'alias', 't'), kv->'points_to'->'end'->>'column') else 'null' end;
      q := format($q$select jsonb_build_object('index_id', %L, 'place', %L, 'row', (t.%I)::text, 'text', left((t.%I)::text, 400),
          'file', %s, 'name', %s,
          'start', case when %s ~ '^-?[0-9]+(\\.[0-9]+)?$' then (%s)::float8 * %s end,
          'end', case when %s ~ '^-?[0-9]+(\\.[0-9]+)?$' then (%s)::float8 * %s end,
          'score', 1 - (t.%I <=> $1::vector))
        from %I t%s where t.%I is not null%s order by t.%I <=> $1::vector limit $2$q$,
        d.facts->>'index_id', coalesce(d.facts->>'place', 'said'), kv->>'id', kv->>'text', file_ref, name_ref,
        start_ref, start_ref, per, end_ref, end_ref, per, kv->>'vector_column',
        kv->>'table', joins, kv->>'vector_column', row_filter, kv->>'vector_column');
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
export async function refreshKeptVectors({ database, computer, index_ids = null, batch = 128 }, { host, settings, fetchImpl }) {
  const where = settings.kept_vectors;
  // A database that is full for a moment (too many clients) is asked again after a pause, up to settings' retries.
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
    // only_rows_with: the columns a row must hold to belong to this index (a table that keeps other rows too); only
    // those rows get a vector, so the vector index holds exactly the index's rows.
    const only = (kv.only_rows_with ?? []).map(column => ` and ${ident(column, 'only_rows_with')} is not null`).join('');
    const began = Date.now();
    await sql({ statements: [
      { sql: `alter table ${t} add column if not exists ${vec} vector(${Number(encoder.dims)}), add column if not exists ${digest} text` },
      { sql: `create index if not exists ${ident(`${t}_${vec}_cosine`.slice(0, 63), 'index name')} on ${t} using hnsw (${vec} vector_cosine_ops)` },
    ] }, 'commit');
    let embedded = 0;
    for (;;) {
      const page = await sql({ sql: `select (${id})::text as id, (${text})::text as text from ${t} where coalesce((${text})::text, '') <> '' and (${vec} is null or ${digest} is distinct from md5((${text})::text))${only} order by ${id} limit $1`, params: [batch] });
      if (!page.rows.length) break;
      const vectors = await embedTexts(encoder, page.rows.map(row => row.text), 'document_form', fetchImpl);
      // Each row's digest is of the words that were embedded, so words changed meanwhile are embedded again next time.
      // One write stays under the door's request size (settings kept_vectors.request_bytes).
      const update = `update ${t} set ${vec} = v.vec::vector, ${digest} = md5(v.words) from (select unnest($1::text[]) as id, unnest($2::text[]) as vec, unnest($3::text[]) as words) v where (${t}.${id})::text = v.id`;
      let part = { ids: [], vecs: [], words: [], bytes: 0 };
      const flush = async () => { if (part.ids.length) await sql({ statements: [{ sql: update, params: [part.ids, part.vecs, part.words] }] }, 'commit'); part = { ids: [], vecs: [], words: [], bytes: 0 }; };
      for (const [at, row] of page.rows.entries()) {
        const vector = vectorText(vectors[at]);
        const bytes = Buffer.byteLength(row.id) + vector.length + Buffer.byteLength(row.text) + 64;
        if (part.bytes + bytes > where.request_bytes) await flush();
        part.ids.push(row.id); part.vecs.push(vector); part.words.push(row.text); part.bytes += bytes;
      }
      await flush();
      embedded += page.rows.length;
    }
    done.push({ index_id: descriptor.index_id, embedded, seconds: Math.round((Date.now() - began) / 100) / 10 });
  }
  return { database, indexes: done };
}
