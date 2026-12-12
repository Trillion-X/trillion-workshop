// tools/records-door/do-work/write-kept-rows-into-a-database.mjs
//
// The keep list goes into the database on `fd`: the connection string is the held value the engine mounts there, never argv or a file.
// This is the only file of the export commands that calls pg, so only a row that runs run-an-export-into-a-table.mjs needs it. pg
// loads here, on the write path, so a run that names no database never loads it.
import { fstatSync, readFileSync } from 'node:fs';
import { writeKeepList } from './write-keep-list.mjs';

/** Write `rows` into `table` through the connection mounted on `fd`, in one transaction (write-keep-list.mjs). */
export async function writeKeptRows(rows, table, fd) {
  fstatSync(fd); // refuses at once when nothing is mounted on the descriptor
  const connection = readFileSync(fd, 'utf8').trim();
  if (!/^postgres(ql)?:\/\//.test(connection)) throw new Error(`No database connection is mounted on descriptor ${fd}.`);
  const { default: pg } = await import('pg');
  const { throughProxy } = await import('../../run-sql-in-my-database/do-work/through-the-run-proxy.mjs');
  const proxy = process.env.HTTPS_PROXY;
  const client = new pg.Client({ connectionString: connection, ...(proxy ? { stream: throughProxy(proxy) } : {}) });
  await client.connect();
  try {
    return await writeKeepList(rows, client, { table });
  } finally {
    await client.end();
  }
}
