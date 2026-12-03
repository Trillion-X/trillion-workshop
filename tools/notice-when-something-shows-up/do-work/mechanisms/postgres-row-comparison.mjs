// This reader records individual legacy changes only for a durable comparison.
// The live row-changes reader and its range notices continue independently.
import { readGivenCredential } from "./given-credential.mjs";
import { connectWithPg } from "./postgres-connection.mjs";
import { carried, filtersUnfinishedTaskChange } from "./postgres-logical-replication.mjs";
import { crashed, horizonSql, nowSql, readSettings } from "./row-changes.mjs";

export const MECHANISM_REF = "package::notice-when-something-shows-up::mechanism::postgres-row-comparison";
const PAGE_SIZE = 128;
const CHANGES = { INSERT: "added", UPDATE: "changed", DELETE: "removed" };

export function describeMechanism() {
  return {
    mechanism_ref: MECHANISM_REF,
    detail_fields: ["where", "place", "change", "at", "key", "before", "after", "by"],
    conditions: ["became-reachable"],
  };
}

const readSql = (table) => `SELECT c.txid::text, c.position::text, c.at, c.table_name, c.op, c.before, c.after,
    to_jsonb(c)->>'changed_by' AS by, to_jsonb(c)->>'write_tag' AS write_tag, current_database() AS database
  FROM ${table} c
  WHERE c.txid < ${horizonSql}
    AND (c.txid, c.position) > (coalesce($1::xid8, '0'::xid8), coalesce($2::bigint, 0))
  ORDER BY c.txid, c.position LIMIT $3`;

const placeOf = ({ txid, position }) => ({ txid, position });

function transitionOf(row, state) {
  if (!Object.hasOwn(CHANGES, row.op)) throw new Error("A legacy change has an unknown operation.");
  const key = `${row.database}:${row.txid}:${row.position}`;
  return {
    condition: "became-reachable",
    observed_identity: { where: row.database, place: row.table_name },
    event_key: key,
    ...(row.write_tag == null ? {} : { write_tag: row.write_tag }),
    ...(filtersUnfinishedTaskChange(row.table_name, row.before, row.after) ? { filter_delivery: true } : {}),
    state,
    detail: {
      where: row.database, place: row.table_name, change: CHANGES[row.op], at: new Date(row.at).toISOString(),
      key, before: carried(row.before), after: carried(row.after), by: row.by,
    },
  };
}

export async function watchForTransitions(settings, handlers) {
  const capture = handlers.durableParityCapture;
  const own = readSettings(settings);
  const { signal, keepState } = handlers;
  if (!capture || handlers.parityCaptureOnly !== true || handlers.kind !== "something-changed" || typeof keepState !== "function") {
    throw new Error("A Postgres row comparison requires a durable, capture-only old side for something-changed.");
  }
  if (own.from_the_start || own.replay_from !== null || own.replay_after !== null || own.dry_run) {
    throw new Error("A durable legacy comparison uses its own forward-only checkpoint.");
  }
  let state = handlers.state;
  if (state !== null && state !== undefined && (state.parity_capture !== capture || !Object.hasOwn(state, "after"))) {
    throw new Error("The legacy checkpoint belongs to another durable comparison.");
  }

  const connection = handlers.connection ?? readGivenCredential(handlers, own.connection_fd);
  let client;
  try {
    client = await (handlers.connect ?? connectWithPg)(connection);
  } catch (error) {
    throw crashed(error, `Postgres row comparison could not connect to ${own.table}`);
  }

  let notified = false;
  let wake = null;
  client.on?.("notification", (message) => {
    if (message.channel === own.channel) {
      notified = true;
      wake?.();
    }
  });

  try {
    await client.query(`LISTEN ${own.channel}`);
    if (!state) {
      const newest = (await client.query(nowSql(own.table))).rows[0];
      state = { after: newest ? placeOf(newest) : null, parity_capture: capture };
      await keepState(state);
    }
    while (!signal?.aborted) {
      notified = false;
      const { rows } = await client.query(readSql(own.table), [state.after?.txid ?? null, state.after?.position ?? null, PAGE_SIZE]);
      let refused = false;
      for (const row of rows) {
        if (signal?.aborted) return;
        const next = { ...state, after: placeOf(row) };
        if (await handlers.onTransition(transitionOf(row, next)) === false) {
          refused = true;
          break;
        }
        state = next;
      }
      if ((!refused && rows.length === PAGE_SIZE) || notified) continue;
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", finish);
          wake = null;
          resolve();
        };
        const timer = setTimeout(finish, own.look_again_ms);
        wake = finish;
        signal?.addEventListener("abort", finish, { once: true });
        if (signal?.aborted) finish();
      });
    }
  } catch (error) {
    if (!signal?.aborted) throw crashed(error, `Postgres row comparison lost ${own.table}`);
  } finally {
    await client.end?.().catch?.(() => {});
  }
}
