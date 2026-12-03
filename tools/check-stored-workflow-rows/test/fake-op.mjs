// tools/check-stored-workflow-rows/test/fake-op.mjs
//
// A stand-in for the person's command in the tests: `node fake-op.mjs op METHOD - --pin PIN --json`, the input on standard
// input. It answers secrets:names and tools:run of tool:run-sql-in-my-database from the world file FAKE_OP_WORLD names:
//   {computers: {PIN: [connection names]}, roads: {"PIN/NAME": "server/database"}, databases: {"server/database":
//    {rows: [{recipe, text, then_text?}]} | {no_table: true} | {refused: "words"}}, limited: ["PIN/NAME" whose login may not
//    read the table], no_insert: ["PIN/NAME" whose login may read the table but not insert into it]}; a database may hold
//    save_refuses: {recipe: words} (what its save-time triggers say to that row saved as a new one, named save-check/ + recipe)
//    switches: {PIN: [wake]} answers wake:list {inputs: true, after?} two wakes a page, `next` the index after the page
//    (an input that does not ask for inputs is refused); a database
//    and keeps nothing of an insert (every call ends in a rollback); a row's then_text is what it holds once it has been listed (a row changed while it is read)
// A row's then_text may also be long, to be read in parts once it has changed.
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
    const rows = input.input.statements.map(({ sql, params }) => {
      if (sql.startsWith('select inet_server_addr()')) return { rows: [{ address: server, port: 5432, database: db }] };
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
      // The read by recipe carries a text only when it is at most params[1] characters long, as the database's case says.
      if (sql.includes('where recipe = any')) return { rows: database.rows.filter(row => params[0].includes(row.recipe)).map(row => ({ recipe: row.recipe, md5: md5(after(row)), bytes: String(after(row).length), body: after(row).length <= params[1] ? after(row) : null })) };
      // substr(text, from, count) by md5, characters counted from 1 (the made-up texts are ASCII).
      if (sql.startsWith('select substr')) return { rows: database.rows.filter(row => md5(after(row)) === params[0]).slice(0, 1).map(row => ({ part: after(row).slice(params[1] - 1, params[1] - 1 + params[2]) })) };
      if (sql.startsWith('select recipe, md5')) {
        // Only the first listing of the database sees the text before the change.
        const listed = readFileSync(process.env.FAKE_OP_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line))
          .filter(call => call.method === 'tools:run' && world.roads[`${call.pin}/${call.input.input.credential_name}`] === where
            && call.input.input.statements.some(statement => statement.sql.startsWith('select recipe, md5'))).length;
        return { rows: database.rows.map(row => { const now = listed > 1 ? after(row) : row.text; return { recipe: row.recipe, md5: md5(now), bytes: String(now.length) }; }) };
      }
      if (sql.startsWith('select md5')) return { rows: database.rows.filter(row => params[0].includes(md5(after(row)))).map(row => ({ md5: md5(after(row)), body: after(row) })) };
      return { error: `the stand-in does not know ${sql}` };
    });
    say({ exit_code: 0, result: { rows } });
  }
}
