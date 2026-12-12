// tools/check-stored-workflow-rows/test/fake-op.mjs
//
// A stand-in for the person's command in the tests: `node fake-op.mjs run-an-engine-operation METHOD - --pin PIN --json`, the input on standard
// input. It answers secrets:names and tools:run of tool:run-sql-in-my-database from the world file FAKE_OP_WORLD names:
//   {computers: {PIN: [connection names]}, roads: {"PIN/NAME": "server/database"}, databases: {"server/database":
//    {rows: [{recipe, text, then_text?}]} | {no_table: true} | {refused: "words"}}, limited: ["PIN/NAME" whose login may not
//    read the table], no_insert: ["PIN/NAME" whose login may read the table but not insert into it]}; a database may hold
//    save_refuses: {recipe: words} (what its save-time triggers say to that row saved as a new one, named save-check/ + recipe)
//    switches: {PIN: [wake]} answers wake:list {inputs: true, after?} two wakes a page, `next` the index after the page
//    (an input that does not ask for inputs is refused); a database
//    addresses: {"PIN/NAME": address} the address a road reaches its server by (default the server's name); no_server: ["PIN/NAME" whose
//    login may not read the server's identifier]; slow: {"PIN/NAME": ms} a road that answers that much later;
//    answers_after: {"PIN/NAME": "PIN/NAME"} a road that answers only once the other named road has answered, and then at least twice as
//    long after FAKE_OP_SINCE (the time the test began asking, epoch ms) as that road took, plus half a second: so the caller measures
//    it more than twice as slow whatever the machine's load (the answered road writes {answered: "PIN/NAME", at} to the log);
//    reply_limit: the most bytes one statement's rows may take as JSON (a statement over it is answered {error: 'reply_too_large'})
//    and keeps nothing of an insert (every call ends in a rollback); a row's then_text is what it holds once it has been listed (a row changed while it is read)
// Each SQL statement is recognised by its first words, as read-stored-rows.mjs sends them; every call is appended to the log
// file FAKE_OP_LOG as one JSON line, so a test can count what was fetched.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';

const world = JSON.parse(readFileSync(process.env.FAKE_OP_WORLD, 'utf8'));
const [, method, , , pin] = process.argv.slice(2);
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(process.env.FAKE_OP_LOG, `${JSON.stringify({ pin, method, input })}\n`);
const md5 = text => createHash('md5').update(text).digest('hex');
const say = value => process.stdout.write(`${JSON.stringify(value)}\n`);

if (method === 'wake:list') {
  const wakes = (world.switches ?? {})[pin];
  if (!wakes || input.inputs !== true) say({ error: 'original_input_refused' });
  else {
    const from = Number(input.after ?? 0);
    say({ computer: pin, wakes: wakes.slice(from, from + 2), next: from + 2 < wakes.length ? String(from + 2) : null });
  }
} else if (method === 'secrets:names') {
  say({ computer: pin, names: [...(world.computers[pin] ?? []), 'some-api-key'] });
} else {
  const name = input.input.credential_name;
  const where = world.roads[`${pin}/${name}`];
  const database = world.databases[where];
  if (!where || database?.refused) {
    say({ exit_code: 1, error: database?.refused ?? `no held connection ${name}` });
  } else {
    const [server, db] = where.split('/');
    const slow = (world.slow ?? {})[`${pin}/${name}`];
    if (slow) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, slow);
    const waitsFor = (world.answers_after ?? {})[`${pin}/${name}`];
    const answered = () => readFileSync(process.env.FAKE_OP_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(line => line.answered === waitsFor);
    for (const until = Date.now() + 60000; waitsFor && !answered() && Date.now() < until;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    if (waitsFor && answered()) {
      const since = Number(process.env.FAKE_OP_SINCE), at = answered().at;
      const rest = 2 * at - since + 500 - Date.now();
      if (rest > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, rest);
    }
    const rows = input.input.statements.map(({ sql, params }) => {
      if (sql.startsWith('select inet_server_addr()')) return { rows: [{ address: (world.addresses ?? {})[`${pin}/${name}`] ?? server, port: 5432, database: db }] };
      if (sql.startsWith('select system_identifier')) return (world.no_server ?? []).includes(`${pin}/${name}`) ? { error: 'permission denied for function pg_control_system' } : { rows: [{ server: `id-${server}` }] };
      if (database.no_table) return { error: 'relation "workflow_recipes" does not exist' };
      if ((world.limited ?? []).includes(`${pin}/${name}`)) return { error: 'permission denied for table workflow_recipes' };
      if (sql.startsWith('insert into workflow_recipes')) {
        if ((world.no_insert ?? []).includes(`${pin}/${name}`)) return { error: 'permission denied for table workflow_recipes' };
        const words = (database.save_refuses ?? {})[params[0]];
        if (words) return { error: `Not saved: ${params[1]}${params[0]} ${words}` };
        if (database.duplicate_copy === params[0]) return { error: 'duplicate key value violates unique constraint "workflow_recipes_title_key"' };
        return { rows: [] };
      }
      // A row with then_text changes right after it is listed: the fetch and the read by recipe see then_text.
      const after = row => row.then_text ?? row.text;
      const wire = text => Buffer.byteLength(JSON.stringify(text));
      const fields = (row, now) => ({ recipe: row.recipe, md5: md5(now), bytes: String([...now].length), wire: String(wire(now)) });
      const first = call => call.method === 'tools:run' && world.roads[`${call.pin}/${call.input.input.credential_name}`] === where
        && call.input.input.statements.some(statement => statement.sql.startsWith('with r as') && statement.params[0] === null);
      let answer;
      if (sql.startsWith('select recipe, md5') && sql.includes('any($1)')) answer = { rows: database.rows.filter(row => params[0].includes(row.recipe)).map(row => ({ ...fields(row, after(row)), more: false })) };
      else if (sql.startsWith('with r as')) {
        // The keyset page: rows after params[0] in recipe order while the costs before a row are under the budget (the first row always); only the first listing of the database sees the text before the change.
        const listed = readFileSync(process.env.FAKE_OP_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(first).length;
        const rest = [...database.rows].sort((a, b) => (a.recipe < b.recipe ? -1 : 1)).filter(row => (params[0] === null || row.recipe > params[0]) && (params[2] === null || params[2].includes(row.recipe)));
        const page = [];
        let before = 0;
        for (const row of rest) {
          if (before >= params[1] && page.length) break;
          const now = listed > 1 || params[0] !== null ? after(row) : row.text;
          page.push({ ...fields(row, now), more: false });
          before += Buffer.byteLength(JSON.stringify(row.recipe)) + 160;
        }
        if (page.length) page.forEach(row => { row.more = page.length < rest.length; });
        answer = { rows: page };
      } else if (sql.startsWith('select md5')) answer = { rows: database.rows.filter(row => (params[1] === null || params[1].includes(row.recipe)) && params[0].includes(md5(after(row)))).map(row => ({ md5: md5(after(row)), body: after(row) })) };
      else if (sql.startsWith('select substr')) answer = { rows: database.rows.filter(row => row.recipe === params[0]).map(row => ({ body: [...after(row)].slice(params[1] - 1, params[1] - 1 + params[2]).join('') })) };
      if (answer) {
        // What one door message carries (the real one is three times this: a session answers its rows twice, the text copy escaped again).
        if (world.reply_limit && Buffer.byteLength(JSON.stringify(answer.rows)) > world.reply_limit) return { error: 'reply_too_large' };
        return answer;
      }
      return { error: `the stand-in does not know ${sql}` };
    });
    say({ exit_code: 0, result: { rows } });
    if (Object.values(world.answers_after ?? {}).includes(`${pin}/${name}`)) appendFileSync(process.env.FAKE_OP_LOG, `${JSON.stringify({ answered: `${pin}/${name}`, at: Date.now() })}\n`);
  }
}
