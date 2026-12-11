// tools/page-critic/do-work/keep-page-words.mjs
//
// Purpose
//   `tool:keep-page-words` (what-this-tool-does-and-how-to-run-it.json): the page-words gate's write as a tool, for a
//   caller that has no database login and no gate code (ChatGPT or Claude on the web, a schedule, a workflow step). The
//   run is handed two held connections, the site's database (descriptor 3, held as `<database>-connection`) and the
//   account's rules store (descriptor 4, held as `<store>-connection`), reads the site's site_page_sets row in the store
//   and the grade_rule rows it names, judges every supplied value (gate-page-words.mjs keepPageWords) and writes one
//   upsert or one guarded existing JSON text leaf into the site's database only when the words are kept. A refusal
//   answers { kept: false, says, wrote: null } and nothing is written. Request on standard input:
//   { store, database, site, table, key, values? or patch?: { column, path, expected, value } }. Answer on standard output.
//
//   keepOnHeld(request, ask)   the gate's answer for one request; `ask` is run-sql's call shape, held to the two names
//   heldAsk(held, open)        ask over { name: connection }: each named database on its own connection, opened once
//
// Non-negotiable invariants
//   1. Only the two names the request gives are held. A database the site's row names (its site_database or one of its
//      grade_rules_databases) that is neither is refused by name, before anything is written: the tool never reaches a
//      database it was not handed, and no other tool row holds a second connection.
//   2. The answer is the gate's, unchanged: this file adds no rule, skip or flag of its own, and no write besides the
//      gate's one statement.
//   3. No held value is in an answer, an error's words, argv, a file or the environment (sayWithout).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { endStatementsBy, openClient, runOne, sayWithout, timeLimitOf } from '../../run-sql-in-my-database/do-work/run-sql.mjs';
import { keepPageWords } from './gate-page-words.mjs';

// The descriptors the row's invoke.key hands each connection on.
const SITE_DATABASE_DESCRIPTOR = 3;
const RULES_STORE_DESCRIPTOR = 4;

const held = descriptor => {
  try { return readFileSync(descriptor, 'utf8').trim(); } catch { return ''; }
};

const named = (request, field) => {
  const value = request?.[field];
  if (typeof value !== 'string' || value === '') throw new Error(`${field} is required: the name of ${field === 'store' ? 'the account\'s database that keeps its site_page_sets rows' : 'the database the site\'s words are kept in'}`);
  return value;
};

/** ask(request) over the held names: { name: connection }. A request for any other database is refused by name. `open(connection,
 * timeLimit)` makes a connected client (a test hands its own); every client opens once and is ended by `end`. */
export function heldAsk(held, open = (connection, timeLimit) => openClient(connection).then(async client => { await endStatementsBy(client, timeLimit); return client; })) {
  const clients = new Map();
  const ask = async ({ database, sql, params = [] }) => {
    if (!Object.hasOwn(held, database)) {
      throw new Error(`"${database}" is not held by tool:keep-page-words: it holds only ${Object.keys(held).map(name => `"${name}"`).join(' and ')}, so the site's words are not kept`);
    }
    if (!clients.has(database)) clients.set(database, open(held[database], timeLimitOf(undefined)));
    return runOne(await clients.get(database), sql, params);
  };
  const end = () => Promise.allSettled([...clients.values()].map(client => client.then(opened => opened.end()))).then(() => clients.clear());
  return Object.assign(ask, { end });
}

export async function keepOnHeld(request, ask) {
  named(request, 'store');
  named(request, 'database');
  return keepPageWords(request, ask);
}

const started = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (started) {
  let site = '', rules = '';
  try {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    named(request, 'store');
    named(request, 'database');
    // Descriptors are read only after both names are given: a descriptor is mounted only for a named connection.
    site = held(SITE_DATABASE_DESCRIPTOR);
    rules = held(RULES_STORE_DESCRIPTOR);
    if (!site || !rules) throw new Error(`No connection was handed to this run for ${!site ? `"${request.database}"` : `"${request.store}"`}. Hold the connection string under its name followed by -connection.`);
    const ask = heldAsk({ [request.database]: site, [request.store]: rules });
    try {
      process.stdout.write(`${JSON.stringify(await keepOnHeld(request, ask))}\n`);
    } finally {
      await ask.end();
    }
  } catch (error) {
    console.error(sayWithout(error, site, rules));
    process.exitCode = 1;
  }
}
