// A single read-only live-hold proof. The credential arrives on descriptor 3;
// only fixed query results leave this process, and the connection always ends.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { throughProxy } from '../../run-sql-in-my-database/do-work/through-the-run-proxy.mjs';
import { verifyHold, verifySnapshot } from './contained-hold-proof.mjs';

let client;
try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (input.operation === 'contract' && Object.keys(input).length === 1) {
    process.stdout.write(`${JSON.stringify({ contract: true, read_only: true, proves: ['canonical-exclusive-row-hold', 'fresh-holder-nonce', 'exact-current-row'], maximum_proof_ms: 10000 })}\n`);
  } else {
    const connection = readFileSync(3, 'utf8').trim();
    if (!connection || connection.length > 65536) throw new Error('private descriptor missing');
    const pg = createRequire(import.meta.url)('pg');
    client = new pg.Client({ connectionString: connection, connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 6000,
      ...(process.env.HTTPS_PROXY ? { stream: throughProxy(process.env.HTTPS_PROXY, { waits: [] }) } : {}) });
    await client.connect();
    // The holding owner uses its login to mark its own session. Read the marker
    // as the same login, without a different configured SET ROLE hiding it.
    await client.query('set role none');
    const verify = input.operation === 'snapshot' ? verifySnapshot : verifyHold;
    process.stdout.write(`${JSON.stringify(await verify(input, { query: (sql, params) => client.query(sql, params) }))}\n`);
  }
} catch {
  process.stderr.write('The live computer-row hold and exact current row were not verified.\n');
  process.exitCode = 3;
} finally { await client?.end().catch(() => {}); }
