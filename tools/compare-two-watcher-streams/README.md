# Compare two watcher streams

Existing comparisons collect the original watchers' output pages. A fresh
Postgres comparison can keep its receipts in the same transaction as the
watchers' checkpoints and continue when either watcher process restarts.

1. After the current windows seal, install the tool's
   [parity store SQL](read-data/parity-store.sql) as the watched database owner.
   Use the same database for the legacy log, logical slot, and both checkpoint
   stores. Keep the existing transactional open and close marker producer.
2. Insert a fresh `watcher_parity.captures` row with its `id`, the watchers'
   common fact `source`, `cursors = '{}'`, and
   `durable_keepers = {"old":{"key":"…","role":"…"},"shadow":{"key":"…","role":"…"}}`.
   Each key is the corresponding `kept_waiter_places.kept_as` value and each
   role is the Postgres login for that checkpoint connection. Use keys dedicated
   to this capture and preserve them across restarts. Leave the run IDs and
   opening fields empty. Grant the bound logins schema usage and execute on
   `watcher_parity.keep_observation(text,text,jsonb,bigint,text,text,jsonb)`.
   They need their usual checkpoint privileges.
3. Start the two watchers with `parity.durable: true`, their respective
   `parity.side`, `parity.capture`, and their local Postgres `places_in`.
   Use `parity.capture_only: true` on the old side and set the shadow's
   `cutover_capture` to the same ID. The existing production watcher remains
   the source of routed facts. Call `watcher_parity.open_durable(id)` as the
   owner after both checkpoints initialize. It keeps the opening marker and
   the window together.
4. Read progress with `watcher_parity.report(id)`. After 24 hours, write the
   existing closing marker and wait for the legacy reader's cursor and horizon
   to pass the boundary. Verify the shadow checkpoint and the slot's
   `confirmed_flush_lsn` through the closing commit. Record the close using
   the existing capture columns for the marker time and key, source count,
   horizon and WAL proof. Set both byte frontiers to `0` for this mode. Seal
   with `watcher_parity.seal(id)` after the report says `matched`.

The crash tests cover an interrupted transaction, an unconfirmed database
reply, worker handoff, and failures around slot acknowledgement. For a live
proof, restart both workers during a fresh 24-hour capture and verify the same
window seals with both markers, matching source counts, and zero redeliveries.
