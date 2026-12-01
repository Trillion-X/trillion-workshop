-- The owner has read the production phase checkpoint from the same logical
-- session, verified the legacy consumer reached the closed log's last cursor,
-- and disarmed the legacy watcher and prune workflow. Pass that capture ID,
-- phase commit LSN and legacy cursor as transaction-local settings.
DO $wal_cleanup$
DECLARE
  capture text := nullif(current_setting('watcher_parity.cutover_capture', true), '');
  delivery_lsn pg_lsn := nullif(current_setting('watcher_parity.cutover_delivery_lsn', true), '')::pg_lsn;
  old_through jsonb := nullif(current_setting('watcher_parity.old_through', true), '')::jsonb;
  phase jsonb;
  final_legacy jsonb;
  covered jsonb;
  old_sequence regclass;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog, pg_temp', true);
  IF NOT EXISTS (
    SELECT 1 FROM pg_database WHERE datname = current_database() AND pg_get_userbyid(datdba) = current_user
  ) THEN
    RAISE EXCEPTION 'Remove the old log as this database owner';
  END IF;
  IF to_regprocedure('watcher_parity.row_change_cutover()') IS NULL OR capture IS NULL OR delivery_lsn IS NULL THEN
    RAISE EXCEPTION 'Give the owner cutover capture and admitted phase commit';
  END IF;
  phase := watcher_parity.row_change_cutover();
  IF phase->>'capture' IS DISTINCT FROM capture OR delivery_lsn < (phase->>'marker_lsn')::pg_lsn OR NOT EXISTS (
    SELECT 1 FROM pg_replication_slots
    WHERE slot_name = phase->>'slot' AND database = current_database() AND plugin = 'pgoutput'
      AND NOT temporary AND NOT two_phase AND invalidation_reason IS NULL
      AND wal_status IN ('reserved', 'extended') AND confirmed_flush_lsn >= delivery_lsn
  ) THEN
    RAISE EXCEPTION 'The production phase is not confirmed through that slot';
  END IF;
  IF to_regclass('public.row_changes') IS NULL THEN
    RETURN;
  END IF;

  LOCK TABLE public.row_changes IN ACCESS EXCLUSIVE MODE;
  SELECT jsonb_build_object('txid', txid::text, 'position', position::text) INTO final_legacy
  FROM public.row_changes ORDER BY txid DESC, position DESC LIMIT 1;
  covered := nullif(phase->'legacy_through', 'null'::jsonb);
  IF final_legacy IS DISTINCT FROM covered THEN
    RAISE EXCEPTION 'The closed legacy log changed after its phase marker';
  END IF;
  IF covered IS NOT NULL AND (
    old_through->>'txid' IS NULL OR old_through->>'position' IS NULL OR
    ((old_through->>'txid')::xid8, (old_through->>'position')::bigint)
      < ((covered->>'txid')::xid8, (covered->>'position')::bigint)
  ) THEN
    RAISE EXCEPTION 'The legacy reader has not reached the closed log frontier';
  END IF;

  old_sequence := to_regclass(phase->>'legacy_sequence');
  DROP FUNCTION public.record_row_change() RESTRICT;
  DROP FUNCTION IF EXISTS public.record_row_change_of_columns() RESTRICT;
  DROP FUNCTION IF EXISTS public.prune_row_changes(jsonb) RESTRICT;
  DROP TABLE public.row_changes RESTRICT;
  DROP FUNCTION watcher_parity.shadow_row_change() RESTRICT;
  DROP FUNCTION watcher_parity.refuse_closed_log_write() RESTRICT;
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = old_sequence) THEN
    EXECUTE format('DROP SEQUENCE %s RESTRICT', old_sequence);
  END IF;
END;
$wal_cleanup$;
