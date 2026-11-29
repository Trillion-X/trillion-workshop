import { setTimeout as sleep } from "node:timers/promises";
import { clientOptions } from "./postgres-connection.mjs";

const BATCH = 256;

// The connection holds a database-owner lease. No query accepts a slot or
// publication name from the watcher, and the login has no replication role.
export async function openScopedPostgres(connection, { idleMs }) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({
    ...await clientOptions(connection),
    connectionTimeoutMillis: 65_000,
    query_timeout: 15_000,
  });
  const stopped = new AbortController();
  const close = async () => {
    stopped.abort();
    await client.end();
  };
  client.on("error", error => stopped.abort(error));
  try {
    await client.connect();
    const { rows: [system] } = await client.query("SELECT * FROM watcher_replication.identify()");
    async function* readFrames() {
      while (!stopped.signal.aborted) {
        const { rows } = await client.query("SELECT data FROM watcher_replication.peek($1::int)", [BATCH]);
        if (rows.length === 0) {
          try {
            await sleep(idleMs, undefined, { signal: stopped.signal });
          } catch {
            stopped.signal.throwIfAborted();
          }
          continue;
        }
        // The iterator yields exactly once for each payload and does not fetch
        // the next batch until the caller has confirmed the prior batch's commits.
        for (const { data } of rows) {
          stopped.signal.throwIfAborted();
          if (!Buffer.isBuffer(data)) throw new Error("The scoped slot returned a non-binary record.");
          yield data;
        }
      }
      stopped.signal.throwIfAborted();
    }
    return {
      scoped: true,
      system,
      senderPid: client.processID,
      async slotStatus() {
        return (await client.query("SELECT * FROM watcher_replication.slot_status()")).rows[0];
      },
      subscribe() {
        return {
          frames: readFrames(),
          ready: Promise.resolve(),
          get stopped() { return stopped.signal.aborted; },
          async acknowledge(position) {
            const high = (position >> 32n).toString(16);
            const low = (position & 0xffffffffn).toString(16);
            const { rows: [answer] } = await client.query(
              "SELECT watcher_replication.ack($1::pg_lsn)::text AS confirmed_at", [`${high}/${low}`],
            );
            return answer?.confirmed_at;
          },
          stop(error) { stopped.abort(error); },
        };
      },
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
