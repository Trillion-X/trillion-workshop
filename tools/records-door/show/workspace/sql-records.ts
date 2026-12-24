// show/workspace/sql-records.ts
//
// PURPOSE
//   The workspace's saved records as rows of one table in the person's own database, read and written in SQL. It is a
//   transport for remoteRecordsSource (records-source.ts): `read` answers the values held under labels, `write` confirms
//   one batch with each write's expectation checked by the database itself. The statement runner is given: the page's
//   runs one statement through the SQL tool with the person's own rights (account-workspace.ts), a test runs it on a real
//   server. The table is the workspace's own: made on its first write, never assumed by a read.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A value is kept as the JSON text it was written as, with the identity of that value (records-source.ts identityOf, the one records.ts identityOfValue gives), so a read
//      answers the same bytes and the same identity a write expected; the database reorders nothing.
//   2. A write's expectation is checked in the same statement that changes the row: an expected identity that no longer
//      holds changes nothing and is answered as a conflict with the value now held.
//   3. After a failed write the next one waits (retry.first_ms, doubled per failure up to retry.most_ms) before its first
//      statement, and a written batch ends the wait: a refusal puts the old value back and a screen writes again, so an
//      unreachable database is asked at a measured pace, never in a loop.
//   4. No table is a refusal for a read: nothing has been saved yet, so nothing is held. Once a read has found no table,
//      later reads answer nothing held without asking until this page makes the table or asks fresh (each statement is
//      a tool run, and a first open reads many labels).

import kept from './account-records.json' with { type: 'json' };
import { remoteRecordsSource, identityOf, type RecordsConflict, type RecordsRead, type RecordsWriteBody, type RecordsWriteReply } from '../records-source.ts';

export type RunStatement = (sql: string, params: unknown[]) => Promise<Array<Record<string, unknown>>>;

type AccountRun = (tool: string, input: Record<string, unknown>) => Promise<{ result?: unknown }>;

/** Use the caller's account door. A missing or malformed reply must never look like an empty account. `credential_name` is
 *  the connection to the person's rows, by the name their vault holds it under. */
export function accountRecords(run: AccountRun, credential_name = kept.credential_name) {
  const statement: RunStatement = async (sql, params) => {
    const { result } = await run(kept.tool, { credential_name, sql, params });
    if (!result || typeof result !== 'object' || !('rows' in result) || !Array.isArray(result.rows)) {
      throw new Error('The account did not return its saved records.');
    }
    return result.rows;
  };
  return { statement, source: remoteRecordsSource(sqlRecordsTransport(statement, kept.table, kept.retry)) };
}

const NO_TABLE = /relation .* does not exist|42P01/;

export type Retry = { first_ms: number; most_ms: number };

export function sqlRecordsTransport(run: RunStatement, table: string, retry: Retry) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table)) throw new Error(`"${table}" is not a plain table name.`);
  let made: Promise<unknown> | null = null, noTable = false, failures = 0;
  const pace = () => failures ? new Promise(done => setTimeout(done, Math.min(retry.most_ms, retry.first_ms * 2 ** (failures - 1)))) : null;
  const make = () => made ??= run(`create table if not exists ${table} (label text primary key, value text not null, identity text not null, changed_at timestamptz not null default now())`, [])
    .then(done => { noTable = false; return done; }, error => { made = null; throw error; });
  const held = async (labels: readonly string[], fresh = false) => {
    if (!labels.length || (noTable && !fresh)) return new Map<string, unknown>();
    const rows = await run(`select label, value from ${table} where label = any($1::text[])`, [labels]).catch(error => {
      if (NO_TABLE.test(String(error?.message ?? error))) return (noTable = true, []);
      throw error;
    });
    return new Map(rows.map(row => [String(row.label), JSON.parse(String(row.value))]));
  };
  return {
    async read(labels: readonly string[], options?: { fresh?: boolean }): Promise<RecordsRead> {
      return { records: Object.fromEntries(await held(labels, options?.fresh)) };
    },
    async write(body: RecordsWriteBody): Promise<RecordsWriteReply> {
      await pace();
      try {
        const reply = await writeBatch(body);
        failures = 0;
        return reply;
      } catch (error) {
        failures += 1;
        throw error;
      }
    },
  };
  async function writeBatch(body: RecordsWriteBody): Promise<RecordsWriteReply> {
    const pending = new Map<string, boolean>();
    const batch = body.writes.map(({ address_label: label, payload, expected_identity: expected }) => {
      if (typeof label !== 'string' || pending.has(label)) throw new Error('Each change needs a distinct record label.');
      if (expected != null && typeof expected !== 'string') throw new Error('Invalid expected identity.');
      pending.set(label, expected === undefined);
      return { label, value: JSON.stringify(payload), identity: identityOf(payload), expected, replace: expected === undefined };
    });
    if (!batch.length) return { written: 0 };
    await make();
    // Each label enters exactly one branch. SQL errors roll back the whole statement.
    // A stale expectation is a normal result, distinct from a missing acknowledgement.
    const rows = await run(`with edits as (
      select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[])
        as e(label, value, identity, expected, replace)
    ), replaced as (
      insert into ${table} (label, value, identity)
      select label, value, identity from edits where replace order by label
      on conflict (label) do update set value = excluded.value, identity = excluded.identity, changed_at = now()
      returning label
    ), added as (
      insert into ${table} (label, value, identity)
      select label, value, identity from edits where not replace and expected is null order by label
      on conflict (label) do nothing returning label
    ), changed as (
      update ${table} as r set value = e.value, identity = e.identity, changed_at = now()
      from edits e where r.label = e.label and r.identity = e.expected returning r.label
    ), saved as (
      select label from replaced union all select label from added union all select label from changed
    ) select e.label, s.label is not null as applied from edits e left join saved s using (label)`,
    [batch.map(e => e.label), batch.map(e => e.value), batch.map(e => e.identity),
      batch.map(e => e.expected ?? null), batch.map(e => e.replace)]);
    const stale = new Set<string>();
    for (const row of rows) {
      if (typeof row?.label !== 'string' || !pending.has(row.label) || typeof row.applied !== 'boolean'
          || (!row.applied && pending.get(row.label))) {
        throw new Error('The saved change could not be verified.');
      }
      pending.delete(row.label);
      if (!row.applied) stale.add(row.label);
    }
    if (pending.size) throw new Error('The saved change could not be verified.');
    if (!stale.size) return { written: batch.length };
    const now = await held([...stale], true);
    const conflicts: RecordsConflict[] = batch.filter(e => stale.has(e.label)).map(({ label }) => ({
      address: label, current: now.has(label) ? { found: true, value: now.get(label) } : { found: false },
    }));
    return { written: batch.length - conflicts.length, conflicts };
  }
}
