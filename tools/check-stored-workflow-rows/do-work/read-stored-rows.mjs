// tools/check-stored-workflow-rows/do-work/read-stored-rows.mjs
//
// Purpose
//   Read every workflow_recipes row of every database each named computer holds a connection for, through the engine's own
//   tool:run-sql-in-my-database, run by the person's own command (`op tools:run - --pin PIN --json`: the command holds the
//   sign-in; this file holds no key and never sees one). Each computer is met by its pin, always: a call with no pin lands
//   wherever the account is answered first (Nov 28 2026, an unpinned op installed code on frozen Elestio).
//
//   A database is one place: (the server's address, its port, the database's name), as the database itself says
//   (inet_server_addr, inet_server_port, current_database). The same place reached by two connections or from two computers
//   is read once and names every road that reached it. A connection whose database has no workflow_recipes table is listed
//   with that, never dropped silently, and a connection that could not be read is listed with the words it was refused in.
//
// Fast by the md5 of each definition's text (the database's own fingerprint, computed where the row is): the listing reads
// only (recipe, md5, bytes, wire); a definition is fetched only when the keep folder does not hold its md5 yet. A definition is
// kept as its text, byte for byte as the database printed it.
//
// Every answer stays under what one door message may carry (Dec 2 2026, 11:40 PM CST: with 3,220 rows and one definition of
// 1.2 MB as JSON, a 6 MB page of definitions, and a listing of every row in one answer, every read was refused as
// `reply_too_large`, and so was every push to the workflow engine). The size of a page is never a count of rows: it is a
// byte budget (REPLY_BYTES) measured from the rows themselves, in the bytes each value takes as JSON (`wire`, the length of
// to_json(definition::text) where the row is, escapes counted), because that, and not the text's length, is what a reply carries.
//   - The listing is read in keyset pages by recipe (the table's key): a page holds the rows after the last recipe of the one
//     before, as many as fit the budget at what each recipe's own listing costs, and says whether more follow.
//   - Definitions are fetched by md5 in pages whose wire sizes add up to the budget.
//   - A definition whose own wire size passes the budget is read in slices of SLICE_CHARS characters (`substr`), each at most
//     6 bytes a character as JSON (the worst, a control character's \uXXXX), so no slice can pass the budget; the slices are put
//     together and checked against the row's md5, and a row that changed while it was read is read again as it is now.
//   REPLY_BYTES is one third of what one message may carry (1,114,112 bytes, trillion-rust src/calls/settings.json
//   request_bytes): the run-sql session answers a call's rows twice, as structuredContent and as the text of its content, and
//   the text carries the first copy's escapes escaped again.
//
// Non-Negotiable Invariants
//   1. Read only: every call is `then: rollback`, and only SELECT statements are sent.
//   2. Every call names a pin; a call that names none is refused before it starts.
//   3. A key is never read, written or logged here: credentials are named, never held.
//
// AI Assistant Directive: the documentation here is part of the design; keep it as detailed as the code.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eachAtMost, keepFile } from './check-with-the-engine.mjs';

const REPLY_BYTES = 300_000;
const SLICE_CHARS = Math.floor(REPLY_BYTES / 6);
// What a fetched row costs in a page besides its definition's wire size (its md5 and the names around them), and what a
// listed row costs besides its recipe's own wire size (its md5, its two numbers and the names around them), with room over.
const FETCH_ROW_OVERHEAD = 80;
const LIST_ROW_OVERHEAD = 160;
const SLICE_WIDTH = 6;
const CALL_SECONDS = 300;
// A road must answer a one-row probe within this long, or it is not judged (named, never silently passed). Dec 17 2026: a road that
// cannot reach its server waited for the command's own 120 s reply, twice per road, serially (28 such waits in one check).
const CONNECT_SECONDS = 10;
const CONNECTION = /-connection$/;

/** One engine operation by the person's command, pinned: the answer's JSON. */
export function operation({ command, pin, method, input, seconds = CALL_SECONDS }) {
  if (typeof pin !== 'string' || !pin) return Promise.reject(new Error(`${method} names no pin: every call meets its computer by pin`));
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], [...command.slice(1), method, '-', '--pin', pin, '--json'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`${method} at ${pin} did not answer in ${seconds} s`)); }, seconds * 1000);
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(new Error(`the command could not start: ${error.message}`)); });
    child.on('close', code => {
      clearTimeout(timer);
      const text = Buffer.concat(out).toString('utf8');
      const start = text.indexOf('{');
      try { resolve(JSON.parse(text.slice(start))); } catch {
        reject(new Error(`${method} at ${pin} answered no JSON (exit ${code}): ${(text || err).trim().slice(0, 400)}`));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

/** The statements' answers of one read-only SQL call, in order: each {rows} or {error}. Raises when the tool refused. */
export async function readSql({ command, pin, credential, statements, seconds }) {
  const answer = await operation({ command, pin, method: 'tools:run', input: { tool: 'tool:run-sql-in-my-database', input: { credential_name: credential, statements, then: 'rollback' } }, seconds });
  if (answer.exit_code !== 0 || !answer.result) throw new Error(String(answer.error ?? answer.said ?? JSON.stringify(answer)).slice(0, 400));
  return answer.result.rows.map(one => (one.error ? { error: String(one.error) } : { rows: one.rows }));
}

/** The connection names a computer holds (secrets:names), those ending -connection, in name order. */
export async function connectionsOf({ command, pin }) {
  const answer = await operation({ command, pin, method: 'secrets:names', input: {} });
  const names = Array.isArray(answer.names) ? answer.names : [];
  return names.filter(name => CONNECTION.test(name)).sort();
}

const WHERE = 'select inet_server_addr()::text as address, inet_server_port() as port, current_database() as database';
// Which server a road reaches, whatever address it reaches it by: the cluster's own identifier. Two roads to one database
// (the Mac across the internet, Elestio's engine on its own network) are one place, listed, saved and fetched once. Asked
// last, so a login that may not read it still lists; such a road is told apart by its address only.
const SERVER = 'select system_identifier::text as server from pg_control_system()';
// One keyset page of the listing: the rows after $1 (null: from the start) in recipe order, as many as fit $2 bytes at what
// each costs (the first row always, whatever it costs), and whether rows follow. A row's `wire` is what its definition takes
// as a JSON string: the bytes its fetch will carry.
const LIST_PAGE = `with r as (select recipe, md5(definition::text) as md5, length(definition::text) as bytes, octet_length(to_json(definition::text)::text) as wire,
  octet_length(to_json(recipe)::text) + ${LIST_ROW_OVERHEAD} as cost from workflow_recipes where ($1::text is null or recipe > $1::text) and ($3::text[] is null or recipe = any($3::text[]))),
  n as (select *, sum(cost) over (order by recipe) - cost as before from r), page as (select * from n where before < $2::bigint)
  select recipe, md5, bytes, wire, (select count(*) from n) > (select count(*) from page) as more from page order by recipe`;
// The same fields of the named recipes as they are now (rows read again after they changed).
const LIST_NAMED = `select recipe, md5(definition::text) as md5, length(definition::text) as bytes, octet_length(to_json(definition::text)::text) as wire, false as more
  from workflow_recipes where recipe = any($1) order by recipe`;
const FETCH = 'select md5(definition::text) as md5, definition::text as body from workflow_recipes where ($2::text[] is null or recipe = any($2::text[])) and md5(definition::text) = any($1)';
const SLICE = 'select substr(definition::text, $2::int, $3::int) as body from workflow_recipes where recipe = $1';

const md5Of = text => createHash('md5').update(text).digest('hex');
const listed = row => ({ recipe: row.recipe, md5: row.md5, bytes: Number(row.bytes), wire: Number(row.wire) });

/** The whole listing of a place, read from `road`: the first page (already read) and the keyset pages after it, each under the
 *  reply budget, until a page says no rows follow. Each row is {recipe, md5, bytes, wire}. */
async function restOfListing({ command, road, first, recipes }) {
  const rows = [];
  let page = first;
  for (;;) {
    rows.push(...page.map(listed));
    if (!page.length || page.at(-1).more !== true) return rows;
    const [next] = await readSql({ command, ...road, statements: [{ sql: LIST_PAGE, params: [page.at(-1).recipe, REPLY_BYTES, recipes] }] });
    if (next.error) throw new Error(`the listing after ${page.at(-1).recipe}: ${next.error}`);
    page = next.rows;
  }
}

/** Every place the roads reach, with its rows listed (recipe, md5, bytes): {places, unread}. The roads are every connection
 *  each computer holds (or only those in `only`), unless `roads` names them ([{pin, credential}]: the road of each place that
 *  held rows at a full listing, kept by the caller). They are read `width` at once. A place is one database of one server
 *  (its system identifier), however many roads reach it; it takes its rows from the quickest road that could list them (one
 *  login may not read the table another can), and that road is first in its `roads`. */
export async function listPlaces({ command, computers, only = null, roads = null, recipes = null, width = 8, connectSeconds = CONNECT_SECONDS }) {
  const unread = [];
  let pairs = roads;
  if (!pairs) {
    pairs = [];
    const lists = await eachAtMost(computers, width, async ({ pin }) => {
      try { return { pin, names: await connectionsOf({ command, pin }) }; } catch (error) { return { pin, said: error.message }; }
    });
    for (const { pin, names, said } of lists) {
      if (said) { unread.push({ pin, said }); continue; }
      for (const credential of names) if (!only || only.includes(credential)) pairs.push({ pin, credential });
    }
  }
  const read = await eachAtMost(pairs, width, async road => {
    const started = Date.now();
    try {
      // The connect probe: a road that cannot be reached within connectSeconds is not judged, and waits for no more.
      await readSql({ command, ...road, seconds: connectSeconds, statements: [{ sql: 'select 1', params: [] }] });
      const answers = await readSql({ command, ...road, statements: [{ sql: WHERE, params: [] }, { sql: LIST_PAGE, params: [null, REPLY_BYTES, recipes] }, { sql: SERVER, params: [] }] });
      return { road, answers, ms: Date.now() - started };
    } catch (error) { return { road, said: error.message }; }
  });
  // The quickest road to a place reads it and names it: Dec 4 2026, one database reached from the Mac took 57 s for each chunk of
  // saves that took 4 s on the road beside it, and the two roads were two places, so every row was saved and fetched twice.
  // Places keep the order their first road has; a place's other roads follow its reading road in that order too.
  const places = new Map();
  for (const { road, answers, said, ms } of read) {
    const [where, page, server] = answers ?? [];
    if (said || where.error) { unread.push({ ...road, said: said ?? where.error }); continue; }
    const { address, port, database } = where.rows[0];
    const label = `${address ?? 'local'}:${port ?? ''}/${database}`;
    const key = server && !server.error && server.rows[0]?.server ? `${server.rows[0].server}/${database}` : label;
    if (!places.has(key)) places.set(key, { place: label, database, roads: [] });
    const place = places.get(key);
    place.roads.push(road);
    if (page.error) { if (!place.listing) place.no_rows ??= page.error; continue; }
    // A later road reads the place only when it answered in under half the time: roads about as quick keep their order.
    if (!place.listing || ms * 2 < place.listing.ms) {
      place.listing = { road, first: page.rows, ms };
      place.place = label;
      delete place.no_rows;
    }
  }
  for (const place of places.values()) {
    if (place.listing) place.roads = [place.listing.road, ...place.roads.filter(road => road !== place.listing.road)];
  }
  // The rest of each listing, places `width` at once.
  await eachAtMost([...places.values()].filter(place => place.listing), width, async place => {
    place.rows = await restOfListing({ command, road: place.listing.road, first: place.listing.first, recipes });
    delete place.listing;
  });
  return { places: [...places.values()], unread };
}

/** The pages of definitions to fetch by md5: rows whose wire sizes (and per-row overhead) add up to at most the reply budget;
 *  a row that alone passes it is not in a page (it is read in slices). */
function pagesOf(rows) {
  const pages = [];
  for (const row of rows) {
    const cost = row.wire + FETCH_ROW_OVERHEAD;
    const page = pages.at(-1);
    if (!page || page.cost + cost > REPLY_BYTES) pages.push({ cost, rows: [row] });
    else { page.cost += cost; page.rows.push(row); }
  }
  return pages;
}

/** One row's definition read in slices of SLICE_CHARS characters, `SLICE_WIDTH` at a time, put together: the text, or null when
 *  the row is gone or is not the one listed (its text does not hash to the listed md5: it changed while it was read). */
async function sliced({ command, pin, credential, row }) {
  const starts = Array.from({ length: Math.ceil(row.bytes / SLICE_CHARS) }, (_, at) => at * SLICE_CHARS + 1);
  const parts = await eachAtMost(starts, SLICE_WIDTH, async from => {
    const [part] = await readSql({ command, pin, credential, statements: [{ sql: SLICE, params: [row.recipe, from, SLICE_CHARS] }] });
    if (part.error) throw new Error(`${row.recipe} from character ${from}: ${part.error}`);
    return part.rows.length ? part.rows[0].body : null;
  });
  if (parts.includes(null)) return null;
  const text = parts.join('');
  return md5Of(text) === row.md5 ? text : null;
}

/** Each definition text the keep folder lacks, fetched from the first road of its place under the reply budget; then every
 *  row's text. */
export async function definitionsOf({ command, place, keep, recipes = null }) {
  const folder = join(keep, 'rows');
  mkdirSync(folder, { recursive: true });
  const path = md5 => join(folder, `${md5}.json`);
  const { pin, credential } = place.roads[0];
  const keepText = (md5, body) => keepFile(path(md5), body);
  const wantedOf = rows => [...new Map(rows.filter(row => !existsSync(path(row.md5))).map(row => [row.md5, row])).values()];
  const fetchAll = async rows => {
    const wanted = wantedOf(rows);
    const whole = wanted.filter(row => row.wire + FETCH_ROW_OVERHEAD <= REPLY_BYTES);
    for (const page of pagesOf(whole)) {
      const [fetched] = await readSql({ command, pin, credential, statements: [{ sql: FETCH, params: [page.rows.map(row => row.md5), recipes] }] });
      if (fetched.error) throw new Error(`${place.place}: ${fetched.error}`);
      for (const row of fetched.rows) keepText(row.md5, row.body);
    }
    for (const row of wanted.filter(row => row.wire + FETCH_ROW_OVERHEAD > REPLY_BYTES)) {
      const text = await sliced({ command, pin, credential, row });
      if (text !== null) keepText(row.md5, text);
    }
  };
  await fetchAll(place.rows ?? []);
  // A row changed between its listing and its fetch (its md5 is gone: on Nov 29 2026 a lane rewrote 16 rows between 5:09 and
  // 5:13 PM CST while a check read them) is listed again by its recipe, as it is now, and fetched as it is now, so it is judged
  // as it stands, never as a missing definition. A row that is gone by then is left out of the answer.
  const changed = (place.rows ?? []).filter(row => !existsSync(path(row.md5))).map(row => row.recipe);
  const now = new Map();
  if (changed.length) {
    const [again] = await readSql({ command, pin, credential, statements: [{ sql: LIST_NAMED, params: [changed] }] });
    if (again.error) throw new Error(`${place.place}: ${again.error}`);
    const current = again.rows.map(listed);
    await fetchAll(current);
    for (const row of current) now.set(row.recipe, row.md5);
  }
  return (place.rows ?? []).map(row => (existsSync(path(row.md5)) ? row : now.has(row.recipe) && existsSync(path(now.get(row.recipe))) ? { ...row, md5: now.get(row.recipe), changed_while_read: true } : null))
    .filter(Boolean).map(row => ({ ...row, text: readFileSync(path(row.md5), 'utf8') }));
}

/** Each workflow definition a switched-on wake carries in its switch input (its `definition`, else the first of its
 *  `definitions`), on each computer, read with the owner's `wake:list {inputs: true}` one page at a time: {rows: [{place:
 *  `switch:PIN`, recipe: `TOOL WAKE`, md5: null, definition}], unread: [{pin, said}]}. Such a copy never reads its row, so a
 *  fix to the row never reaches it (Elestio's a-thing-showed-up/rows-elestio, Nov 25-30 2026); it is judged as it runs. */
export async function switchDefinitions({ command, computers }) {
  const rows = [];
  const unread = [];
  for (const { pin } of computers) {
    let after = null;
    try {
      for (let page = 0; page < 100; page += 1) {
        const answer = await operation({ command, pin, method: 'wake:list', input: after ? { inputs: true, after } : { inputs: true } });
        if (!Array.isArray(answer.wakes)) throw new Error(String(answer.error ?? answer.said ?? 'wake:list answered no wakes').slice(0, 400));
        for (const wake of answer.wakes) {
          const given = wake.input;
          const definition = given?.definition ?? (Array.isArray(given?.definitions) ? given.definitions[0] : undefined);
          if (wake.switched_on && definition && typeof definition === 'object') rows.push({ place: `switch:${pin}`, recipe: `${wake.tool} ${wake.id}`, md5: null, definition });
        }
        if (typeof answer.next !== 'string' || !answer.next) break;
        after = answer.next;
      }
    } catch (error) { unread.push({ pin, said: `switch inputs: ${error.message}` }); }
  }
  return { rows, unread };
}
