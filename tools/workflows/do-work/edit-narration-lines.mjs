// Fit the edit's coverage card to the existing narration workflow and its result.
import { pathToFileURL } from 'node:url';

export async function prepareEditNarration(input, readScript, readHearingModel = async () => undefined) {
  const { card, database, owner, script_identity, work_place, hear_model, kept_in, store, uses_store, models, speech_python } = input;
  const lines = (card ?? []).flatMap((item, index) =>
    ['redo', 'missing'].includes(item.verdict) && typeof item.say === 'string' && item.say.trim()
      ? [{ line: index + 1, id: item.line, text: item.say }]
      : []);
  if (!lines.length) return { lines, needed: false };
  if (!database || !work_place) throw new Error('Give the edit’s owner database and declared work place.');
  const found = await readScript({ database, identity: script_identity });
  if (found?.database !== database) throw new Error('The edit could not read its script in the named owner database.');
  const verdict = Object.values(found.facts?.coverage_cards ?? {}).find(item => item?.voice_verdict_id)?.voice_verdict_id;
  if (!Number.isSafeInteger(verdict)) throw new Error('The script row has no saved voice verdict for these words.');
  const model = hear_model || (owner ? await readHearingModel(kept_in?.database ?? store?.credential_name ?? store) : undefined);
  return {
    lines,
    needed: true,
    request: {
      work_place,
      kept_in,
      store,
      uses_store,
      models,
      speech_python,
      lines: lines.map(({ line, text }) => ({ line, text, verdict_id: verdict })),
      ...(typeof owner === 'string' && owner ? { take_owner: { database, pursuit: owner } } : {}),
      ...(typeof model === 'string' && model ? { hear_model: model } : {}),
    },
  };
}

export function collectEditNarration({ prepared, narration }) {
  if (prepared?.needed === false) return { voiced: [], skipped: 'No line on the card needs the clone.' };
  if (!Array.isArray(prepared?.lines) || !Array.isArray(narration?.lines)) {
    throw new Error('The narration workflow did not hand back its checked lines.');
  }
  const byLine = new Map(narration.lines.map(item => [item.line, item]));
  if (byLine.size !== narration.lines.length) throw new Error('The narration workflow returned a repeated line.');
  const voiced = prepared.lines.map(line => {
    const item = byLine.get(line.line);
    if (!item || item.text !== line.text || !/^1f:[0-9a-f]{64}$/.test(item.file ?? '')) {
      throw new Error(`The narration workflow kept no checked take of card line ${line.id}.`);
    }
    return {
      line: line.id, text: line.text, file: item.file, name: item.name, seconds: item.seconds,
      pace_wpm: item.pace_wpm, joined: item.joined === true,
      parts: (item.parts ?? []).map(({ file, name }) => ({ file, name })),
    };
  });
  return { voiced, status: 'completed' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (process.argv[2] === 'prepare') {
    let ask;
    const rows = async (database, sql, params) => {
      if (!ask) {
        const { keptReader, sqlReader } = await import(pathToFileURL(process.argv[3]).href);
        const argv = sqlReader();
        if (!argv) throw new Error('This computer has no owner database reader.');
        ask = keptReader(argv);
      }
      const reply = await ask({ database, sql, params, read_only: true });
      if (reply.exit_code !== 0 || !Array.isArray(reply.result?.rows)) throw new Error('An edit narration owner refused the read.');
      return reply.result.rows;
    };
    const answer = await prepareEditNarration(input,
      async ({ database, identity }) => (await rows(database,
        "select current_database() as database, facts from public.things where identity = $1 and kind = 'script' limit 1", [identity]))[0],
      async database => {
        if (!database) return undefined;
        const hearing = await rows(database, `
          select step #> '{config,input,argv,-1,transform,0,args,values}' as options
          from public.workflow_recipes
          cross join lateral jsonb_array_elements(definition->'uses') used
          cross join lateral jsonb_array_elements(used->'steps') step
          where recipe = $1 and used->>'id' = $2 and step->>'id' = any($3::text[])
        `, ['workflow:say-a-script-in-his-own-voice', 'workflow:say-a-script-in-his-own-voice:say-one', ['hear', 'hear-again', 'hear-again2']]);
        const defaults = hearing.map(({ options }) => options?.at(-1));
        return defaults.length === 3 && defaults.every(value => typeof value === 'string' && value === defaults[0])
          ? defaults[0] : undefined;
      });
    console.log(JSON.stringify(answer));
  } else if (process.argv[2] === 'collect') {
    console.log(JSON.stringify(collectEditNarration(input)));
  } else {
    throw new Error('Give the edit narration’s prepare or collect step.');
  }
}
