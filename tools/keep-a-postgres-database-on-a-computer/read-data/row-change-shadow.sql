-- Install through the owner of a pursuit's watched Postgres database.
-- Both pg_logical_emit_message overloads must already be fenced to this
-- trusted database owner by the server administrator. The empty publication
-- carries transactional messages only when its consumer asks for messages.
DO $row_change_shadow$
DECLARE
  overload oid;
  owner_id oid := pg_catalog.quote_ident(current_user)::regrole;
  trusted_aliases text[] := coalesce(
    ARRAY(SELECT jsonb_array_elements_text(
      coalesce(nullif(current_setting('watcher_parity.trusted_owner_aliases', true), ''), '[]')::jsonb
    )), ARRAY[]::text[]
  );
BEGIN
  IF current_setting('wal_level') <> 'logical' THEN
    RAISE EXCEPTION 'The server is not configured for logical replication';
  END IF;
  IF to_regclass('public.row_changes') IS NULL THEN
    RAISE EXCEPTION 'There is no legacy change log to compare';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_database WHERE datname = current_database() AND pg_get_userbyid(datdba) = current_user
  ) THEN
    RAISE EXCEPTION 'Install the shadow producer as this database owner';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(trusted_aliases) declared(name)
    LEFT JOIN pg_roles r ON r.rolname = declared.name
    WHERE r.oid IS NULL OR NOT r.rolcanlogin OR r.rolsuper OR NOT pg_has_role(r.oid, owner_id, 'SET')
  ) THEN
    RAISE EXCEPTION 'A declared owner alias cannot already assume this database owner';
  END IF;
  FOREACH overload IN ARRAY ARRAY[
    'pg_catalog.pg_logical_emit_message(boolean,text,text,boolean)'::regprocedure::oid,
    'pg_catalog.pg_logical_emit_message(boolean,text,bytea,boolean)'::regprocedure::oid
  ] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      WHERE p.oid = overload AND a.privilege_type = 'EXECUTE'
        AND a.grantee <> p.proowner AND a.grantee <> owner_id
    ) OR NOT has_function_privilege(current_user, overload, 'EXECUTE') THEN
      RAISE EXCEPTION 'The server must restrict raw logical message emission before the shadow starts';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_proc p CROSS JOIN pg_roles r
      WHERE p.oid = overload AND NOT r.rolsuper AND r.rolname <> current_user
        AND NOT (r.rolname = ANY(trusted_aliases))
        AND pg_has_role(r.oid, owner_id, 'MEMBER')
        AND has_database_privilege(r.oid, current_database(), 'CONNECT')
        AND (has_function_privilege(r.oid, overload, 'EXECUTE')
             OR pg_has_role(r.oid, owner_id, 'SET'))
    ) THEN
      RAISE EXCEPTION 'An additional database login can act with the raw logical message right';
    END IF;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_publication
    WHERE pubname = 'row_change_messages'
      AND (puballtables OR pubowner <> owner_id)
  ) OR EXISTS (
    SELECT 1 FROM pg_publication_rel r JOIN pg_publication p ON p.oid = r.prpubid
    WHERE p.pubname = 'row_change_messages'
  ) OR EXISTS (
    SELECT 1 FROM pg_publication_namespace n JOIN pg_publication p ON p.oid = n.pnpubid
    WHERE p.pubname = 'row_change_messages'
  ) THEN
    RAISE EXCEPTION 'The existing row-change publication is owned elsewhere or carries table data';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'row_change_messages') THEN
    CREATE PUBLICATION row_change_messages;
  END IF;

  -- The old recorder and its WHEN clauses remain as they are. Its column
  -- defaults have already evaluated, including the effective actor for DELETE.
  CREATE SCHEMA IF NOT EXISTS watcher_parity;
  REVOKE ALL ON SCHEMA watcher_parity FROM PUBLIC;
  CREATE OR REPLACE FUNCTION watcher_parity.shadow_row_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $emit$
  DECLARE
    payload jsonb;
    write_tag text;
  BEGIN
    IF TG_RELID <> 'public.row_changes'::regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'AFTER' THEN
      RAISE EXCEPTION 'The shadow emitter only consumes committed legacy insert records';
    END IF;
    -- Construct the same JSON envelope from values the old watcher will read;
    -- carry the original xid8 and position as decimal strings, never JS numbers.
    payload := pg_catalog.jsonb_build_object(
      'where', current_database(),
      'txid', NEW.txid::text,
      'position', NEW.position::text,
      'place', NEW.table_name,
      'change', CASE NEW.op WHEN 'INSERT' THEN 'added' WHEN 'UPDATE' THEN 'changed' WHEN 'DELETE' THEN 'removed' END,
      'at', NEW.at,
      'before', NEW.before,
      'after', NEW.after,
      'changed_by', NEW.changed_by
    );
    write_tag := to_jsonb(NEW)->>'write_tag';
    IF write_tag IS NOT NULL THEN
      payload := payload || jsonb_build_object('write_tag', write_tag);
    END IF;
    IF to_regprocedure('change_event_payloads.keep(jsonb)') IS NOT NULL THEN
      PERFORM change_event_payloads.keep(payload);
    END IF;
    IF to_regprocedure('change_event_activity.observe(timestamptz)') IS NOT NULL THEN
      PERFORM change_event_activity.observe(NEW.at);
    END IF;
    PERFORM pg_catalog.pg_logical_emit_message(true, 'row-change.v1', payload::text);
    RETURN NULL;
  END;
  $emit$;
  REVOKE EXECUTE ON FUNCTION watcher_parity.shadow_row_change() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER shadow_row_change_in_wal AFTER INSERT ON public.row_changes
    FOR EACH ROW EXECUTE FUNCTION watcher_parity.shadow_row_change();
END;
$row_change_shadow$;
