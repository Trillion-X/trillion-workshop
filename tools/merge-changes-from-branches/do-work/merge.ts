// tools/merge-changes-from-branches/do-work/merge.ts
//
// PURPOSE
//   The merge tool's operations over one owner's database: record, branch, move, hold, release, merge, resolve, undo, diff,
//   history, fetch and offer. Versions are rows of `versions`; a ref is the statements of the source `ref:<thing>#<ref>`, read
//   through the views ref_heads and ref_holds; the projected ref's head is the thing's `things` row. Run directly where the code
//   is: `node do-work/merge.ts < request.json` with TOOL_CALL_COMMAND naming the command that runs a tool (the answer is
//   printed as JSON); behind the engine for callers without the code, where the run's door on fd 3 carries its SQL calls
//   (the card's run adds --door, using the existing generic records-door client). `node do-work/merge.ts --rehearse <
//   case.json` is the no-side-effect run of a whole scenario (rehearse): its ops run on a throwaway PostgreSQL holding the
//   owner tables, so a gauntlet case (workflow:draw-a-gauntlets-cases) proves what each op answers without touching an owner.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every write goes through tool:run-sql-in-my-database as `statements` with `then: commit`: one transaction per operation
//      and database. The caller hands in the SQL road (`Io.sql`); this file opens no connection and holds no connection string.
//   2. A ref moves only by the compare-and-set insert: the next told number of the ref's source, `on conflict (source, told) do
//      nothing`. The mentions and the projection are written in the same statement and only when that insert made a row, so a
//      stale or refused operation writes no statement and no projection (law L4); its versions are written only while the told
//      number is still free. An op whose move was lost to someone else reads afresh and tries again under
//      pg_advisory_xact_lock of the source (up to names.json lost_race_attempts); with `expected` given it answers `stale`
//      with what was expected and what was found, and writes nothing. That holds for every op that writes a ref (record,
//      move, merge, resolve, undo, hold, release, fetch, offer): each asks staleRead before it writes.
//   3. Every write names what it read: the statement's detail holds `expected` (the told number read), the actor, the run, the
//      why and the checks that guarded it; a version's note holds the rule rows that merged it. A recorded version's note also
//      holds its lineage, made by this tool and never left to the caller: piece_id (the row that names the thing as its timeline,
//      read-data/names.json lineage.piece), continued_from (its parent) and operations_identity (the identity of the operations
//      file its file map keeps for the ref it was recorded on, at <folder>/<lineage.plans_folder>/<ref>.json), null where none.
//   4. A merge never spans databases and never lands a conflict: content still holding a `$conflict` (versions.open_conflicts,
//      also for markers a merge carried over) is kept on `conflict/<into>/<id8>` and the into ref does not move. A resolved
//      version whose parents are the same heads is landed by the next merge of those heads.
//   5. The source names no kind and no ref: every name it uses is read from read-data/names.json and the rule rows.
//   6. A merge reads history only as deep as its base needs: from the heads down by descending generation until the walk to
//      the best common ancestors ends (read-data/history.ts paintDownToCommon). Several best common ancestors are merged first
//      into one virtual base, kept as a version with note.virtual true (and the paths it left in conflict); its conflicts are
//      answered in base.virtual_conflicts, and a place both final sides still disagree on is a conflict of the merge itself.
//   7. A head only moves forward, for every op, kind and actor (One History V8, "no edit or save whose parent is not head"):
//      every tell that changes a ref's head carries the fast-forward check (FAST_FORWARD), inside the same compare-and-set
//      statement, so the new head descends from the head that was read. The one other move it lets through is the
//      settling of a parked conflict: an open-conflict head replaced by a version with the same parents (resolve). A move
//      backwards, onto another line, or to no head is refused by name and writes nothing; undo is a new version that reverts.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';
import { keptBytesHere } from '../../live-namespace/do-work/kept-bytes-on-this-computer.mjs';
import { identityCacheHere, openIdentityCache } from '../../live-namespace/do-work/local-identity-cache.mjs';
import { pooledReaders } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';
import { fileURLToPath } from 'node:url';
import { openRecordsDoor } from '../../records-door/read-data/records-door.mjs';
import { isDeepStrictEqual } from 'node:util';
import { CompiledRule, chooseRule, pathTokens, units, type Json, type Rule } from '../read-data/units.ts';
import { mergeContent, type Conflict, type Hooks, type ToolAnswer } from '../read-data/ways.ts';
import {
  ancestorsOf, applyResolutions, conflictRefOf, isAncestor, paintDownToCommon, refMatches, sortedParents, sourceOf, tips, toldOf,
  unitDiff, versionId, type Graph, type Resolution,
} from '../read-data/history.ts';

const NAMES = JSON.parse(readFileSync(new URL('../read-data/names.json', import.meta.url), 'utf8'));

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;
export type SqlRequest = { database: string; sql?: string; params?: Json[]; statements?: { sql: string; params?: Json[] }[]; then?: 'commit' | 'rollback' };
export type CacheOptions = { dir: string; budgetBytes: number };
export type SqlAnswer = { columns?: string[]; rows: Row[]; row_count?: number };
export type Io = {
  sql: (request: SqlRequest) => Promise<SqlAnswer>;
  callTool?: (tool: string, input: Json) => Promise<ToolAnswer>;
  readBytes?: Hooks['readBytes'];
  keepBytes?: Hooks['keepBytes'];
  /** Opens the connections later reads will ask together, before they are asked (the pool of readers' warm). */
  warm?: (database: string) => void;
  /** The local identity cache (live-namespace local-identity-cache.mjs): a version is read from the database once, by its id. */
  cache?: { get: (key: string) => Uint8Array | null; put: (key: string, bytes: Uint8Array) => void };
};
export type Answer = {
  status: 'done' | 'same' | 'stale' | 'refused' | 'conflicted';
  thing?: string; ref?: string; sequence?: number; version?: string | null; parents?: string[];
  conflicts?: Conflict[]; conflict_ref?: string;
  refused?: { why: string; rule?: string; check?: string; failing?: Json[] };
  stale?: { expected: number; found: number; found_head: string | null; parent?: string | null };
  resolver?: string;
  wrote?: { versions: number; statements: number; rows: number };
  read_back?: { ref_head: string | null; things_head: string | null; landed: boolean };
  [more: string]: unknown;
};

type Version = { id: string; thing: string; kind: string; content: Json; parents: string[]; note?: Json };
type RefState = { ref: string; source: string; sequence: number; head: string | null; change: string | null; holder: string | null; held_now: boolean; holds_until: string | null };
type Check = { check: string; runner: string; spec: string; why: string; rule: string };
type Tell = {
  database: string; thing: string; ref: string; change: string; read: number; before: string | null; after: string | null;
  detail: Row; by: string; version?: string; holdsUntilSeconds?: number; projection?: { kind: string; content: Json; version: string | null };
  checks?: Check[]; checkValues?: Row; lock?: boolean;
};

// ---------------------------------------------------------------- the SQL road

async function read(io: Io, database: string, sql: string, params: Json[] = []): Promise<Row[]> {
  return (await io.sql({ database, sql, params })).rows;
}

/** One transaction (invariant 1); answers each statement's rows. A committed batch the database refuses is rolled back and the
 *  sql tool fails the call with the database's words, so a refusal reaches the caller as the call's error. */
async function transaction(io: Io, database: string, statements: { sql: string; params?: Json[] }[]): Promise<Row[]> {
  // The engine's run of the SQL tool answers each statement under `rows`; the local reader (sql_here.py --lines) under
  // `statements`, its own documented shape. Reading only `rows` made every write that went through the local reader answer
  // "refused" after it had committed (Dec 9 2026: a record, a branch and a merge each wrote and then answered
  // "(intermediate value) is not iterable" or "Cannot read properties of undefined (reading 'length')").
  const answer = await io.sql({ database, statements, then: 'commit' }) as SqlAnswer & { statements?: Row[] };
  const each = answer.rows ?? answer.statements;
  if (!Array.isArray(each)) throw new Error('The SQL tool answered the transaction with neither rows nor statements.');
  return each;
}

/** Replaces `$name` placeholders in DATA SQL (a check's spec) with numbered parameters after `offset`. */
function bindNamed(sql: string, values: Row, offset: number): { sql: string; params: Json[] } {
  const params: Json[] = [];
  const order: string[] = [];
  const text = sql.replace(/\$([a-z_][a-z0-9_]*)/g, (_whole, name: string) => {
    if (!(name in values)) throw new Error(`The check names $${name}, which a move does not give (${Object.keys(values).join(', ')}).`);
    let at = order.indexOf(name);
    if (at < 0) { order.push(name); params.push(values[name]); at = order.length - 1; }
    return `$${offset + at + 1}`;
  });
  return { sql: text, params };
}

const ownerOf = (database: string): string => (database.endsWith(NAMES.owner_suffix) ? database.slice(0, -NAMES.owner_suffix.length) : database);
const isThingsRow = (thing: string): boolean => !thing.includes('/');
const countConflicts = (value: Json): number => {
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + countConflicts(item), 0);
  if (value !== null && typeof value === 'object') {
    return (Object.prototype.hasOwnProperty.call(value, '$conflict') ? 1 : 0)
      + Object.values(value).reduce((sum: number, item) => sum + countConflicts(item as Json), 0);
  }
  return 0;
};

// ---------------------------------------------------------------- reads

async function readRefs(io: Io, database: string, thing: string, refs: string[]): Promise<Map<string, RefState>> {
  const unique = [...new Set(refs)];
  const rows = await read(io, database, `select s.ref, s.src as source,
      coalesce((select max(x.told) from public.statements x where x.source = s.src), '0') as last_told,
      h.head, h.change, o.holder, o.holds_until, coalesce(o.held_now, false) as held_now
    from unnest($1::text[], $2::text[]) as s(src, ref)
    left join public.ref_heads h on h.source = s.src
    left join public.ref_holds o on o.source = s.src`, [unique.map(ref => sourceOf(thing, ref)), unique]);
  return new Map(rows.map(row => [row.ref, refStateOf(row)]));
}

const REF_STATE_SQL = `select s.ref, s.src as source,
      coalesce((select max(x.told) from public.statements x where x.source = s.src), '0') as last_told,
      h.head, h.change, o.holder, o.holds_until, coalesce(o.held_now, false) as held_now`;

function refStateOf(row: Row): RefState {
  return {
    ref: row.ref, source: row.source, sequence: Number(row.last_told), head: row.head ?? null, change: row.change ?? null,
    holder: row.holder ?? null, held_now: row.held_now === true, holds_until: row.holds_until ?? null,
  };
}

/**
 * What a record needs from the owner database, in one round trip: the ref's state, its head version, the thing's kind, the
 * piece that names the thing as its timeline and the owner's rule rows. Each round trip through the engine's door costs seconds,
 * so a record reads once.
 */
async function readForRecord(io: Io, database: string, thing: string, ref: string): Promise<{ state: RefState; head: (Version & Row) | undefined; thingKind: string | null; pieceId: string | null; ownerRules: Row[] }> {
  const row = (await read(io, database, `with st as (${REF_STATE_SQL}
    from (select $1::text as src, $2::text as ref) as s
    left join public.ref_heads h on h.source = s.src
    left join public.ref_holds o on o.source = s.src)
    select row_to_json(st) as state,
      (select row_to_json(v) from (select id, thing, kind, content, parents, generation, made_by, made_by_run, note, open_conflicts
        from public.versions where id = (select head from st)) as v) as head,
      (select kind from public.things where id = $3) as thing_kind,
      (select id from public.things where kind = $5 and facts ->> $6 = $3 order by id limit 1) as piece_id,
      coalesce((select json_agg(r order by r.id) from (select id, kind, head, facts from public.things
        where kind = any($4::text[]) and state <> 'retired') as r), '[]') as rules
    from st`, [sourceOf(thing, ref), ref, isThingsRow(thing) ? thing : null, [NAMES.rule_kinds.merge, NAMES.rule_kinds.ref], NAMES.lineage.piece.kind, NAMES.lineage.piece.fact]))[0] ?? {};
  return { state: refStateOf(row.state ?? { ref, source: sourceOf(thing, ref), last_told: '0' }), head: row.head ?? undefined,
    thingKind: row.thing_kind ?? null, pieceId: row.piece_id ?? null, ownerRules: row.rules ?? [] };
}

/** The graph of every version the heads descend from (ids, parents, generation, kind). */
async function readGraph(io: Io, database: string, heads: string[]): Promise<{ graph: Graph; kinds: Map<string, string> }> {
  const rows = heads.length === 0 ? [] : await read(io, database, `with recursive up(id) as (
      select unnest($1::text[]) union select unnest(v.parents) from public.versions v join up on v.id = up.id)
    select v.id, v.parents, v.generation, v.kind from public.versions v join up on v.id = up.id`, [heads]);
  const graph: Graph = new Map(rows.map(row => [row.id, { id: row.id, parents: row.parents ?? [], generation: Number(row.generation) }]));
  return { graph, kinds: new Map(rows.map(row => [row.id, row.kind])) };
}

/**
 * The version graph read only as deep as a merge needs (invariant 6): from the heads down to a floor generation, the floor
 * lowered (the window times 4 each time) only while the walk to the best common ancestors still reaches unread parents.
 */
function graphReader(io: Io, database: string) {
  const graph: Graph = new Map();
  const kinds = new Map<string, string>();
  let floor = Number.POSITIVE_INFINITY;
  const load = async (heads: string[], below: number) => {
    const rows = await read(io, database, `with recursive up(id) as (
        select unnest($1::text[]) union select unnest(v.parents) from public.versions v join up on v.id = up.id where v.generation >= $2)
      select v.id, v.parents, v.generation, v.kind from public.versions v join up on v.id = up.id`, [heads, below]);
    for (const row of rows) {
      graph.set(row.id, { id: row.id, parents: row.parents ?? [], generation: Number(row.generation) });
      kinds.set(row.id, row.kind);
    }
    floor = Math.min(floor, below);
  };
  const reach = async (heads: string[], window: number) => {
    const generations = new Map(heads.filter(head => graph.has(head)).map(head => [head, graph.get(head)!.generation]));
    const unread = heads.filter(head => !graph.has(head));
    if (unread.length > 0) {
      for (const row of await read(io, database, 'select id, generation from public.versions where id = any($1::text[])', [unread])) {
        generations.set(row.id, Number(row.generation));
      }
      const missing = heads.filter(head => !generations.has(head));
      if (missing.length > 0) throw new Error(`This database does not hold ${missing.join(', ')}.`);
    }
    const below = Math.max(0, Math.min(...generations.values()) - window);
    if (below < floor || unread.length > 0) await load(heads, Math.min(below, floor));
  };
  return {
    graph, kinds,
    get floor() { return floor; },
    /** Loads the graph deep enough to tell which heads descend from which. */
    reach: (heads: string[]) => reach(heads, NAMES.base_window),
    /** The best common ancestors of the heads, read no deeper than the walk needs. */
    async basesOf(heads: string[]): Promise<{ bases: string[]; visited: number }> {
      for (let window = NAMES.base_window; ; window *= 4) {
        await reach(heads, window);
        const painted = paintDownToCommon(graph, heads);
        if (!painted.needsMore) return painted;
        if (floor === 0) throw new Error('The history names a parent this database does not hold.');
      }
    },
  };
}

/** The versions' rows by id. A version's id is the hash of what it holds, so a row read once is kept in the local identity cache
 *  (when the caller gave one) and never crosses the network again; the rows not held are read together in one statement. */
async function readVersions(io: Io, database: string, ids: string[]): Promise<Map<string, Version & Row>> {
  const found = new Map<string, Version & Row>();
  const unread: string[] = [];
  for (const id of new Set(ids)) {
    const held = io.cache?.get(`version-${database}-${id}`);
    let row: (Version & Row) | null = null;
    if (held) { try { row = JSON.parse(Buffer.from(held).toString('utf8')); } catch { row = null; } }
    if (row?.id === id) found.set(id, row); else unread.push(id);
  }
  if (unread.length === 0) return found;
  // One statement for each row: a row is a few hundred KB and one connection carries about 0.1 MB a second to a far server
  // (measured Dec 9 2026), so rows asked together are carried on the readers' separate connections at the same time.
  const rows = (await Promise.all(unread.map(id => read(io, database, `select id, thing, kind, content, parents, generation, made_by,
    made_by_run, note, open_conflicts from public.versions where id = $1`, [id])))).flat();
  for (const row of rows) {
    found.set(row.id, row as Version & Row);
    io.cache?.put(`version-${database}-${row.id}`, Buffer.from(JSON.stringify(row)));
  }
  return found;
}

type Rules = { merge: (kind: string) => { rule: Rule; id: string | null }; ref: (kind: string, ref: string) => (Row & { id: string })[] };

/** The rule rows for a kind, owner database first, then each database in `rules_from` (the agency). */
async function readRules(io: Io, database: string, rulesFrom: string[] = [], ownerRules?: Row[]): Promise<Rules> {
  const layers: Row[][] = ownerRules ? [ownerRules] : [];
  layers.push(...await Promise.all((ownerRules ? rulesFrom : [database, ...rulesFrom]).map(db => read(io, db,
    `select id, kind, head, facts from public.things where kind = any($1::text[]) and state <> 'retired' order by id`,
    [[NAMES.rule_kinds.merge, NAMES.rule_kinds.ref]]))));
  return {
    merge: kind => {
      const rows = layers.map(layer => layer.filter(row => row.kind === NAMES.rule_kinds.merge));
      const chosen = chooseRule(kind, rows.map(layer => layer.map(row => ({ ...row.facts, $row: row }))));
      const row = (chosen.rule as Row).$row as Row | undefined;
      const { $row: _dropped, ...rule } = chosen.rule as Row;
      return { rule: rule as Rule, id: row ? (row.head ?? row.id) : null };
    },
    ref: (kind, ref) => layers.flat().filter(row => row.kind === NAMES.rule_kinds.ref
      && [kind, '*'].includes(row.facts?.for_kind) && refMatches(String(row.facts?.refs ?? ''), ref)) as (Row & { id: string })[],
  };
}

// ---------------------------------------------------------------- writes

function versionStatement(version: Version, by: string, run: string | null, guard?: { source: string; told: string }): { sql: string; params: Json[] } {
  const params: Json[] = [version.id, version.thing, version.kind, JSON.stringify(version.content), JSON.stringify(sortedParents(version.parents)),
    by, run, JSON.stringify(version.note ?? {})];
  let where = '';
  if (guard) { params.push(guard.source, guard.told); where = 'where not exists (select 1 from public.statements where source = $9 and told = $10)'; }
  return {
    sql: `insert into public.versions (id, thing, kind, content, parents, made_by, made_by_run, note)
      select $1, $2, $3, $4::jsonb, array(select jsonb_array_elements_text($5::jsonb)), $6, $7, $8::jsonb ${where}
      on conflict (id) do nothing`,
    params,
  };
}

/** The compare-and-set tell (invariant 2) with its mentions, its checks as conditions and the projection, as one statement. */
function tellStatement(tell: Tell): { sql: string; params: Json[] } {
  const told = toldOf(tell.read + 1);
  const params: Json[] = [sourceOf(tell.thing, tell.ref), told, tell.change, tell.ref,
    tell.before === null ? null : JSON.stringify(tell.before), tell.after === null ? null : JSON.stringify(tell.after),
    JSON.stringify(tell.detail), NAMES.meanings[tell.change] ?? null, tell.holdsUntilSeconds ?? null,
    JSON.stringify([
      { role: 'thing', scheme: 'thing', value: tell.thing },
      { role: 'actor', scheme: 'actor', value: tell.by },
      ...(tell.version ? [{ role: 'version', scheme: 'version', value: tell.version }] : []),
    ])];
  const conditions: string[] = [];
  if (tell.version) { params.push(tell.version); conditions.push(`exists (select 1 from public.versions where id = $${params.length})`); }
  for (const check of tell.checks ?? []) {
    if (check.runner !== 'sql') continue;
    const bound = bindNamed(check.spec, tell.checkValues ?? {}, params.length);
    params.push(...bound.params);
    conditions.push(`not exists (${bound.sql})`);
  }
  let projection = '';
  let projected = '0';
  if (tell.projection) {
    const at = params.length;
    params.push(tell.thing, tell.projection.kind, JSON.stringify(tell.projection.content), tell.projection.version, tell.by);
    projection = `, projected as (
      insert into public.things (id, kind, title, identity, facts, set_by, state, head, made_by)
      select $${at + 1}, $${at + 2}, coalesce($${at + 3}::jsonb ->> 'title', $${at + 1}), $${at + 3}::jsonb ->> 'identity',
        coalesce($${at + 3}::jsonb -> 'facts', '{}'::jsonb), coalesce($${at + 3}::jsonb -> 'set_by', '{}'::jsonb),
        coalesce($${at + 3}::jsonb ->> 'state', 'working'), $${at + 4}, $${at + 5}
      where exists (select 1 from moved)
      on conflict (id) do update set kind = excluded.kind, title = excluded.title, identity = excluded.identity, facts = excluded.facts,
        set_by = excluded.set_by, state = excluded.state, head = excluded.head, changed_at = now()
      returning 1)`;
    projected = '(select count(*) from projected)';
  }
  return {
    sql: `with moved as (
        insert into public.statements (source, told, place, change, at, key, before, after, detail, meaning, holds_until)
        select $1, $2, '${NAMES.place}', $3, now(), $4, $5::jsonb, $6::jsonb, $7::jsonb, $8,
          case when $9::integer is null then null else now() + make_interval(secs => $9::integer) end
        ${conditions.length ? `where ${conditions.join(' and ')}` : ''}
        on conflict (source, told) do nothing
        returning id),
      mentioned as (
        insert into public.mentions (statement, role, scheme, value)
        select moved.id, m.role, m.scheme, m.value from moved, jsonb_to_recordset($10::jsonb) as m(role text, scheme text, value text)
        on conflict do nothing returning 1)${projection}
      select (select id from moved) as statement, (select count(*) from mentioned) as mentions, ${projected} as rows`,
    params,
  };
}

/**
 * The fast-forward check every head-moving tell carries (invariant 7): it finds a row, and so refuses the tell, unless the
 * asked head descends from the head that was read. The walk goes from the asked version down its parents only while a
 * version's generation is above the read head's, so it reads the versions between the two heads and no deeper. The one other
 * move it lets through settles a parked conflict: a head still holding an open conflict replaced by a version with the same
 * parents (resolve). A move to no head (after null) finds a row too. An asked version the transaction did not write (its
 * told number was taken by another actor first, so versionStatement skipped it) finds none: that tell loses its race by the
 * compare-and-set and is read again and retried (invariant 2), never refused as a move backwards.
 */
const FAST_FORWARD: Check = {
  check: 'fast-forward', runner: 'sql', rule: 'tool:merge-changes-from-branches#fast-forward',
  why: 'A head only moves forward: the asked version is not made from the head this ref has now. Read the head, make the change from it (or merge it), and save that.',
  spec: `select $before::text as head, $after::text as asked
    where ($after::text is null or exists (select 1 from public.versions x where x.id = $after::text))
    and not exists (
      with recursive down(id, generation) as (
          select v.id, v.generation from public.versions v where v.id = $after::text
        union
          select p.id, p.generation from down
            join public.versions c on c.id = down.id
            join public.versions p on p.id = any(c.parents)
           where down.generation > (select b.generation from public.versions b where b.id = $before::text))
      select 1 from down where down.id = $before::text)
    and not exists (select 1 from public.versions b join public.versions a on a.id = $after::text
      where b.id = $before::text and b.open_conflicts > 0 and a.parents = b.parents)`,
};

/** The tell with the fast-forward check added when it changes the head (a tell that keeps its head, a hold or a release, or
 * makes a ref's first head, has nothing to descend from). */
function withFastForward(tell: Tell): Tell {
  if (tell.before === null || tell.before === tell.after) return tell;
  return { ...tell, checks: [...(tell.checks ?? []), FAST_FORWARD], checkValues: { ...(tell.checkValues ?? {}), before: tell.before, after: tell.after } };
}

function checkStatements(checks: Check[], values: Row): { sql: string; params: Json[] }[] {
  return checks.filter(check => check.runner === 'sql').map(check => bindNamed(check.spec, values, 0));
}

/** Writes the versions and one tell in one transaction; answers what the tell did and the failing rows of each check. */
async function writeTell(io: Io, given: Tell, versions: Version[], run: string | null, readBackToo = false): Promise<{ statement: number | null; rows: number; versions: number; failing: { check: Check; rows: Row[] }[]; readBack?: Row }> {
  const tell = withFastForward(given);
  const guard = { source: sourceOf(tell.thing, tell.ref), told: toldOf(tell.read + 1) };
  const sqlChecks = (tell.checks ?? []).filter(check => check.runner === 'sql');
  const statements = [
    ...(tell.lock ? [{ sql: 'select pg_advisory_xact_lock(hashtext($1))', params: [guard.source] as Json[] }] : []),
    ...versions.map(version => versionStatement(version, tell.by, run, guard)),
    ...checkStatements(sqlChecks, tell.checkValues ?? {}),
    tellStatement(tell),
    // The read-back in the same transaction, after the tell: one round trip, not two.
    ...(readBackToo ? [{ sql: READ_BACK_SQL, params: [guard.source, tell.thing] as Json[] }] : []),
  ];
  const answers = await transaction(io, tell.database, statements);
  const offset = tell.lock ? 1 : 0;
  const last = answers[answers.length - (readBackToo ? 2 : 1)].rows[0] ?? {};
  return {
    readBack: readBackToo ? (answers[answers.length - 1].rows[0] ?? {}) : undefined,
    statement: last.statement === null || last.statement === undefined ? null : Number(last.statement),
    rows: Number(last.rows ?? 0),
    versions: answers.slice(offset, offset + versions.length).reduce((sum, answer) => sum + Number(answer.row_count ?? 0), 0),
    failing: sqlChecks.map((check, index) => ({ check, rows: answers[offset + versions.length + index].rows })),
  };
}

/** The first check whose rows refused a tell that wrote no statement, as the answer's refused; null when it lost a race. */
function refusedByCheck(wrote: { failing: { check: Check; rows: Row[] }[] }): Answer['refused'] | null {
  const failing = wrote.failing.find(found => found.rows.length > 0);
  return failing ? { why: failing.check.why, rule: failing.check.rule, check: failing.check.check, failing: failing.rows as Json[] } : null;
}

const READ_BACK_SQL = `select (select head from public.ref_heads where source = $1) as ref_head,
      (select head from public.things where id = $2) as things_head`;

async function readBack(io: Io, database: string, thing: string, ref: string, version: string | null, given?: Row): Promise<Answer['read_back']> {
  const row = given ?? (await read(io, database, READ_BACK_SQL, [sourceOf(thing, ref), thing]))[0] ?? {};
  const projected = ref === NAMES.projected_ref && isThingsRow(thing);
  return {
    ref_head: row.ref_head ?? null, things_head: row.things_head ?? null,
    landed: row.ref_head === version && (!projected || row.things_head === version),
  };
}

// ---------------------------------------------------------------- the guards a move passes

function moverRefused(rules: (Row & { id: string })[], by: string): Answer['refused'] | null {
  for (const rule of rules) {
    const movers: string[] | undefined = rule.facts?.movers;
    if (!movers || movers.includes('*') || movers.includes(by) || movers.includes(`actor:${by}`)) continue;
    return { why: `${by} is not among the movers of this ref (${movers.join(', ')}); a grant is read as its actor only when the grant names the actor.`, rule: rule.id };
  }
  return null;
}

function takeRefused(rules: (Row & { id: string })[], froms: string[]): Answer['refused'] | null {
  for (const rule of rules) {
    const may: string[] | undefined = rule.facts?.may_take_from;
    if (!may) continue;
    const outside = froms.filter(from => !may.some(glob => refMatches(glob, from)));
    if (outside.length > 0) return { why: `This ref may take only from ${may.join(', ')}; ${outside.join(', ')} is not one of them.`, rule: rule.id };
  }
  return null;
}

function checksOf(rules: (Row & { id: string })[]): Check[] {
  return rules.flatMap(rule => (rule.facts?.checks ?? []).map((check: Row) => ({ ...check, rule: rule.id }) as Check));
}

/** Checks a runner other than sql answers before the write: a tool asked with the move; any other runner is refused. */
async function outsideChecks(io: Io, checks: Check[], values: Row): Promise<Answer['refused'] | null> {
  for (const check of checks) {
    if (check.runner === 'sql') continue;
    if (check.runner.startsWith('tool:') && io.callTool) {
      const answer = await io.callTool(check.runner, { check: check.check, spec: check.spec as Json, ...values } as Json) as Row;
      if (answer.pass === true) continue;
      return { why: answer.why ?? check.why, rule: check.rule, check: check.check, failing: answer.failing ?? [] };
    }
    return { why: `The check ${check.check} runs by ${check.runner}, which this run cannot reach, so the move is refused rather than unguarded.`, rule: check.rule, check: check.check };
  }
  return null;
}

// ---------------------------------------------------------------- one move of a ref, used by every op that moves one

type MoveAsk = {
  io: Io; database: string; thing: string; ref: string; to: string; kind: string; content: Json; versions: Version[];
  by: string; run: string | null; why?: string; expected?: number; froms?: string[]; rules: Rules; note?: Row;
  lock?: boolean; state?: RefState;
};

/**
 * The stale answer when the caller named the told number it read (`expected`) and the ref has been told past it; null when
 * it named none or read the number the ref holds. Every write of a ref asks this first, whichever op makes it (One History
 * V9, Dec 16 2026: undo, resolve and fetch ignored `expected`, so 216 of the 1440 one-history gauntlet cases landed a save
 * made from a stale read; the card promises "a move answers stale when it changed").
 */
function staleRead(expected: number | undefined, state: RefState): Answer | null {
  if (expected === undefined || expected === state.sequence) return null;
  return { status: 'stale', stale: { expected, found: state.sequence, found_head: state.head }, wrote: { versions: 0, statements: 0, rows: 0 } };
}

async function moveRef(ask: MoveAsk): Promise<Answer> {
  const { io, database, thing, ref, to, by } = ask;
  const state = ask.state ?? (await readRefs(io, database, thing, [ref])).get(ref)!;
  const base: Answer = { status: 'done', thing, ref, version: to, parents: ask.versions.find(version => version.id === to)?.parents };
  const stale = staleRead(ask.expected, state);
  if (stale) return { ...base, ...stale };
  if (state.held_now && state.holder !== by) return { ...base, status: 'refused', refused: { why: `${ref} is held by ${state.holder} until ${state.holds_until}.` } };
  if (state.head === to) return { ...base, status: 'same', sequence: state.sequence, read_back: await readBack(io, database, thing, ref, to) };
  const refRules = ask.rules.ref(ask.kind, ref);
  const refused = moverRefused(refRules, by) ?? (ask.froms ? takeRefused(refRules, ask.froms) : null);
  if (refused) return { ...base, status: 'refused', refused };
  const checks = checksOf(refRules);
  const values = { merged: to, merged_content: JSON.stringify(ask.content), thing, ref, by };
  const outside = await outsideChecks(io, checks, values);
  if (outside) return { ...base, status: 'refused', refused: outside };
  const projected = ref === NAMES.projected_ref && isThingsRow(thing);
  const tell: Tell = {
    database, thing, ref, change: state.sequence === 0 && !state.head ? 'made' : 'moved', read: state.sequence,
    before: state.head, after: to, by, version: to, checks, checkValues: values, lock: ask.lock,
    detail: { by, run: ask.run, expected: state.sequence, why: ask.why ?? null, gates: checks.map(check => check.check), ...(ask.note ?? {}) },
    projection: projected ? { kind: ask.kind, content: ask.content, version: to } : undefined,
  };
  const wrote = await writeTell(io, tell, ask.versions, ask.run, true);
  if (wrote.statement === null) {
    const refused = refusedByCheck(wrote);
    if (refused) return { ...base, status: 'refused', refused, wrote: { versions: wrote.versions, statements: 0, rows: 0 } };
    const now = (await readRefs(io, database, thing, [ref])).get(ref)!;
    const retry = ask.expected === undefined;
    return { ...base, status: 'stale', stale: { expected: state.sequence, found: now.sequence, found_head: now.head, ...(retry ? { retry } : {}) }, wrote: { versions: wrote.versions, statements: 0, rows: 0 } };
  }
  return {
    ...base, sequence: state.sequence + 1, wrote: { versions: wrote.versions, statements: 1, rows: wrote.rows },
    read_back: await readBack(io, database, thing, ref, to, wrote.readBack),
  };
}

/** Tells a ref that is not moved by a version (held, released, closed): compare-and-set like every tell. */
async function tellOnly(io: Io, database: string, thing: string, ref: string, change: string, by: string, detail: Row, state: RefState, holdsUntilSeconds?: number, expected?: number): Promise<Answer> {
  const stale = staleRead(expected, state);
  if (stale) return { ...stale, thing, ref };
  const wrote = await writeTell(io, {
    database, thing, ref, change, read: state.sequence, before: state.head, after: state.head, by, holdsUntilSeconds,
    detail: { by, expected: state.sequence, ...detail },
  }, [], null);
  if (wrote.statement === null) {
    const now = (await readRefs(io, database, thing, [ref])).get(ref)!;
    return { status: 'stale', thing, ref, stale: { expected: state.sequence, found: now.sequence, found_head: now.head }, wrote: { versions: 0, statements: 0, rows: 0 } };
  }
  return { status: 'done', thing, ref, sequence: state.sequence + 1, version: state.head, wrote: { versions: 0, statements: 1, rows: 0 } };
}

// ---------------------------------------------------------------- the operations

type Ask = Row & { op: string; database: string; thing: string; by: string };

/**
 * The three facts every recorded version carries (grade_rule:a-later-cut-of-a-piece-names-its-parent-and-operations, T20-06), made
 * here in the one place that records a version so no workflow has to remember them: the piece that names the thing as its
 * timeline (null when none does), the version this one continues (null for a thing's first), and the identity of the operations
 * file the version's file map keeps for the ref it is recorded on, at <folder>/<plans_folder>/<ref>.json (null when the map
 * holds none; a map holding the same ref's file in two folders cannot say which operations made this version, so it is refused).
 */
function lineageOf(thing: string, ref: string, parents: string[], content: Json, pieceId: string | null): Row {
  const files = (content as Row | null)?.files;
  const suffix = `${NAMES.lineage.plans_folder}/${ref}.json`;
  const named = files && !Array.isArray(files) && typeof files === 'object'
    ? Object.keys(files).filter(key => key === suffix || key.endsWith(`/${suffix}`)) : [];
  if (named.length > 1) {
    throw new Error(`${thing}'s files hold the operations of ${ref} in ${named.length} places (${named.join(', ')}); a version names one operations file.`);
  }
  const identity = named.length === 1 ? (files as Row)[named[0]] : null;
  return { piece_id: pieceId, continued_from: parents[0] ?? null, operations_identity: typeof identity === 'string' ? identity : null };
}

/** A caller's note with the lineage: a fact the tool knows replaces the caller's; one it does not know leaves the caller's. */
function noteWithLineage(given: Json | undefined, lineage: Row): Row {
  const note: Row = given === undefined || given === null ? {} : typeof given === 'object' && !Array.isArray(given) ? { ...given } : { why: given };
  for (const [key, value] of Object.entries(lineage)) if (value !== null || !(key in note)) note[key] = value;
  return note;
}

async function opRecord(ask: Ask, io: Io): Promise<Answer> {
  const ref = ask.ref ?? NAMES.default_ref;
  const known = await readForRecord(io, ask.database, ask.thing, ref);
  const state = known.state;
  const head = known.head;
  const named = (ask.content as Row | undefined)?.kind;
  const kind = ask.kind ?? head?.kind ?? known.thingKind ?? (typeof named === 'string' ? named : undefined);
  if (!kind) throw new Error(`The kind of ${ask.thing} is not known: give kind.`);
  const members: Version[] = [];
  let content: Json;
  if (ask.set !== undefined) {
    content = structuredClone((head?.content ?? {}) as Json) as Row as Json;
    for (const [path, given] of Object.entries(ask.set as Row)) {
      const keys = pathTokens(path).map(token => {
        if ('key' in token) return token.key;
        if ('name' in token) return token.name;
        throw new Error(`set names ${path}; set reaches places by keys only (quote a key holding a dot: files["clip.mp4"]).`);
      });
      let here = content as Row;
      for (const key of keys.slice(0, -1)) here = (here[key] ??= {});
      const last = keys[keys.length - 1];
      if (given !== null && typeof given === 'object' && 'kind' in given && 'content' in given && Object.keys(given).length === 2) {
        const before = typeof here[last] === 'string' && here[last].startsWith('1f:') ? [here[last]] : [];
        const member = { thing: last, kind: given.kind, content: given.content, parents: before } as Version;
        member.id = versionId(member.thing, member.kind, member.content, member.parents);
        members.push(member);
        here[last] = member.id;
      } else {
        here[last] = given;
      }
    }
  } else if (ask.content !== undefined) {
    // A step that took content from an earlier step's answer and found none hands in null or nothing; that is refused by name
    // here, never walked (Dec 10 2026: "Cannot convert undefined or null to object" told the caller nothing).
    if (ask.content === null || typeof ask.content !== 'object' || Array.isArray(ask.content)) {
      throw new Error(`record's content must be an object (the version's content); it is ${ask.content === null ? 'null' : Array.isArray(ask.content) ? 'a list' : typeof ask.content}. A step that fills it from an earlier step's answer got none.`);
    }
    content = ask.content;
  } else {
    throw new Error('record needs content or set: a step that fills content from an earlier step\'s answer got none.');
  }
  const review = ask.note?.review;
  if (review !== undefined) {
    const files = (content as Row | null)?.files;
    const sameFile = files && !Array.isArray(files) && typeof files === 'object' &&
      Object.values(files).includes(review?.identity);
    if (!review || typeof review.identity !== 'string' || !/^1f:[a-f0-9]{64}$/.test(review.identity) ||
        !Number.isSafeInteger(review.bytes) || review.bytes <= 0 ||
        typeof review.media_type !== 'string' || !/^video\/[a-z0-9.+-]+$/.test(review.media_type) ||
        typeof review.run !== 'string' || !review.run.trim() || review.run !== ask.run ||
        typeof review.step !== 'string' || !review.step.trim() || typeof review.ready !== 'boolean' || !sameFile) {
      return { status: 'refused', thing: ask.thing, ref, refused: {
        why: 'The review note must name a video identity in the version’s files and the exact run and edit step.',
      } };
    }
  }
  // A writer that names the version it was made from (parent) is a fast-forward only: when the ref has moved on, nothing is
  // written and the answer names the head it found (Dec 9 2026, T20-10: a version made from an older edit must not land on top).
  if (ask.parent !== undefined && (ask.parent ?? null) !== state.head) {
    return { status: 'stale', thing: ask.thing, ref, stale: { expected: state.sequence, found: state.sequence, found_head: state.head, parent: ask.parent }, wrote: { versions: 0, statements: 0, rows: 0 } };
  }
  const parents = state.head ? [state.head] : [];
  const version: Version = { id: versionId(ask.thing, kind, content, parents), thing: ask.thing, kind, content, parents,
    note: noteWithLineage(ask.note, lineageOf(ask.thing, ref, parents, content, known.pieceId)) };
  if (state.head && head && versionId(ask.thing, kind, content, head.parents) === state.head) {
    if (review !== undefined && !isDeepStrictEqual(review, (head.note as Row | undefined)?.review)) {
      return { status: 'refused', thing: ask.thing, ref, refused: { why: 'That saved version has a different review note.' } };
    }
    return { status: 'same', thing: ask.thing, ref, version: state.head, sequence: state.sequence };
  }
  // Full content was assembled outside this read. It must name the parent or ref
  // sequence it was assembled from; otherwise a stale snapshot could overwrite a
  // concurrent edit while acquiring that edit as its new parent. A set operation
  // is applied to the head read here, so it may still retry against a newer head.
  // The identical-content return above is a read-only retry and needs no token.
  if (state.head && ask.set === undefined && ask.parent === undefined && ask.expected === undefined) {
    return { status: 'refused', thing: ask.thing, ref, refused: {
      why: 'Replacing a saved version needs parent or expected: the version or ref sequence this content was made from. Read the current head and prepare the change from it.',
    }, wrote: { versions: 0, statements: 0, rows: 0 } };
  }
  const rules = await readRules(io, ask.database, ask.rules_from, known.ownerRules);
  return moveRef({
    io, database: ask.database, thing: ask.thing, ref, to: version.id, kind, content, versions: [...members, version], by: ask.by,
    run: ask.run ?? null, why: ask.why, expected: ask.expected, rules, state, lock: ask.$retried === true,
  });
}

/** Resolves a ref name or a version id to a version id. */
async function headOf(io: Io, database: string, thing: string, name: string): Promise<string | null> {
  if (/^1f:[0-9a-f]{64}$/.test(name)) return (await readVersions(io, database, [name])).has(name) ? name : null;
  return (await readRefs(io, database, thing, [name])).get(name)?.head ?? null;
}

/**
 * Every ref a branch makes, as one statement: each ref's first tell (told 1) is the compare-and-set insert of tellStatement,
 * done for all names at once over unnest, with each made tell's mentions. One statement, so a fork of any size is one
 * transaction (a statement per name passed run-sql's limit of 200 statements at 200 names); a name another actor made
 * meanwhile is not made here, and the answer counts only the refs this statement made.
 */
function branchStatement(ask: Ask, names: string[], from: string, guards: { checks: Check[]; values: Row }[]): { sql: string; params: Json[]; sqlChecks: Check[] } {
  const gates = [...new Set(guards.flatMap(guard => guard.checks.map(check => check.check)))];
  const detail = { by: ask.by, run: ask.run ?? null, expected: 0, from: ask.from, ...(gates.length ? { gates } : {}) };
  const mentions = [{ role: 'thing', scheme: 'thing', value: ask.thing }, { role: 'actor', scheme: 'actor', value: ask.by },
    { role: 'version', scheme: 'version', value: from }];
  const params: Json[] = [names.map(name => sourceOf(ask.thing, name)), names, toldOf(1), JSON.stringify(from), JSON.stringify(detail),
    NAMES.meanings.made ?? null, from, JSON.stringify(mentions), ask.thing];
  const failures: string[] = [];
  const sqlChecks: Check[] = [];
  for (const { checks, values } of guards) {
    for (const check of checks) {
      if (check.runner !== 'sql') continue;
      const bound = bindNamed(check.spec, values, params.length);
      params.push(...bound.params);
      failures.push(`select ${sqlChecks.length} as check_index, to_jsonb(f) as evidence from (${bound.sql}) f`);
      sqlChecks.push(check);
    }
  }
  const failedChecks = failures.length ? `failed_checks as materialized (${failures.join(' union all ')}),` : '';
  return {
    sql: `with ${failedChecks} made as (
        insert into public.statements (source, told, place, change, at, key, before, after, detail, meaning)
        select s.src, $3, '${NAMES.place}', 'made', now(), s.ref, null, $4::jsonb, $5::jsonb, $6
        from unnest($1::text[], $2::text[]) as s(src, ref)
        where exists (select 1 from public.versions where id = $7 and thing = $9)
          ${failures.length ? 'and not exists (select 1 from failed_checks)' : ''}
        on conflict (source, told) do nothing
        returning id),
      mentioned as (
        insert into public.mentions (statement, role, scheme, value)
        select made.id, m.role, m.scheme, m.value from made, jsonb_to_recordset($8::jsonb) as m(role text, scheme text, value text)
        on conflict do nothing returning 1)
      select (select count(*) from made) as made, (select count(*) from mentioned) as mentions
      ${failures.length ? ', (select jsonb_agg(evidence) from failed_checks where check_index = (select min(check_index) from failed_checks)) as failing, (select min(check_index) from failed_checks) as check_index' : ''}`,
    params,
    sqlChecks,
  };
}

async function opBranch(ask: Ask, io: Io): Promise<Answer> {
  const exact = /^1f:[0-9a-f]{64}$/.test(ask.from);
  const from = exact ? ask.from : (await readRefs(io, ask.database, ask.thing, [ask.from])).get(ask.from)?.head;
  const version = from && (await read(io, ask.database, 'select kind from public.versions where id = $1 and thing = $2', [from, ask.thing]))[0];
  if (!version) return { status: 'refused', thing: ask.thing, refused: { why: `${ask.from} names no version of ${ask.thing}.` } };
  const names: string[] = ask.names ?? [];
  const [states, rules] = await Promise.all([
    readRefs(io, ask.database, ask.thing, names),
    readRules(io, ask.database, ask.rules_from),
  ]);
  const taken = names.filter(name => states.get(name)!.sequence > 0);
  if (taken.length > 0) return { status: 'refused', thing: ask.thing, refused: { why: `These refs already exist: ${taken.join(', ')}. Move them instead.` } };
  const guarded = names.map(ref => ({ ref, checks: checksOf(rules.ref(version.kind, ref)) })).filter(({ checks }) => checks.length);
  const content = guarded.length ? (await readVersions(io, ask.database, [from])).get(from)?.content : undefined;
  const guards = guarded.map(({ ref, checks }) => ({
    checks, values: { merged: from, merged_content: JSON.stringify(content), thing: ask.thing, ref, by: ask.by, run: ask.run ?? null },
  }));
  for (const { checks, values } of guards) {
    const refused = await outsideChecks(io, checks, values);
    if (refused) return { status: 'refused', thing: ask.thing, refused };
  }
  const { sqlChecks, ...statement } = branchStatement(ask, names, from, guards);
  const [answer] = await transaction(io, ask.database, [statement]);
  const result = answer.rows[0];
  if (result?.check_index != null) {
    const check = sqlChecks[result.check_index];
    return { status: 'refused', thing: ask.thing, refused: { why: check.why, rule: check.rule, check: check.check, failing: result.failing } };
  }
  const made = Number(result?.made ?? 0);
  return {
    status: made === names.length ? 'done' : 'stale', thing: ask.thing, version: from, refs: names, sequence: 1,
    wrote: { versions: 0, statements: made, rows: 0 },
  };
}

async function opMove(ask: Ask, io: Io): Promise<Answer> {
  if (ask.expected === undefined) throw new Error('move needs expected: the told number of the ref you read.');
  const versions = await readVersions(io, ask.database, [ask.to]);
  const to = versions.get(ask.to);
  if (!to || to.thing !== ask.thing) return { status: 'refused', thing: ask.thing, ref: ask.ref, refused: { why: `${ask.to} is not a version of ${ask.thing} in this database.` } };
  const rules = await readRules(io, ask.database, ask.rules_from);
  return moveRef({ io, database: ask.database, thing: ask.thing, ref: ask.ref, to: to.id, kind: to.kind, content: to.content, versions: [], by: ask.by, run: ask.run ?? null, why: ask.why, expected: ask.expected, rules, lock: ask.$retried === true });
}

async function opHold(ask: Ask, io: Io): Promise<Answer> {
  const state = (await readRefs(io, ask.database, ask.thing, [ask.ref])).get(ask.ref)!;
  if (state.held_now && state.holder !== ask.by) return { status: 'refused', thing: ask.thing, ref: ask.ref, refused: { why: `${ask.ref} is held by ${state.holder} until ${state.holds_until}.` } };
  return tellOnly(io, ask.database, ask.thing, ask.ref, 'held', ask.by, { why: ask.why ?? null }, state, Number(ask.for_seconds ?? NAMES.hold_seconds), ask.expected);
}

async function opRelease(ask: Ask, io: Io): Promise<Answer> {
  const state = (await readRefs(io, ask.database, ask.thing, [ask.ref])).get(ask.ref)!;
  if (!state.held_now) return { status: 'same', thing: ask.thing, ref: ask.ref, sequence: state.sequence };
  if (state.holder !== ask.by) return { status: 'refused', thing: ask.thing, ref: ask.ref, refused: { why: `${ask.ref} is held by ${state.holder}; only the holder releases it.` } };
  return tellOnly(io, ask.database, ask.thing, ask.ref, 'released', ask.by, { why: ask.why ?? null }, state, undefined, ask.expected);
}

/** The merge hooks: bytes from the caller, tools from the caller, and members opened by merging their own versions. */
function hooksFor(io: Io, database: string, rules: Rules, made: Version[], memberConflicts: Conflict[]): Hooks {
  const hooks: Hooks = { readBytes: io.readBytes, keepBytes: io.keepBytes };
  hooks.callTool = async (tool, input) => {
    if (tool !== NAMES.member_way) {
      if (!io.callTool) return { conflict: `No runner of ${tool} was given.` };
      return io.callTool(tool, input);
    }
    const asked = input as Row;
    const sides: { ref: string; value: string }[] = asked.sides.filter((side: Row) => typeof side.value === 'string');
    if (sides.length !== asked.sides.length) return { conflict: 'A side removed this member while another changed it.' };
    const ids = [...(typeof asked.base === 'string' ? [asked.base] : []), ...sides.map(side => side.value)];
    const found = await readVersions(io, database, ids);
    const missing = ids.filter(id => !found.has(id) && !made.some(version => version.id === id));
    if (missing.length > 0) return { conflict: `The member versions ${missing.join(', ')} are not held here; fetch them first.` };
    const contentOf = (id: string) => (found.get(id) ?? made.find(version => version.id === id))!;
    const kinds = new Set(sides.map(side => contentOf(side.value).kind));
    if (kinds.size !== 1) return { conflict: 'The sides hold members of different kinds.' };
    const kind = [...kinds][0];
    const thing = contentOf(sides[0].value).thing;
    const memberRule = rules.merge(kind);
    const done = await mergeContent({
      base: typeof asked.base === 'string' ? contentOf(asked.base).content : undefined,
      sides: sides.map(side => ({ ref: side.ref, value: contentOf(side.value).content })),
      rule: withMembers(memberRule.rule), kind, hooks,
    });
    if (done.conflicts.length > 0) {
      memberConflicts.push(...done.conflicts.map(conflict => ({ ...conflict, path: `${asked.path}>${conflict.path}` })));
      return { conflict: `The member conflicts at ${done.conflicts.map(conflict => conflict.path).join(', ')}.` };
    }
    const parents = sides.map(side => side.value);
    const member: Version = { id: versionId(thing, kind, done.content as Json, parents), thing, kind, content: done.content as Json, parents, note: { rules: { [kind]: memberRule.id } } };
    made.push(member);
    return { value: member.id };
  };
  return hooks;
}

/** A container's members are opened by the member way unless the rule says otherwise. */
function withMembers(rule: Rule): Rule {
  const path = `${NAMES.members_path}.*`;
  return rule.units?.[path] ? rule : { ...rule, units: { ...(rule.units ?? {}), [path]: NAMES.member_way } };
}

async function opMerge(ask: Ask, io: Io): Promise<Answer> {
  const { database, thing, into, by } = ask;
  const froms: string[] = [...new Set<string>(ask.from ?? [])].filter(from => from !== into);
  io.warm?.(database);
  const states = await readRefs(io, database, thing, [into, ...froms]);
  const intoState = states.get(into)!;
  const answer = (more: Partial<Answer>): Answer => ({ status: 'done', thing, ref: into, ...more });
  const missing = (ask.required ?? []).filter((ref: string) => !states.get(ref)?.head);
  if (missing.length > 0) return answer({ status: 'refused', refused: { why: `Required refs did not arrive: ${missing.join(', ')}.` } });
  if (ask.expected !== undefined && ask.expected !== intoState.sequence) {
    return answer({ status: 'stale', stale: { expected: ask.expected, found: intoState.sequence, found_head: intoState.head }, wrote: { versions: 0, statements: 0, rows: 0 } });
  }
  if (intoState.held_now && intoState.holder !== by) return answer({ status: 'refused', refused: { why: `${into} is held by ${intoState.holder} until ${intoState.holds_until}.` } });
  const arrived = froms.filter(from => states.get(from)!.head);
  const heads = [...(intoState.head ? [intoState.head] : []), ...arrived.map(from => states.get(from)!.head!)];
  if (arrived.length === 0) return answer({ status: 'same', version: intoState.head, sequence: intoState.sequence, skipped: froms });
  // The history and the rule rows read nothing of each other, so they are read at the same time.
  const history = graphReader(io, database);
  const [, rules] = await Promise.all([history.reach(heads), readRules(io, database, ask.rules_from)]);
  const { graph, kinds } = history;
  const joined = tips(graph, heads);
  const kind = kinds.get(joined[0])!;
  const common = { io, database, thing, ref: into, kind, by, run: ask.run ?? null, why: ask.why, rules, froms: arrived, state: intoState, lock: ask.$retried === true };
  if (intoState.head && joined.length === 1 && joined[0] === intoState.head) return answer({ status: 'same', version: intoState.head, sequence: intoState.sequence });
  if (joined.length === 1) {
    const target = (await readVersions(io, database, joined))!.get(joined[0])!;
    if (ask.dry_run) return answer({ version: target.id, fast_forward: true, dry_run: true });
    return { ...(await moveRef({ ...common, to: target.id, content: target.content, versions: [] })), fast_forward: true };
  }
  // The heads a merge joins, named by the first ref (into first, then the froms in byte order) that points at each.
  const ordered = [...(intoState.head && joined.includes(intoState.head) ? [intoState.head] : []),
    ...[...arrived].sort().map(from => states.get(from)!.head!).filter(head => joined.includes(head))];
  const parents = [...new Set(ordered)];
  const refOf = (head: string) => (head === intoState.head ? into : [...arrived].sort().find(from => states.get(from)!.head === head)!);
  // The heads' own rows (the biggest read of a merge) and the rows of their best common ancestors are read while the question
  // whether these heads were merged and resolved before is asked: none of the three waits for another.
  const bases = history.basesOf(parents);
  const [resolvedRows, headVersions, baseVersions] = await Promise.all([
    read(io, database, `select id from public.versions where thing = $1 and parents @> $2::text[] and parents <@ $2::text[]
      and open_conflicts = 0 and coalesce((note ->> 'virtual')::boolean, false) = false order by id limit 1`, [thing, parents]),
    readVersions(io, database, parents),
    bases.then(found => readVersions(io, database, found.bases)),
  ]);
  const resolved = resolvedRows[0];
  if (resolved) {
    const found = (await readVersions(io, database, [resolved.id])).get(resolved.id)!;
    if (ask.dry_run) return answer({ version: found.id, parents, dry_run: true, resolved: true });
    return { ...(await moveRef({ ...common, to: found.id, content: found.content, versions: [], note: { resolved: true } })), parents };
  }
  const made: Version[] = [];
  const memberConflicts: Conflict[] = [];
  const mergeRule = rules.merge(kind);
  const hooks = hooksFor(io, database, rules, made, memberConflicts);
  const first = await bases;
  const contents = new Map([...headVersions, ...baseVersions]);
  const virtualConflicts: Conflict[] = [];
  const baseOf = async (heads: string[], depth = 0): Promise<Json | undefined> => {
    const best = depth === 0 ? first.bases : (await history.basesOf(heads)).bases;
    if (best.length === 0) return undefined;
    if (best.length === 1) return (contents.get(best[0]) ?? (await readVersions(io, database, best)).get(best[0]))!.content;
    if (depth > 32) throw new Error('The history crosses itself more than 32 levels deep; merge the common ancestors first.');
    const more = await readVersions(io, database, best);
    const done = await mergeContent({
      base: await baseOf(best, depth + 1), sides: best.map(id => ({ ref: id, value: more.get(id)!.content })), rule: withMembers(mergeRule.rule), kind, hooks,
    });
    virtualConflicts.push(...done.conflicts.map(conflict => ({ ...conflict, path: `${conflict.path}` })));
    made.push({ id: versionId(thing, kind, done.content as Json, best), thing, kind, content: done.content as Json, parents: best, note: { virtual: true, conflicts: done.conflicts.map(conflict => conflict.path) } });
    return done.content;
  };
  const base = await baseOf(parents);
  const done = await mergeContent({ base, sides: parents.map(head => ({ ref: refOf(head), value: contents.get(head)!.content })), rule: withMembers(mergeRule.rule), kind, hooks });
  const content = done.content as Json;
  const version: Version = {
    id: versionId(thing, kind, content, parents), thing, kind, content, parents,
    note: { message: ask.message ?? `merge ${arrived.join(', ')} into ${into}`, rules: { [kind]: mergeRule.id }, from: [...arrived].sort(), into, into_head: intoState.head },
  };
  const conflicts = [...done.conflicts, ...memberConflicts];
  const resolver = (mergeRule.rule as Row).resolver ?? rules.merge('*').rule.resolver;
  const open = countConflicts(content);
  if (ask.dry_run) return answer({ status: open > 0 ? 'conflicted' : 'done', version: version.id, parents, conflicts, resolver, dry_run: true, notes: done.notes });
  if (open === 0) {
    const moved = await moveRef({ ...common, to: version.id, content, versions: [...made, version] });
    return { ...moved, parents, conflicts, notes: done.notes, base: { bases: first.bases, visited: first.visited, read: graph.size, floor: history.floor, virtual_conflicts: virtualConflicts } };
  }
  const conflictRef = conflictRefOf(NAMES.conflict_prefix, into, version.id);
  const parked = await moveRef({ ...common, ref: conflictRef, to: version.id, content, versions: [...made, version], froms: undefined, state: undefined, why: `conflicts merging ${arrived.join(', ')} into ${into}` });
  if (parked.status !== 'done' && parked.status !== 'same') return parked;
  return answer({ status: 'conflicted', version: version.id, parents, conflicts, conflict_ref: conflictRef, resolver, wrote: parked.wrote, read_back: await readBack(io, database, thing, into, intoState.head),
    base: { bases: first.bases, visited: first.visited, read: graph.size, floor: history.floor, virtual_conflicts: virtualConflicts } });
}

async function opResolve(ask: Ask, io: Io): Promise<Answer> {
  const { database, thing, ref, by } = ask;
  if (!String(ref).startsWith(NAMES.conflict_prefix)) return { status: 'refused', thing, ref, refused: { why: `${ref} is not a conflict ref (${NAMES.conflict_prefix}...).` } };
  const into = String(ref).slice(NAMES.conflict_prefix.length).replace(/\/[0-9a-f]{8}$/, '');
  const states = await readRefs(io, database, thing, [ref, into]);
  const parked = states.get(ref)!;
  if (!parked.head || parked.change === 'closed') return { status: 'refused', thing, ref, refused: { why: `${ref} holds no open conflict.` } };
  const held = (await readVersions(io, database, [parked.head])).get(parked.head)!;
  const rules = await readRules(io, database, ask.rules_from);
  const rule = new CompiledRule(withMembers(rules.merge(held.kind).rule));
  let content: Json;
  try {
    content = applyResolutions(held.content, ask.resolutions as Resolution[], rule);
  } catch (error) {
    return { status: 'refused', thing, ref, refused: { why: (error as Error).message } };
  }
  const note = { resolves: held.id, resolutions: (ask.resolutions as Resolution[]).map(resolution => ({ path: resolution.path, verb: resolution.verb, side: resolution.side ?? null, by })), rules: held.note?.rules ?? {} };
  const version: Version = { id: versionId(thing, held.kind, content, held.parents), thing, kind: held.kind, content, parents: held.parents, note };
  if (countConflicts(content) > 0) {
    const moved = await moveRef({ io, database, thing, ref, to: version.id, kind: held.kind, content, versions: [version], by, run: ask.run ?? null, why: 'partly resolved', rules, state: parked });
    return { ...moved, status: moved.status === 'done' ? 'conflicted' : moved.status, conflict_ref: ref, conflicts: [] };
  }
  const intoState = states.get(into)!;
  const intoHead = intoState.head;
  const { graph } = await readGraph(io, database, held.parents);
  if (intoHead && !held.parents.some(parent => ancestorsOf(graph, parent).has(intoHead))) {
    // into moved since the merge: keep the resolution on the conflict ref, where the next merge of the same heads lands it.
    const moved = await moveRef({ io, database, thing, ref, to: version.id, kind: held.kind, content, versions: [version], by, run: ask.run ?? null, why: 'resolved; into moved meanwhile', rules, state: parked });
    return { ...moved, status: 'stale', stale: { expected: intoState.sequence, found: intoState.sequence, found_head: intoHead }, conflict_ref: ref };
  }
  const landed = await moveRef({ io, database, thing, ref: into, to: version.id, kind: held.kind, content, versions: [version], by, run: ask.run ?? null, why: `resolved ${ref}`, rules, state: intoState, froms: [ref], expected: ask.expected });
  if (landed.status !== 'done') return landed;
  const closed = await tellOnly(io, database, thing, ref, 'closed', by, { resolved_into: into, version: version.id }, (await readRefs(io, database, thing, [ref])).get(ref)!);
  return { ...landed, closed: closed.status === 'done' ? ref : null };
}

/**
 * Undo reverts the ref's last move with a new version: the content before that move, made from the head (invariant 7), so the
 * undone version stays in the history and the head still only moves forward. A ref that was only made has nothing to revert to.
 */
async function opUndo(ask: Ask, io: Io): Promise<Answer> {
  const { database, thing, ref, by } = ask;
  const source = sourceOf(thing, ref);
  const last = (await read(io, database, `select s.id, s.after #>> '{}' as head, s.before #>> '{}' as before from public.statements s
      where s.source = $1 and s.place = $2 and s.change in ('made', 'moved') and s.erased_at is null
        and not exists (select 1 from public.statements r where r.retracts = s.id)
      order by s.told desc limit 1`, [source, NAMES.place]))[0];
  if (!last) return { status: 'refused', thing, ref, refused: { why: `${ref} has no move to undo.` } };
  if (!last.before) return { status: 'refused', thing, ref, refused: { why: `${ref} was made, not moved, so there is nothing to revert to.` } };
  const [state, rules, versions] = await Promise.all([
    readRefs(io, database, thing, [ref]).then(states => states.get(ref)!),
    readRules(io, database, ask.rules_from),
    readVersions(io, database, [last.head, last.before]),
  ]);
  const current = versions.get(last.head)!;
  const earlier = versions.get(last.before)!;
  const version: Version = { id: versionId(thing, current.kind, earlier.content, [current.id]), thing, kind: current.kind, content: earlier.content, parents: [current.id], note: { reverts: current.id } };
  return moveRef({ io, database, thing, ref, to: version.id, kind: current.kind, content: earlier.content, versions: [version], by, run: ask.run ?? null, why: ask.why, rules, state, expected: ask.expected });
}

async function opDiff(ask: Ask, io: Io): Promise<Answer> {
  const [a, b] = [await headOf(io, ask.database, ask.thing, ask.a), await headOf(io, ask.database, ask.thing, ask.b)];
  if (!a || !b) return { status: 'refused', thing: ask.thing, refused: { why: `${!a ? ask.a : ask.b} names no version of ${ask.thing}.` } };
  const versions = await readVersions(io, ask.database, [a, b]);
  const rules = await readRules(io, ask.database, ask.rules_from);
  const rule = new CompiledRule(rules.merge(versions.get(a)!.kind).rule);
  return { status: 'done', thing: ask.thing, a, b, diff: unitDiff(units(versions.get(a)!.content, rule), units(versions.get(b)!.content, rule)) };
}

async function opHistory(ask: Ask, io: Io): Promise<Answer> {
  const prefix = sourceOf(ask.thing, '');
  const rows = await read(io, ask.database, `select key as ref, told::numeric as sequence, change, after #>> '{}' as head, before #>> '{}' as before,
      detail, retracts, holds_until, recorded_at
    from public.statements
    where place = $1 and (case when $2::text is null then left(source, length($3)) = $3 else source = $4 end)
      and ($5::timestamptz is null or recorded_at <= $5::timestamptz)
    order by source, told`, [NAMES.place, ask.ref ?? null, prefix, ask.ref ? sourceOf(ask.thing, ask.ref) : null, ask.as_known_at ?? null]);
  return { status: 'done', thing: ask.thing, ref: ask.ref, history: rows as Json[] };
}

/** Every version a head needs where it is copied: its ancestors and, through containers, its members' versions. */
async function closureOf(io: Io, database: string, head: string): Promise<(Version & Row)[]> {
  const found = new Map<string, Version & Row>();
  let wanted = [head];
  while (wanted.length > 0) {
    const got = await readVersions(io, database, wanted);
    const missing = wanted.filter(id => !got.has(id));
    if (missing.length > 0) throw new Error(`${database} does not hold ${missing.join(', ')}.`);
    for (const [id, version] of got) found.set(id, version);
    const next = new Set<string>();
    for (const version of got.values()) {
      for (const parent of version.parents) if (!found.has(parent)) next.add(parent);
      const members = (version.content as Row)?.[NAMES.members_path];
      if (members && typeof members === 'object') for (const id of Object.values(members)) if (typeof id === 'string' && /^1f:[0-9a-f]{64}$/.test(id) && !found.has(id)) next.add(id);
    }
    wanted = [...next];
  }
  return [...found.values()].sort((x, y) => Number(x.generation) - Number(y.generation) || (x.id < y.id ? -1 : 1));
}

async function copyAcross(ask: Ask, io: Io, asRef: string, why: string | null): Promise<Answer> {
  const { from_database: fromDb, thing, ref, by } = ask;
  const intoDb = ask.into_database ?? ask.to_database;
  const head = (await readRefs(io, fromDb, thing, [ref])).get(ref)?.head;
  if (!head) return { status: 'refused', thing, ref, refused: { why: `${ref} of ${thing} has no head in ${fromDb}.` } };
  const closure = await closureOf(io, fromDb, head);
  const held = new Set((await read(io, intoDb, 'select id from public.versions where id = any($1::text[])', [closure.map(version => version.id)])).map(row => row.id));
  const copies = closure.filter(version => !held.has(version.id)).map(version => ({ ...version, note: { ...(version.note ?? {}), fetched_from: ownerOf(fromDb) } }));
  const state = (await readRefs(io, intoDb, thing, [asRef])).get(asRef)!;
  const stale = staleRead(ask.expected, state);
  if (stale) return { ...stale, thing, ref: asRef };
  if (state.head === head) return { status: 'same', thing, ref: asRef, version: head, sequence: state.sequence };
  const wrote = await writeTell(io, {
    database: intoDb, thing, ref: asRef, change: state.head ? 'moved' : 'made', read: state.sequence, before: state.head, after: head, by, version: head,
    detail: { by, run: ask.run ?? null, expected: state.sequence, from: `${ownerOf(fromDb)}:${ref}`, why },
  }, copies, ask.run ?? null);
  if (wrote.statement === null) {
    const refused = refusedByCheck(wrote);
    if (refused) return { status: 'refused', thing, ref: asRef, refused, wrote: { versions: wrote.versions, statements: 0, rows: 0 } };
    const now = (await readRefs(io, intoDb, thing, [asRef])).get(asRef)!;
    return { status: 'stale', thing, ref: asRef, stale: { expected: state.sequence, found: now.sequence, found_head: now.head } };
  }
  return { status: 'done', thing, ref: asRef, version: head, sequence: state.sequence + 1, wrote: { versions: wrote.versions, statements: 1, rows: 0 } };
}

async function opFetch(ask: Ask, io: Io): Promise<Answer> {
  return copyAcross(ask, io, ask.as_ref ?? `${NAMES.upstream_prefix}${ownerOf(ask.from_database)}/${ask.ref}`, null);
}

async function opOffer(ask: Ask, io: Io): Promise<Answer> {
  const prefix = `${NAMES.proposal_prefix}${ownerOf(ask.from_database)}/`;
  const count = (await read(io, ask.to_database, `select count(distinct key) as n from public.statements where place = $1 and left(source, length($2)) = $2`,
    [NAMES.place, sourceOf(ask.thing, prefix)]))[0]?.n ?? 0;
  return copyAcross({ ...ask, into_database: ask.to_database }, io, `${prefix}${Number(count) + 1}`, ask.why ?? null);
}

const OPS: Record<string, (ask: Ask, io: Io) => Promise<Answer>> = {
  record: opRecord, branch: opBranch, move: opMove, hold: opHold, release: opRelease, merge: opMerge, resolve: opResolve,
  undo: opUndo, diff: opDiff, history: opHistory, fetch: opFetch, offer: opOffer,
};

/** Runs one operation. */
export async function runOp(given: Ask, io: Io): Promise<Answer> {
  // An optional input that arrives as null is not given (Dec 10 2026: workflow:keep-a-thing's record step binds set, ref, run,
  // expected and note with omit_if_missing and the tool received null; Object.entries(null) refused every keep with "Cannot
  // convert undefined or null to object"). `parent` is not in this list: a null parent says the version has none.
  const ask = Object.fromEntries(Object.entries(given).filter(([key, value]) => value !== null || !NAMES.optional_inputs.includes(key))) as Ask;
  const op = OPS[ask.op];
  if (!op) throw new Error(`op must be one of ${Object.keys(OPS).join(', ')}.`);
  if (typeof ask.by !== 'string' || ask.by === '') throw new Error('by (who acts) is needed.');
  if (typeof ask.thing !== 'string' || ask.thing === '' || ask.thing.includes('#')) throw new Error('thing must be a thing id without #.');
  // A move lost to someone else between this op's read and its write (no expected given): the op reads afresh and tries
  // again, its writes under pg_advisory_xact_lock of the ref's source, after a short random wait that grows with each loss,
  // up to names.json lost_race_attempts (invariant 2). Every try is a whole op, so nothing another actor moved is lost.
  let answer = await op(ask, io);
  for (let attempt = 1; answer.status === 'stale' && (answer.stale as Record<string, unknown> | undefined)?.retry && attempt < NAMES.lost_race_attempts; attempt += 1) {
    await new Promise(done => setTimeout(done, Math.random() * Math.min(200, 5 * attempt)));
    answer = await op({ ...ask, $retried: true }, io);
  }
  if (answer.stale) delete (answer.stale as Record<string, unknown>).retry;
  return answer;
}

// ---------------------------------------------------------------- run directly

/**
 * The SQL road and tools through the engine, for a run where the code is. The command that runs one tool is the caller's
 * own: TOOL_CALL_COMMAND holds it as a JSON list (the program and its first words, before the tool id), the tool's input
 * goes on stdin, and its answer is printed as JSON holding `result`. No command is guessed. When this computer's run-sql settings
 * name a local SQL reader (`localReader`), the SQL runs on this computer through it and no engine is asked (code on this computer
 * runs directly, Dec 3 2026); other tools still go through TOOL_CALL_COMMAND. Kept bytes are read and kept through the person's
 * own Files on this computer (live-namespace's kept-bytes-on-this-computer.mjs), so a `lines` unit over `1f:` identities merges
 * instead of conflicting for want of a reader. A tool the engine answers is run on the caller's own computer (`how`, an
 * on-your-computer tool such as a `derive` unit's) is run here, from this Workshop tree, with its input on stdin
 * (`runHere`).
 *
 * Reads cross the network once (Dec 9 2026: a merge of the Ethos forehand short spent 101 to 113 s of 156 to 230 s reading). The
 * SQL readers are kept for the run, one connection each, up to names.json reader_pool answering at once; the merge asks the
 * reads that do not depend on each other together. A version's row and the bytes of a `1f:` file are kept by their identity in
 * this computer's identity cache (live-namespace local-identity-cache.mjs identityCacheHere: the folder and byte budget of the
 * run-sql settings' identity_cache, rendered from the scratch-roots caches row, so no caller passes or forgets them) and read
 * from it next time; the derive tool reads the same setting.
 */
export function engineIo(
  home: string = userInfo().homedir,
  cache: CacheOptions | null = identityCacheHere(home),
  keptBytes?: Pick<Io, 'readBytes' | 'keepBytes'>,
): Io {
  const given = process.env.TOOL_CALL_COMMAND;
  const command: unknown = given ? JSON.parse(given) : null;
  if (!Array.isArray(command) || command.length === 0 || !command.every(word => typeof word === 'string' && word !== '')) {
    throw new Error('Give TOOL_CALL_COMMAND: the command that runs one tool on this computer, as a JSON list of words before the tool id (the input goes on stdin).');
  }
  const [program, ...first] = command as string[];
  const call = (tool: string, input: Json) => {
    const done = spawnSync(program, [...first, tool, '-'], { input: JSON.stringify(input), maxBuffer: 1 << 28 });
    const text = done.stdout.toString('utf8');
    const start = text.indexOf('{');
    if (done.status !== 0 || start < 0) throw new Error(`${tool} failed: ${done.stderr.toString('utf8').trim() || text.trim()}`);
    const answer = JSON.parse(text.slice(start));
    return answer.result === undefined && answer.how !== undefined ? runHere(tool, answer.how, input) : answer.result;
  };
  // The readers answer one request per line (sql_here.py --lines) and keep their connection, so a merge opens each once and not
  // once per read; up to names.json reader_pool of them answer the reads a merge asks together (readers are started when asked).
  const reader = localReader(home);
  const ask = reader ? pooledReaders(reader, NAMES.reader_pool) : null;
  const identities = openIdentityCache(cache);
  const bytes = keptBytes ?? keptBytesHere(null, undefined, identities);
  return {
    sql: async request => {
      if (!ask) return call('tool:run-sql-in-my-database', request as Json);
      const answer = await ask(request as Json);
      if (answer.exit_code !== 0) throw new Error(`tool:run-sql-in-my-database failed: ${answer.error}`);
      return answer.result as SqlAnswer;
    },
    callTool: async (tool, input) => call(tool, input) as ToolAnswer,
    warm: ask ? database => ask.warm({ database, sql: 'select 1 as warm' }) : undefined,
    cache: identities,
    ...bytes,
  };
}

/** This Workshop tree: tools/<tool>/do-work/ is two folders below it. */
export const WORKSHOP_TREE = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Run here a tool the engine answered with `how` (an on-your-computer tool: the engine holds no code to run it, the caller
 * does). Its `run` must be `node <a file in this Workshop tree>` with no placeholder: the input goes on stdin, the answer is
 * the last JSON line on stdout (its `result`, when it has one). Anything else is refused by name, never guessed.
 */
export function runHere(tool: string, how: Json, input: Json, tree: string = WORKSHOP_TREE): Json {
  const run = (how as Row)?.run;
  const words = typeof run === 'string' ? run.trim().split(/\s+/) : [];
  const file = words.length === 2 && words[0] === 'node' && !/[{}]/.test(words[1]) && !isAbsolute(words[1]) ? normalize(join(tree, words[1])) : null;
  if (!file || !file.startsWith(normalize(tree))) {
    throw new Error(`${tool} runs on the caller's computer, but its run (${JSON.stringify(run)}) is not \`node <a file in this Workshop>\` taking its input on stdin.`);
  }
  const done = spawnSync(process.execPath, ['--no-warnings', file], { input: JSON.stringify(input), maxBuffer: 1 << 28, encoding: 'utf8' });
  const line = (done.stdout || '').trim().split('\n').reverse().find(text => text.trim().startsWith('{'));
  if (done.status !== 0 || line === undefined) throw new Error(`${tool} failed here: ${(done.stderr || done.stdout || '').trim().slice(-400) || `exit ${done.status}`}`);
  const answer = JSON.parse(line) as Row;
  return (answer.result ?? answer) as Json;
}

/** The run-sql tool's computer settings file, in the OS account's own home (its passwd entry), never $HOME: a run the engine
 *  wakes sets HOME to its own run folder. */
const RUN_SQL_SETTINGS = '.config/run-sql-in-my-database/settings.json';

/**
 * This computer's local SQL reader: `local_reader` in the run-sql tool's computer settings file, the one place a computer names
 * it (Workshop tools/run-sql-in-my-database read-data/sql-here.json `settings_file`), a JSON list of the program and its leading
 * words. Null when the computer keeps no settings file (the SQL goes through the engine); a file that names no local_reader is
 * refused by name. Never an environment variable (Dec 4 2026: SQL_READER_COMMAND is gone, so no step has to carry it).
 */
export function localReader(home: string = userInfo().homedir): string[] | null {
  const file = join(home, RUN_SQL_SETTINGS);
  let kept: unknown;
  try {
    kept = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null;
    throw new Error(`this computer's run-sql settings ${file} could not be read as JSON`);
  }
  const words = kept && typeof kept === 'object' ? (kept as Row).local_reader : undefined;
  if (!Array.isArray(words) || words.length === 0 || !words.every(word => typeof word === 'string' && word !== '')) {
    throw new Error(`this computer's run-sql settings (${file}) name no local_reader: a JSON list, the program and its leading words`);
  }
  return words as string[];
}

/**
 * The run's own SQL/tool door. The existing records-door client reads fd 3, preserves the run's capability and unwraps
 * a completed tool answer; it refuses a failed nested run. The direct import is the real package dependency, so an
 * ordinary tool copy carries it without a workflow engine. --door is explicit: a missing or malformed descriptor is
 * a refusal, never a switch to a broader local command. A direct CLI invocation without --door keeps engineIo below.
 */
export function doorIo(): Io {
  const door = openRecordsDoor();
  const call = (tool: string, input: Json) => door.run(tool, input, { key: `merge:${randomUUID()}` });
  return { sql: async request => call('tool:run-sql-in-my-database', request as Json),
    callTool: async (tool, input) => call(tool, input) as Promise<ToolAnswer> };
}

// ---------------------------------------------------------------- the no-side-effect run of a whole scenario

type Statement = Record<string, Json>;
type RehearsalScope = { let: Record<string, Json>; answers: Record<string, Json>; copy: number };

/** A rehearsal's statement lists joined in the numeric order of their keys (a drawn gauntlet case arrives merged by key). */
export function statementsOf(given: Record<string, Json>): Statement[] {
  return Object.keys(given).filter(key => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b))
    .flatMap(key => (Array.isArray(given[key]) ? given[key] : [given[key]]) as Statement[]);
}

/**
 * Runs a whole scenario through runOp on a throwaway PostgreSQL holding the owner tables (test/database.ts, the fixture the
 * operation tests use, every request through the real tool:run-sql-in-my-database), on a port the system hands out free;
 * no owner database is reached and the server and its folder are gone before the answer returns. Each statement is
 * {databases: [names]} (the databases the server holds), {let: {name: value}} (names read in key order), {as, op, ...}
 * (one ask, its answer kept under answers[as]) or {as, times: n, op, ...} (n copies at once, a race; answers[as] is the
 * list). Any value may be formula text {$formula: text}, evaluated by the formula engine over {let, answers, copy}. An ask that throws answers
 * {status: 'threw', threw}; the next statements still run. Answers {answers, refs}: refs is ref_heads of every database.
 * The answers are runOp's own; what a case must answer is its gauntlet's expect formula, kept beside the case.
 */
export async function rehearse(statements: Statement[]): Promise<{ answers: Record<string, Json>; refs: Json[] }> {
  const databases = [...new Set(statements.flatMap(statement => (statement.databases ?? []) as string[]))];
  if (databases.length === 0) throw new Error('A rehearsal names its databases first: {"databases": [...]}.');
  const [{ startThrowaway }, engine, { createServer }] = await Promise.all([
    import('../test/database.ts'), import('../../formula-engine/built-stored-bytes/formula-engine/formula_engine.js'), import('node:net')]);
  engine.initSync({ module: readFileSync(new URL('../../formula-engine/built-stored-bytes/formula-engine/formula_engine_bg.wasm', import.meta.url)) });
  // A reference is formula text ({$formula: "IF(let.stale, answers.base.version, answers.moved.version)"}), compiled and
  // evaluated by the formula engine. Never a binding object: the workflow engine takes a {$kind: binding} it finds inside a
  // value it compares as its own template (Dec 16 2026: run-one-drawn-gauntlet-case's match-case-call edge evaluated a case's
  // IF and failed "op:core.eq failed: operator failed: op:core.if"), so a case could not carry one as data.
  const resolve = (value: Json, scope: RehearsalScope): Json => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.$formula === 'string' && Object.keys(value).length === 1) {
      return (engine.evaluate({ text: value.$formula, input: scope }) as { value: Json }).value ?? null;
    }
    if (Array.isArray(value)) return value.map(item => resolve(item, scope));
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, scope)]));
    return value;
  };
  const port = await new Promise<number>((done, failed) => {
    const server = createServer();
    server.once('error', failed);
    server.listen(0, '127.0.0.1', () => { const { port: free } = server.address() as { port: number }; server.close(() => done(free)); });
  });
  const db = await startThrowaway(databases, { port });
  const scope: RehearsalScope = { let: {}, answers: {}, copy: 0 };
  try {
    for (const statement of statements) {
      if (statement.databases) continue;
      if (statement.let) {
        for (const [name, value] of Object.entries(statement.let as Record<string, Json>)) scope.let[name] = resolve(value, scope);
        continue;
      }
      const { as, times, ...ask } = statement;
      if (typeof as !== 'string' || typeof ask.op !== 'string') throw new Error(`A statement is databases, let, or an ask with as and op: ${JSON.stringify(statement)}`);
      const copies = times === undefined ? 1 : Number(resolve(times, scope));
      const one = (copy: number): Promise<Answer> =>
        runOp(resolve(ask, { ...scope, copy }) as Ask, db.io).catch((error: Error) => ({ status: 'threw', threw: error.message }) as unknown as Answer);
      const answers = await Promise.all(Array.from({ length: copies }, (_, copy) => one(copy)));
      scope.answers[as] = (times === undefined ? answers[0] : answers) as unknown as Json;
    }
    const refs = (await Promise.all(databases.map(database => db.plain(database,
      'select $1::text as database, thing, ref, head, sequence::bigint as sequence from public.ref_heads order by thing, ref', [database]))))
      .flat() as Json[];
    return { answers: scope.answers, refs };
  } finally {
    await db.stop();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const ask = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  try {
    const argumentsGiven = process.argv.slice(2);
    if (argumentsGiven.length > 1 || (argumentsGiven.length === 1 && !['--door', '--rehearse'].includes(argumentsGiven[0]))) {
      throw new Error('Run with --door for the handed descriptor, --rehearse for a whole scenario on a throwaway database, or no arguments for the configured local command.');
    }
    const answer = argumentsGiven[0] === '--rehearse' ? await rehearse(statementsOf(ask))
      : await runOp(ask, argumentsGiven[0] === '--door' ? doorIo() : engineIo());
    process.stdout.write(`${JSON.stringify(answer)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ status: 'refused', refused: { why: (error as Error).message } })}\n`);
    process.exitCode = 1;
  }
}

export { ancestorsOf, isAncestor };

