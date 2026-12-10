// Read a private take through the owner's current map and the existing readers.
const identifier = /^[a-z][a-z0-9_]*$/;
const identity = /^1f:[a-f0-9]{64}$/;

export function narrationTakeReader({ database, pursuit, maxBytes }, { readSql, openFiles }) {
  if (typeof database !== 'string' || !identifier.test(database) ||
      typeof pursuit !== 'string' || !pursuit ||
      !Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('Give the narration owner and byte limit.');
  let destination;
  let reader;
  const rows = async (sql, params) => {
    const answer = await readSql({ database, sql, params, read_only: true });
    if (answer.exit_code !== 0 || !Array.isArray(answer.result?.rows)) {
      throw new Error('The narration owner database did not answer the read.');
    }
    return answer.result.rows;
  };
  const sourceOf = async () => {
    const matches = await rows(`
      select current_database() as database, sources
      from public.where_each_kind_lives
      where kind = $1 and pursuit = $2
    `, ['voice_line', pursuit]);
    const [found] = matches;
    if (matches.length !== 1 || found.database !== database || !Array.isArray(found.sources)) {
      throw new Error('The owner map did not locate the narration row.');
    }
    const sources = found.sources.filter(source => source.writes === true && source.database === database &&
      source.writer === 'workflow:keep-a-thing' && source.where === "kind = 'voice_line'");
    const [source] = sources;
    if (sources.length !== 1 || !identifier.test(source.schema ?? '') || !identifier.test(source.table ?? '')) {
      throw new Error('The owner map did not name one writable narration source.');
    }
    return source;
  };
  return async ({ key, owner }) => {
    if (owner !== database || typeof key !== 'string' || !identity.test(key)) return null;
    const { schema, table } = await (destination ??= sourceOf());
    const [row] = await rows(`
      select identity, facts
      from "${schema}"."${table}"
      where kind = 'voice_line' and facts->>'take_key' = $1
        and facts->'private' = 'true'::jsonb and facts->'matched_stored_bytes' = 'true'::jsonb
        and facts->'pace_ok' = 'true'::jsonb and facts->'read_back'->'ok' = 'true'::jsonb
      order by made_at desc, id desc
      limit 1
    `, [key]);
    if (!row || !identity.test(row.identity ?? '') ||
        !Number.isSafeInteger(row.facts?.bytes) || row.facts.bytes <= 0 || row.facts.bytes > maxBytes ||
        row.facts.word_timing?.source !== row.identity) return null;
    const { bytes, voice_model, read_back, pace_ok, seconds, sample_rate, made_on, file_name, word_timing } = row.facts;
    const read = await (reader ??= openFiles());
    const { total, bytes: audio } = await read(row.identity, 0, bytes);
    if (total !== bytes) return null;
    return {
      take_key: key, owner: database, file: row.identity, bytes, audio, timing: word_timing,
      voice_model, read_back, pace_ok, seconds, sample_rate, made_on, name: file_name,
    };
  };
}
