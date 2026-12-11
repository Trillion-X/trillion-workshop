// tools/funnels-and-offers/do-work/write-offer-rows.mjs
//
// tool:write-offer-rows, the one writer of the offer kind: offer rows and their priced parts, in the offers and
// offer_price_parts tables of the selling pursuit's own database.
//
// PURPOSE
//   Offers were once written by hand over a superuser login, with columns added on the spot, and nothing told their
//   changes. Here one schema (read-data/offer-columns.json) makes and widens both tables, every write is checked against
//   it, and the database itself refuses any other writer: a trigger lets a row change only inside a transaction that
//   names this tool in the session setting the schema names (writer_setting), the way product_stage names its writers.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A column comes from offer-columns.json only. A row naming any other field is refused before anything is written.
//   2. The whole offer set is checked as it will be after the write: a variant without its base, a link or bundle naming
//      no offer, two offers sold under one public id, or one price option id on two offers refuses the write with its
//      reason, and nothing is written.
//   3. One transaction: the schema, the writer's name, a check that the offers did not change since they were read, and
//      every upsert commit together or not at all.
//   4. A write changes only the fields it gives; changed_at is the write's time. Nothing is deleted here: an offer stops
//      selling with for_sale false and stays readable for what people already bought.
//   5. Nothing here names an offer, a price or a pursuit: those are the rows' own DATA.
//
// SQL goes as tool:run-sql-in-my-database's own request ({ database | credential_name, sql | statements, then }) to the
// SQL reader this computer names in SQL_READER_COMMAND (a JSON list: the program and its words, such as run-sql's
// sql_here.py --answer), which reads the held connection from the vault on a pipe. A program is a setting of the
// computer, never an input; no connection string is ever in the request, argv, a file or the environment.
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveOfferVariants } from '../read-data/offer-variants.mjs';

export const OFFER_SCHEMA = JSON.parse(readFileSync(new URL('../read-data/offer-columns.json', import.meta.url), 'utf8'));
const ROW_INPUTS = { offers: 'offers', price_parts: 'offer_price_parts' };
const IGNORED_FIELDS = new Set(['kind']); // a reader's own mark on a row, never a column
const READ_THE_SET = "SELECT coalesce((SELECT jsonb_agg(o) FROM offers o), '[]'::jsonb) AS offers, (SELECT max(changed_at)::text FROM offers) AS changed_at, (SELECT count(*) FROM offers)::int AS count";

export class OfferRowsError extends Error {}

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const ident = name => {
  if (!/^[a-z_0-9][a-z0-9_]*$/.test(name)) throw new OfferRowsError(`${name} is not a name the schema can hold.`);
  return `"${name}"`;
};
const literal = text => `'${String(text).replaceAll("'", "''")}'`;

/** The statements that make both tables when missing, widen them to the schema, and arm the one-writer guard. */
export function offerSchemaStatements(schema = OFFER_SCHEMA) {
  const statements = [];
  for (const [table, spec] of Object.entries(schema.tables)) {
    const column = ([name, def]) => `${ident(name)} ${def.type}${def.default ? ` DEFAULT ${def.default}` : ''}${def.not_null ? ' NOT NULL' : ''}`;
    const parts = [
      ...Object.entries(spec.columns).map(column),
      `PRIMARY KEY (${ident(spec.key)})`,
      ...(spec.unique ?? []).map(names => `UNIQUE (${names.map(ident).join(', ')})`),
      ...Object.entries(spec.references ?? {}).map(([name, other]) => `FOREIGN KEY (${ident(name)}) REFERENCES ${ident(other)}(${ident(schema.tables[other].key)})`),
      ...Object.entries(spec.checks ?? {}).map(([name, allowed]) => `CHECK (${ident(name)} IN (${allowed.map(literal).join(', ')}))`),
    ];
    statements.push(`CREATE TABLE IF NOT EXISTS ${ident(table)} (${parts.join(', ')})`);
    for (const entry of Object.entries(spec.columns)) statements.push(`ALTER TABLE ${ident(table)} ADD COLUMN IF NOT EXISTS ${column(entry)}`);
  }
  statements.push(`CREATE OR REPLACE FUNCTION offer_rows_one_writer() RETURNS trigger LANGUAGE plpgsql AS $guard$
DECLARE who text := coalesce(current_setting(${literal(schema.writer_setting)}, true), '');
BEGIN
  IF who IS DISTINCT FROM ${literal(schema.writer)} THEN
    RAISE EXCEPTION '% rows are written only by % (writer given: %)', TG_TABLE_NAME, ${literal(schema.writer)}, nullif(who, '')
      USING HINT = 'Run ' || ${literal(schema.writer)} || ' with the rows to write.';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $guard$`);
  for (const table of Object.keys(schema.tables)) {
    statements.push(`CREATE OR REPLACE TRIGGER "0_one_writer" BEFORE INSERT OR UPDATE OR DELETE ON ${ident(table)} FOR EACH ROW EXECUTE FUNCTION offer_rows_one_writer()`);
  }
  statements.push(`CREATE OR REPLACE FUNCTION offer_rows_unchanged_since(read_at text, read_count int) RETURNS boolean LANGUAGE plpgsql AS $same$
DECLARE now_at text; now_count int;
BEGIN
  SELECT max(changed_at)::text, count(*)::int INTO now_at, now_count FROM offers;
  IF now_at IS DISTINCT FROM read_at OR now_count <> read_count THEN
    RAISE EXCEPTION 'The offers changed after they were read (% rows changed at %, read as % at %); write again from a fresh read.', now_count, now_at, read_count, read_at;
  END IF;
  RETURN true;
END $same$`);
  return statements;
}

/** One row checked against its table's columns: the columns it gives, in its own order. */
function givenColumns(table, row, schema) {
  const { columns, key } = schema.tables[table];
  if (!isRecord(row)) throw new OfferRowsError(`Each ${table} row is an object.`);
  if (typeof row[key] !== 'string' || !row[key].trim()) throw new OfferRowsError(`Each ${table} row needs its ${key}.`);
  const names = Object.keys(row).filter(name => !IGNORED_FIELDS.has(name) && name !== 'changed_at');
  const unknown = names.filter(name => !columns[name]);
  if (unknown.length) throw new OfferRowsError(`${row[key]}: ${unknown.join(', ')} ${unknown.length === 1 ? 'is not a column' : 'are not columns'} of ${table} (read-data/offer-columns.json holds its schema).`);
  return names;
}

/** The upsert of one row: only the columns it gives change, and changed_at is now. */
export function upsertStatement(table, row, schema = OFFER_SCHEMA) {
  const { columns, key } = schema.tables[table];
  const names = givenColumns(table, row, schema);
  const params = names.map(name => (columns[name].type === 'jsonb' && row[name] !== null ? JSON.stringify(row[name]) : row[name]));
  const placeholders = names.map((name, index) => `$${index + 1}::${columns[name].type}`);
  const updates = [...names.filter(name => name !== key).map(name => `${ident(name)} = EXCLUDED.${ident(name)}`), '"changed_at" = now()'];
  return {
    sql: `INSERT INTO ${ident(table)} (${[...names.map(ident), '"changed_at"'].join(', ')}) VALUES (${[...placeholders, 'now()'].join(', ')}) ON CONFLICT (${ident(key)}) DO UPDATE SET ${updates.join(', ')} RETURNING ${ident(key)}`,
    params,
  };
}

/** The offer set as it will be after the write: each given row laid over the row it changes, new rows added. */
export function offersAfter(current, given) {
  const byId = new Map(current.map(row => [row.id, row]));
  for (const row of given) byId.set(row.id, { ...(byId.get(row.id) ?? {}), ...row });
  return [...byId.values()];
}

/** What is wrong with the whole offer set, as sentences; empty when it reads as one offer list. */
export function offerSetProblems(offers) {
  const rows = offers.map(row => ({ kind: 'commercial-offer', ...row }));
  const problems = [];
  try { resolveOfferVariants(rows); } catch (error) { problems.push(error.message); }
  const ids = new Set(rows.map(row => row.id));
  for (const row of rows) {
    for (const link of Array.isArray(row.leads_to) ? row.leads_to : []) {
      if (isRecord(link) && link.offer_id && !ids.has(link.offer_id)) problems.push(`${row.id} leads to ${link.offer_id}, which is not an offer row.`);
    }
    for (const included of Array.isArray(row.includes_offer_ids) ? row.includes_offer_ids : []) {
      if (!ids.has(included)) problems.push(`${row.id} includes ${included}, which is not an offer row.`);
    }
  }
  const publicIds = new Map();
  for (const row of rows.filter(offer => offer.for_sale !== false)) {
    for (const name of [row.id, row.public_offer_id].filter(Boolean)) {
      if (publicIds.has(name) && publicIds.get(name) !== row.id) problems.push(`${row.id} and ${publicIds.get(name)} are both sold as ${name}.`);
      publicIds.set(name, row.id);
    }
  }
  const optionOwner = new Map();
  for (const row of rows) {
    for (const option of Array.isArray(row.price_options) ? row.price_options : []) {
      if (!isRecord(option) || typeof option.id !== 'string') continue;
      if (optionOwner.has(option.id) && optionOwner.get(option.id) !== row.id) problems.push(`Price option ${option.id} is on both ${optionOwner.get(option.id)} and ${row.id}.`);
      optionOwner.set(option.id, row.id);
    }
  }
  return problems;
}

/** Which held connection the request names: { database } or { credential_name }, exactly one. */
function connectionOf(asked) {
  const named = ['database', 'credential_name'].filter(key => typeof asked[key] === 'string' && asked[key].trim());
  if (named.length !== 1) throw new OfferRowsError('Give exactly one of database (the pursuit database by its own name) and credential_name.');
  return { [named[0]]: asked[named[0]].trim() };
}

/**
 * Write offer rows and priced parts. `ask(request)` answers tool:run-sql-in-my-database's request with
 * { result } or { error }.
 * @param {{ database?: string, credential_name?: string, offers?: object[], price_parts?: object[] }} input
 * @returns {Promise<{ written: { offers: string[], offer_price_parts: string[] }, offers_in_set: number }>}
 */
export async function writeOfferRows(input, ask, schema = OFFER_SCHEMA) {
  const asked = isRecord(input) ? input : {};
  const connection = connectionOf(asked);
  const given = Object.fromEntries(Object.entries(ROW_INPUTS).map(([field, table]) => {
    const rows = asked[field] ?? [];
    if (!Array.isArray(rows)) throw new OfferRowsError(`${field} is a list of rows.`);
    return [table, rows.map(row => ({ row, statement: upsertStatement(table, row, schema) }))];
  }));
  if (Object.values(given).every(rows => rows.length === 0)) throw new OfferRowsError('Give offers or price_parts: the rows to write.');

  const read = await ask({ ...connection, sql: READ_THE_SET });
  const missing = Boolean(read.error) && /relation "?offers"? does not exist/.test(read.error);
  if (read.error && !missing) throw new OfferRowsError(`The offers could not be read: ${read.error}`);
  const { offers: current = [], changed_at: readAt = null, count: readCount = 0 } = missing ? {} : read.result.rows[0];
  const after = offersAfter(current, given.offers.map(({ row }) => row));
  const problems = offerSetProblems(after);
  if (problems.length) throw new OfferRowsError(`Nothing was written: ${problems.join(' ')}`);

  const statements = [
    ...offerSchemaStatements(schema).map(sql => ({ sql })),
    { sql: 'SELECT set_config($1, $2, true)', params: [schema.writer_setting, schema.writer] },
    { sql: 'SELECT offer_rows_unchanged_since($1, $2)', params: [readAt, readCount] },
  ];
  const first = statements.length;
  const order = Object.entries(given).flatMap(([table, rows]) => rows.map(({ statement }) => ({ table, statement })));
  statements.push(...order.map(({ statement }) => statement));
  const answer = await ask({ ...connection, statements, then: 'commit' });
  if (answer.error) throw new OfferRowsError(`Nothing was written: ${answer.error}`);
  const results = answer.result.statements;
  const refused = results.find(entry => entry.error);
  if (refused) throw new OfferRowsError(`Nothing was written: ${refused.error}`);
  const written = Object.fromEntries(Object.keys(given).map(table => [table, []]));
  order.forEach(({ table }, index) => written[table].push(results[first + index].rows[0][schema.tables[table].key]));
  return { written, offers_in_set: after.length };
}

/** The computer's SQL reader (SQL_READER_COMMAND), asked one request: { result } or { error }. */
export function askThisComputersReader(env = process.env) {
  let reader;
  try { reader = JSON.parse(env.SQL_READER_COMMAND ?? ''); } catch { reader = null; }
  if (!Array.isArray(reader) || !reader.length || !reader.every(part => typeof part === 'string' && part)) {
    throw new OfferRowsError('This computer names no SQL reader: SQL_READER_COMMAND is a JSON list, the program and its words (run-sql-in-my-database sql_here.py --answer).');
  }
  return request => new Promise((resolve, reject) => {
    const child = spawn(reader[0], reader.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      const text = Buffer.concat(out).toString('utf8').trim();
      let answer = null;
      try { answer = JSON.parse(text.slice(text.indexOf('{'))); } catch { answer = null; }
      if (answer && (answer.result || answer.error)) return resolve(answer);
      resolve({ error: Buffer.concat(err).toString('utf8').trim() || `the SQL reader exited ${code}` });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  Promise.resolve()
    .then(() => writeOfferRows(JSON.parse(readFileSync(0, 'utf8') || '{}'), askThisComputersReader()))
    .then(result => console.log(JSON.stringify({ result })))
    .catch(error => {
      console.log(JSON.stringify({ error: error.message }));
      process.exitCode = 1;
    });
}
