// A throwaway PostgreSQL for the operation tests: embedded-postgres started in its own private temp folder, one database per name
// given, each holding the owner tables of owner-database.sql, every request sent through the real tool:run-sql-in-my-database
// (runSql) as the engine would send it. `limit` bounds the connections open at once (each request opens one).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { runSql, endStatementsBy } from '../../run-sql-in-my-database/do-work/run-sql.mjs';
import type { Io, SqlRequest } from '../do-work/merge.ts';

// The PostgreSQL test packages are tool:run-sql-in-my-database's, installed once from its lockfile (as tools/calendar reads them).
const fromTheSqlTool = createRequire(new URL('../../run-sql-in-my-database/package.json', import.meta.url));
const EmbeddedPostgres = fromTheSqlTool('embedded-postgres').default ?? fromTheSqlTool('embedded-postgres');
const pg = fromTheSqlTool('pg');

export type Throwaway = { io: Io; asked: string[]; plain: (database: string, sql: string, params?: unknown[]) => Promise<Record<string, any>[]>; stop: () => Promise<void> };

/** PostgreSQL's socket pathname must fit macOS's 103-byte limit, including its own filename. The native run's TMPDIR
 * can be much longer than that. Follow the existing test temp-folder convention: mkdtemp creates a unique 0700 folder,
 * using the short /tmp prefix already used by the native tool-reach fixture only when the requested temp root is too long. */
export function makeFixtureFolder(temporaryRoot = tmpdir()): string {
  const prefix = join(temporaryRoot, 'merge-ops-');
  const longestSocket = join(prefix + 'XXXXXX', '.s.PGSQL.65535');
  return mkdtempSync(Buffer.byteLength(longestSocket, 'utf8') <= 103 ? prefix : '/tmp/merge-ops-');
}

export async function startThrowaway(databases: string[], { port = 55000 + (process.pid % 900), limit = 40 } = {}): Promise<Throwaway> {
  const admin = { user: 'postgres', password: 'made-up-admin-pw' };
  // This fixture owns a private Unix socket, not a remote database. An inherited run proxy must keep judging remote
  // connections; do not clear HTTPS_PROXY or change the SQL tool's production connector to reach our throwaway server.
  const folder = makeFixtureFolder();
  const connectionOf = (database: string) => `postgres://${admin.user}:${admin.password}@localhost:${port}/${encodeURIComponent(database)}?host=${encodeURIComponent(folder)}`;
  const owns = new Set(['postgres', ...databases]);
  const byConnection = new Map([...owns].map(database => [connectionOf(database), database]));
  const serverWords: string[] = [];
  const hearServer = (words: unknown) => {
    serverWords.push(String(words));
    if (serverWords.length > 20) serverWords.shift();
    if (process.env.MERGE_TEST_SERVER_WORDS) process.stderr.write(`postgres: ${String(words)}\n`);
  };
  const server = new EmbeddedPostgres({ databaseDir: join(folder, 'data'), ...admin, port, persistent: false,
    postgresFlags: ['-h', '', '-k', folder],
    // The server's own words go to stderr only when asked (MERGE_TEST_SERVER_WORDS=1), to diagnose a server that stops.
    onLog: hearServer, onError: hearServer });
  try {
    await server.initialise();
    await server.start();
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw new Error('The throwaway PostgreSQL could not start on its private socket: ' + serverWords.join('').slice(-4000), { cause: error });
  }
  const plain = async (database: string, sql: string, params: unknown[] = []) => {
    if (!owns.has(database)) throw new Error('The throwaway fixture owns no database named ' + database);
    const client = new pg.Client({ ...admin, host: folder, port, database });
    await client.connect();
    try { return (await client.query(sql, params)).rows; } finally { await client.end(); }
  };
  // The owner tables, then the views the version layer reads its seeds through (read-data/accepted-versions.sql), as each owner
  // database holds them.
  const ddl = readFileSync(new URL('./owner-database.sql', import.meta.url), 'utf8')
    + readFileSync(new URL('../read-data/accepted-versions.sql', import.meta.url), 'utf8');
  for (const database of databases) {
    await plain('postgres', `CREATE DATABASE ${pg.escapeIdentifier(database)}`);
    await plain(database, ddl);
  }
  // runSql already accepts a test's connected client. Its client is restricted to this fixture's own database names and
  // filesystem socket; the real SQL runner still applies its protocol, transaction, page-word and statement-time rules.
  const connect = async (connection: string, timeLimit: number, fallbackName?: string) => {
    const database = byConnection.get(connection);
    if (database === undefined) throw new Error('The throwaway fixture owns no such connection');
    const client = new pg.Client({ ...admin, host: folder, port, database,
      ...(fallbackName ? { fallback_application_name: fallbackName } : {}) });
    await client.connect();
    try { await endStatementsBy(client, timeLimit); } catch (error) { await client.end(); throw error; }
    return client;
  };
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
        return await runSql({ connection: connectionOf(request.database), input: request, usedMs: 0, connect }) as never;
      } finally {
        open -= 1;
        waiting.shift()?.();
      }
    },
  };
  return { io, asked, plain, stop: async () => { await server.stop(); rmSync(folder, { recursive: true, force: true }); } };
}
