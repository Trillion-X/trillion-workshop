// A throwaway PostgreSQL for the operation tests: embedded-postgres started in this run's temp folder, one database per name
// given, each holding the owner tables of owner-database.sql, every request sent through the real tool:run-sql-in-my-database
// (runSql) as the engine would send it. `limit` bounds the connections open at once (each request opens one).
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { runSql } from '../../run-sql-in-my-database/do-work/run-sql.mjs';
import type { Io, SqlRequest } from '../do-work/merge.ts';

// The PostgreSQL test packages are tool:run-sql-in-my-database's, installed once from its lockfile (as tools/calendar reads them).
const fromTheSqlTool = createRequire(new URL('../../run-sql-in-my-database/package.json', import.meta.url));
const EmbeddedPostgres = fromTheSqlTool('embedded-postgres').default ?? fromTheSqlTool('embedded-postgres');
const pg = fromTheSqlTool('pg');

export type Throwaway = { io: Io; asked: string[]; plain: (database: string, sql: string, params?: unknown[]) => Promise<Record<string, any>[]>; stop: () => Promise<void> };

export async function startThrowaway(databases: string[], { port = 55000 + (process.pid % 900), limit = 40 } = {}): Promise<Throwaway> {
  const admin = { user: 'postgres', password: 'made-up-admin-pw' };
  const connectionOf = (database: string) => `postgres://${admin.user}:${admin.password}@127.0.0.1:${port}/${database}`;
  const server = new EmbeddedPostgres({ databaseDir: join(mkdtempSync(join(tmpdir(), 'merge-ops-')), 'data'), ...admin, port, persistent: false,
    // The server's own words go to stderr only when asked (MERGE_TEST_SERVER_WORDS=1), to diagnose a server that stops.
    onLog: () => {}, onError: (words: unknown) => { if (process.env.MERGE_TEST_SERVER_WORDS) process.stderr.write(`postgres: ${String(words)}\n`); } });
  await server.initialise();
  await server.start();
  const plain = async (database: string, sql: string, params: unknown[] = []) => {
    const client = new pg.Client({ connectionString: connectionOf(database) });
    await client.connect();
    try { return (await client.query(sql, params)).rows; } finally { await client.end(); }
  };
  // The owner tables, then the views the version layer reads its seeds through (read-data/accepted-versions.sql), as each owner
  // database holds them.
  const ddl = readFileSync(new URL('./owner-database.sql', import.meta.url), 'utf8')
    + readFileSync(new URL('../read-data/accepted-versions.sql', import.meta.url), 'utf8');
  for (const database of databases) {
    await server.createDatabase(database);
    await plain(database, ddl);
  }
  const asked: string[] = [];
  let open = 0;
  const waiting: (() => void)[] = [];
  const io: Io = {
    sql: async (request: SqlRequest) => {
      asked.push(request.database);
      while (open >= limit) await new Promise<void>(go => waiting.push(go));
      open += 1;
      try {
        // Each request is one run of the SQL tool, as behind the engine: it starts with its whole time (usedMs 0). Left to the
        // default, runSql counts this test process's age, and once that passes the run ceiling every statement is refused
        // ("no time left") or the server ends the connection at a near-zero statement timeout.
        return await runSql({ connection: connectionOf(request.database), input: request, usedMs: 0 }) as never;
      } finally {
        open -= 1;
        waiting.shift()?.();
      }
    },
  };
  return { io, asked, plain, stop: () => server.stop() };
}
