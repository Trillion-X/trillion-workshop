-- tools/build-a-linux-engine-archive/engine-archives.sql
--
-- The table the workflow that keeps the archives writes, in the database of the owner of the engine.
-- One row per commit the workflow handled. Movers read:
--   select binary_blake3, archive_blake3 from public.engine_archives where commit = $1 and status = 'kept'
-- binary_blake3 is the value of a computer row unit's source.prebuilt.blake3 (the program inside the archive).
create table if not exists public.engine_archives (
  commit text primary key check (commit ~ '^[0-9a-f]{40}$'),
  status text not null check (status in ('kept', 'failed')),
  object_key text,
  archive_blake3 text check (archive_blake3 ~ '^[0-9a-f]{64}$'),
  binary_blake3 text check (binary_blake3 ~ '^[0-9a-f]{64}$'),
  bytes bigint,
  built_on text,
  build_seconds integer,
  reason text,
  run_id text,
  made_at timestamptz not null default now(),
  check (status <> 'kept' or (object_key is not null and archive_blake3 is not null and binary_blake3 is not null))
);
