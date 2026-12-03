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
// Fast by the md5 of each definition's text (the database's own fingerprint, computed where the row is): a first statement
// reads only (recipe, md5, bytes); a definition is fetched only when the keep folder does not hold its md5 yet, in pages of
// at most PAGE_BYTES. A definition longer than PAGE_BYTES is fetched alone, in parts of PART_CHARACTERS read by md5 with
// substr, and kept only when the joined text has the md5 it was listed with. A definition is kept as its text, byte for
// byte as the database printed it.
//
// Why the bound: one answer of the engine's door is at most request_bytes (the engine's calls settings, 1,114,112 bytes),
// and a longer answer on the local command's session is dropped as reply_too_large. The
// answer carries each text escaped inside JSON, and may cross as base64 (4/3 as long). The 6 MB page this replaced failed on
// Dec 3 2026 (12:10 AM CST): workflow:make-one-piece-of-content-from-audience-to-publish is 1,053,928 characters, so every
// push of the engine's repository that changes the workflow engine was refused as one the gate could not judge.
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

const PAGE_BYTES = 256 * 1024;
const PART_CHARACTERS = 64 * 1024;
const PAGE_ROWS = 400;
const CALL_SECONDS = 300;
const CONNECTION = /-connection$/;

/** One engine operation by the person's command, pinned: the answer's JSON. */
export function operation({ command, pin, method, input, seconds = CALL_SECONDS }) {
  if (typeof pin !== 'string' || !pin) return Promise.reject(new Error(`${method} names no pin: every call meets its computer by pin`));
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], [...command.slice(1), 'run-an-engine-operation', method, '-', '--pin', pin, '--json'], { stdio: ['pipe', 'pipe', 'pipe'] });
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
export async function readSql({ command, pin, credential, statements }) {
  const answer = await operation({ command, pin, method: 'tools:run', input: { tool: 'tool:run-sql-in-my-database', input: { credential_name: credential, statements, then: 'rollback' } } });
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
const LISTED = 'select recipe, md5(definition::text) as md5, length(definition::text) as bytes from workflow_recipes order by recipe';
const FETCH = 'select md5(definition::text) as md5, definition::text as body from workflow_recipes where md5(definition::text) = any($1)';
// A row read again by its recipe carries its text only when it fits one page; a longer one is fetched in parts by its md5.
const AGAIN = 'select recipe, md5(definition::text) as md5, length(definition::text) as bytes, case when length(definition::text) <= $2 then definition::text end as body from workflow_recipes where recipe = any($1)';
const PART = 'select substr(definition::text, $2, $3) as part from workflow_recipes where md5(definition::text) = $1 limit 1';

/** Every place the roads reach, with its rows listed (recipe, md5, bytes): {places, unread}. The roads are every connection
 *  each computer holds (or only those in `only`), unless `roads` names them ([{pin, credential}]: the road of each place that
 *  held rows at a full listing, kept by the caller). They are read `width` at once. A place takes its rows from the first
 *  road that could list them (one login may not read the table another can); that road is first in its `roads`. */
export async function listPlaces({ command, computers, only = null, roads = null, width = 8 }) {
  const unread = [];
  let pairs = roads;
  if (!pairs) {
    pairs = [];
    for (const { pin } of computers) {
      try {
        for (const credential of await connectionsOf({ command, pin })) if (!only || only.includes(credential)) pairs.push({ pin, credential });
      } catch (error) { unread.push({ pin, said: error.message }); }
    }
  }
  const read = await eachAtMost(pairs, width, async road => {
    try { return { road, answers: await readSql({ command, ...road, statements: [{ sql: WHERE, params: [] }, { sql: LISTED, params: [] }] }) }; }
    catch (error) { return { road, said: error.message }; }
  });
  const places = new Map();
  for (const { road, answers, said } of read) {
    const [where, listed] = answers ?? [];
    if (said || where.error) { unread.push({ ...road, said: said ?? where.error }); continue; }
    const { address, port, database } = where.rows[0];
    const key = `${address ?? 'local'}:${port ?? ''}/${database}`;
    if (!places.has(key)) places.set(key, { place: key, database, roads: [] });
    const place = places.get(key);
    if (!listed.error && !place.rows) {
      place.rows = listed.rows.map(row => ({ recipe: row.recipe, md5: row.md5, bytes: Number(row.bytes) }));
      delete place.no_rows;
      place.roads.unshift(road);
    } else {
      place.roads.push(road);
      if (listed.error && !place.rows) place.no_rows ??= listed.error;
    }
  }
  return { places: [...places.values()], unread };
}

/** Each definition text the keep folder lacks, fetched from the first road of its place in pages; then every row's text. */
export async function definitionsOf({ command, place, keep }) {
  const folder = join(keep, 'rows');
  mkdirSync(folder, { recursive: true });
  const path = md5 => join(folder, `${md5}.json`);
  const wanted = [...new Map((place.rows ?? []).filter(row => !existsSync(path(row.md5))).map(row => [row.md5, row])).values()];
  const pages = [];
  const long = wanted.filter(row => row.bytes > PAGE_BYTES);
  for (const row of wanted.filter(row => row.bytes <= PAGE_BYTES)) {
    const page = pages.at(-1);
    if (!page || page.bytes + row.bytes > PAGE_BYTES || page.md5s.length >= PAGE_ROWS) pages.push({ bytes: row.bytes, md5s: [row.md5] });
    else { page.bytes += row.bytes; page.md5s.push(row.md5); }
  }
  const { pin, credential } = place.roads[0];
  for (const page of pages) {
    const [fetched] = await readSql({ command, pin, credential, statements: [{ sql: FETCH, params: [page.md5s] }] });
    if (fetched.error) throw new Error(`${place.place}: ${fetched.error}`);
    for (const row of fetched.rows) keepText(row);
  }
  for (const row of long) await keepInParts(row);
  // A row changed between its listing and its fetch (its md5 is gone: on Nov 29 2026 a lane rewrote 16 rows between 5:09 and
  // 5:13 PM CST while a check read them) is read again by its recipe, as it is now, so it is judged as it stands, never as a
  // missing definition. A row that is gone by then is left out of the answer.
  const changed = (place.rows ?? []).filter(row => !existsSync(path(row.md5))).map(row => row.recipe);
  const now = new Map();
  if (changed.length) {
    const [again] = await readSql({ command, pin, credential, statements: [{ sql: AGAIN, params: [changed, PAGE_BYTES] }] });
    if (again.error) throw new Error(`${place.place}: ${again.error}`);
    for (const row of again.rows) {
      if (typeof row.body === 'string') keepText(row);
      else await keepInParts({ md5: row.md5, bytes: Number(row.bytes) });
      if (existsSync(path(row.md5))) now.set(row.recipe, row.md5);
    }
  }
  return (place.rows ?? []).map(row => (existsSync(path(row.md5)) ? row : now.has(row.recipe) ? { ...row, md5: now.get(row.recipe), changed_while_read: true } : null))
    .filter(Boolean).map(row => ({ ...row, text: readFileSync(path(row.md5), 'utf8') }));

  function keepText(row) { keepFile(path(row.md5), row.body); }

  /** A definition longer than one page, read in parts of PART_CHARACTERS by its md5 and kept only when the joined text has
   *  that md5. A row that changes or goes while its parts are read is left unkept: the read by recipe reaches it as it is. */
  async function keepInParts({ md5, bytes }) {
    const parts = [];
    for (let from = 1; from <= bytes; from += PART_CHARACTERS) {
      const [read] = await readSql({ command, pin, credential, statements: [{ sql: PART, params: [md5, from, PART_CHARACTERS] }] });
      if (read.error) throw new Error(`${place.place}: ${read.error}`);
      if (!read.rows.length || typeof read.rows[0].part !== 'string') return;
      parts.push(read.rows[0].part);
    }
    const body = parts.join('');
    if (createHash('md5').update(body, 'utf8').digest('hex') === md5) keepText({ md5, body });
  }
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
