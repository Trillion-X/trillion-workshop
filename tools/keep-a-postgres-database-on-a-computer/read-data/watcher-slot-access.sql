-- Install as the Postgres server owner after a database and its empty pgoutput
-- publication exist. Give watcher_replication.worker, .slot and .publication
-- as transaction-local settings. The worker is a plain, dedicated login.
-- The install makes the named permanent pgoutput slot when it is missing, and
-- only on a server whose max_slot_wal_keep_size is positive.
-- One server-owned row holds the lease's unacknowledged complete commit LSNs.
DO $install$
DECLARE
  worker text := nullif(current_setting('watcher_replication.worker', true), '');
  slot text := nullif(current_setting('watcher_replication.slot', true), '');
  publication text := nullif(current_setting('watcher_replication.publication', true), '');
  worker_id oid;
  admin_id oid := pg_catalog.quote_ident(current_user)::regrole;
  kept record;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog, pg_temp', true);
  IF NOT (SELECT rolsuper FROM pg_roles WHERE oid = admin_id) THEN
    RAISE EXCEPTION 'The Postgres server owner installs scoped slot access';
  END IF;
  IF worker IS NULL OR slot IS NULL OR publication IS NULL
     OR worker !~ '^[a-z_][a-z0-9_]{0,62}$' OR slot !~ '^[a-z_][a-z0-9_]{0,62}$'
     OR publication !~ '^[a-z_][a-z0-9_]{0,62}$' THEN
    RAISE EXCEPTION 'Give a dedicated watcher login, local slot and empty publication';
  END IF;
  SELECT oid INTO worker_id FROM pg_roles WHERE rolname = worker AND rolcanlogin AND NOT rolsuper
    AND NOT rolreplication AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls;
  IF worker_id IS NULL OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = worker_id)
    OR EXISTS (SELECT 1 FROM pg_database WHERE datdba = worker_id) THEN
    RAISE EXCEPTION 'The watcher login must have no membership or elevated role rights';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = slot) AND NOT EXISTS (
      SELECT 1 FROM pg_replication_slots WHERE slot_name = slot AND database = current_database()
      AND slot_type = 'logical' AND plugin = 'pgoutput' AND NOT temporary AND NOT two_phase
      AND invalidation_reason IS NULL) THEN
    RAISE EXCEPTION 'The named slot exists but is not a local permanent pgoutput slot';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication p JOIN pg_database d ON d.datname = current_database()
    WHERE p.pubname = publication AND p.pubowner = d.datdba AND NOT p.puballtables
      AND NOT EXISTS (SELECT 1 FROM pg_publication_rel WHERE prpubid = p.oid)
      AND NOT EXISTS (SELECT 1 FROM pg_publication_namespace WHERE pnpubid = p.oid)
  ) THEN
    RAISE EXCEPTION 'The named logical publication must be empty and owned by this database';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'watcher_replication' AND nspowner <> admin_id) THEN
    RAISE EXCEPTION 'The slot access schema is owned elsewhere';
  END IF;
  IF to_regclass('watcher_replication.feed') IS NOT NULL THEN
    EXECUTE 'SELECT * FROM watcher_replication.feed' INTO kept;
    IF kept IS NOT NULL AND (kept.database_name, kept.slot_name, kept.publication_name, kept.worker_id)
      IS DISTINCT FROM (current_database(), slot::name, publication::name, worker_id) THEN
      RAISE EXCEPTION 'The existing adapter is for a different database, slot, publication or login';
    END IF;
  END IF;

  -- The install makes the slot it names, last of all checks and before any write: a slot is kept even when its
  -- transaction rolls back, and Postgres makes a logical slot only in a transaction that has written nothing.
  -- A slot pins WAL while its reader is away, so the server must cap what a slot may keep first.
  IF NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = slot) THEN
    IF pg_size_bytes(current_setting('max_slot_wal_keep_size')) <= 0 THEN
      RAISE EXCEPTION 'Set a positive max_slot_wal_keep_size before a slot may keep WAL';
    END IF;
    PERFORM pg_create_logical_replication_slot(slot, 'pgoutput', false, false);
  END IF;

  CREATE SCHEMA IF NOT EXISTS watcher_replication;
  REVOKE ALL ON SCHEMA watcher_replication FROM PUBLIC;
  CREATE TABLE IF NOT EXISTS watcher_replication.feed (
    singleton boolean NOT NULL DEFAULT true PRIMARY KEY CHECK (singleton),
    database_name name NOT NULL,
    slot_name name NOT NULL,
    publication_name name NOT NULL,
    worker_id oid NOT NULL,
    offered_commits pg_lsn[] NOT NULL DEFAULT '{}'
  );
  REVOKE ALL ON TABLE watcher_replication.feed FROM PUBLIC;
  INSERT INTO watcher_replication.feed (database_name, slot_name, publication_name, worker_id)
    VALUES (current_database(), slot, publication, worker_id) ON CONFLICT DO NOTHING;
  SELECT * INTO STRICT kept FROM watcher_replication.feed;
  IF (kept.database_name, kept.slot_name, kept.publication_name, kept.worker_id)
    IS DISTINCT FROM (current_database(), slot::name, publication::name, worker_id) THEN
    RAISE EXCEPTION 'The existing adapter is for a different database, slot, publication or login';
  END IF;

  CREATE OR REPLACE FUNCTION watcher_replication.own_feed(require_lease boolean)
  RETURNS watcher_replication.feed
  LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $own$
  DECLARE
    own watcher_replication.feed%ROWTYPE;
    class_key integer := hashtext('watcher_replication');
    feed_key integer;
  BEGIN
    SELECT * INTO STRICT own FROM watcher_replication.feed;
    IF own.database_name <> current_database() OR own.worker_id <> pg_catalog.quote_ident(session_user)::regrole
       OR EXISTS (SELECT 1 FROM pg_roles WHERE oid = own.worker_id AND
            (rolsuper OR rolreplication OR rolcreaterole OR rolcreatedb OR rolbypassrls))
       OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = own.worker_id) THEN
      RAISE EXCEPTION 'This session cannot use the scoped slot';
    END IF;
    feed_key := hashtext(own.slot_name::text);
    IF NOT EXISTS (
      SELECT 1 FROM pg_locks
      WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND objsubid = 2
        AND classid::bigint = (class_key::bigint & 4294967295)
        AND objid::bigint = (feed_key::bigint & 4294967295)
    ) THEN
      IF require_lease OR NOT pg_try_advisory_lock(class_key, feed_key) THEN
        RAISE EXCEPTION 'This session does not hold the scoped slot lease';
      END IF;
      UPDATE watcher_replication.feed SET offered_commits = '{}';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_replication_slots
      WHERE slot_name = own.slot_name AND database = own.database_name
        AND slot_type = 'logical' AND plugin = 'pgoutput' AND NOT temporary AND NOT two_phase
    ) THEN
      RAISE EXCEPTION 'The owner slot is missing or its identity changed';
    END IF;
    RETURN own;
  END;
  $own$;

  CREATE OR REPLACE FUNCTION watcher_replication.identify()
  RETURNS TABLE (systemid text, timeline text, dbname text, xlogpos text, slot_name text, publication_name text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $identify$
  DECLARE
    at_lsn pg_lsn := pg_current_wal_lsn();
    own watcher_replication.feed%ROWTYPE := watcher_replication.own_feed(false);
  BEGIN
    RETURN QUERY SELECT p.system_identifier::text,
      (('x' || left(pg_walfile_name(at_lsn), 8))::bit(32)::bigint)::text,
      current_database()::text, at_lsn::text, own.slot_name::text, own.publication_name::text
    FROM pg_control_system() AS p;
  END;
  $identify$;

  CREATE OR REPLACE FUNCTION watcher_replication.slot_status()
  RETURNS TABLE (
    slot_type text, plugin text, database text, temporary boolean, two_phase boolean,
    active_pid integer, restart_at text, confirmed_at text, invalidation_reason text,
    wal_status text, safe_wal_bytes text, cap_bytes text, lease_pid integer
  )
  LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $status$
  DECLARE
    own watcher_replication.feed%ROWTYPE := watcher_replication.own_feed(true);
  BEGIN
    RETURN QUERY SELECT s.slot_type, s.plugin::text, s.database::text, s.temporary, s.two_phase,
      s.active_pid, s.restart_lsn::text, s.confirmed_flush_lsn::text, s.invalidation_reason,
      s.wal_status, s.safe_wal_size::text, pg_size_bytes(current_setting('max_slot_wal_keep_size'))::text,
      pg_backend_pid()
    FROM pg_replication_slots s WHERE s.slot_name = own.slot_name;
  END;
  $status$;

  CREATE OR REPLACE FUNCTION watcher_replication.peek(max_changes integer)
  RETURNS TABLE (lsn text, xid text, data bytea)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $peek$
  DECLARE
    own watcher_replication.feed%ROWTYPE := watcher_replication.own_feed(true);
    frame record;
    complete pg_lsn[] := '{}';
    end_hex text;
  BEGIN
    IF max_changes IS NULL OR max_changes < 1 OR max_changes > 256 THEN
      RAISE EXCEPTION 'Request a pgoutput change limit from 1 to 256';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication p JOIN pg_database d ON d.datname = own.database_name
      WHERE p.pubname = own.publication_name AND p.pubowner = d.datdba AND NOT p.puballtables
        AND NOT EXISTS (SELECT 1 FROM pg_publication_rel WHERE prpubid = p.oid)
        AND NOT EXISTS (SELECT 1 FROM pg_publication_namespace WHERE pnpubid = p.oid)
    ) THEN
      RAISE EXCEPTION 'The local logical publication is no longer empty or owned here';
    END IF;
    FOR frame IN
      SELECT p.lsn, p.xid, p.data
      FROM pg_logical_slot_peek_binary_changes(own.slot_name, NULL, max_changes,
        'proto_version', '1', 'publication_names', own.publication_name::text, 'messages', 'true')
        WITH ORDINALITY AS p ORDER BY p.ordinality
    LOOP
      IF octet_length(frame.data) = 26 AND get_byte(frame.data, 0) = ascii('C') THEN
        end_hex := encode(substring(frame.data FROM 11 FOR 8), 'hex');
        complete := array_append(complete, (left(end_hex, 8) || '/' || right(end_hex, 8))::pg_lsn);
      END IF;
      lsn := frame.lsn::text;
      xid := frame.xid::text;
      data := frame.data;
      RETURN NEXT;
    END LOOP;
    -- An idle pursuit must still confirm WAL written by other databases. A
    -- transactional heartbeat goes through the normal delivery checkpoint so
    -- a concurrent event keeps its place in commit order.
    IF NOT FOUND AND EXISTS (
      SELECT FROM pg_replication_slots
      WHERE slot_name = own.slot_name
        AND pg_wal_lsn_diff(pg_current_wal_flush_lsn(), confirmed_flush_lsn) >= 16777216
    ) THEN
      PERFORM pg_logical_emit_message(true, 'row-change.heartbeat.v1', '{}'::text);
    END IF;
    UPDATE watcher_replication.feed SET offered_commits = complete WHERE offered_commits IS DISTINCT FROM complete;
  END;
  $peek$;

  CREATE OR REPLACE FUNCTION watcher_replication.ack(delivered pg_lsn)
  RETURNS pg_lsn
  LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $ack$
  DECLARE
    own watcher_replication.feed%ROWTYPE := watcher_replication.own_feed(true);
    confirmed pg_lsn;
  BEGIN
    IF delivered IS NULL THEN
      RAISE EXCEPTION 'Give a completed offered transaction end LSN';
    END IF;
    SELECT confirmed_flush_lsn INTO STRICT confirmed FROM pg_replication_slots WHERE slot_name = own.slot_name;
    IF delivered <= confirmed THEN RETURN confirmed; END IF;
    IF NOT (delivered = ANY (own.offered_commits)) THEN
      RAISE EXCEPTION 'This lease has not been offered that complete transaction';
    END IF;
    SELECT end_lsn INTO STRICT confirmed FROM pg_replication_slot_advance(own.slot_name, delivered);
    IF confirmed < delivered THEN
      RAISE EXCEPTION 'The slot has not confirmed the delivered transaction';
    END IF;
    UPDATE watcher_replication.feed SET offered_commits = ARRAY(
      SELECT position FROM unnest(own.offered_commits) AS position WHERE position > confirmed);
    RETURN confirmed;
  END;
  $ack$;

  REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA watcher_replication FROM PUBLIC;
  EXECUTE format('GRANT USAGE ON SCHEMA watcher_replication TO %I', worker);
  EXECUTE format('GRANT EXECUTE ON FUNCTION watcher_replication.identify(), watcher_replication.slot_status(), watcher_replication.peek(integer), watcher_replication.ack(pg_lsn) TO %I', worker);
END;
$install$;
