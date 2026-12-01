-- After parity is sealed, run this one statement as the pursuit database owner.
-- The armed shadow receives its production boundary in the same commit as
-- the source trigger change. Leave the legacy log present for its reader to
-- drain. A new database can run this before attaching its source triggers.
DO $wal_only$
DECLARE
  legacy_log regclass := to_regclass('public.row_changes');
  legacy_recorder regprocedure := to_regprocedure('public.record_row_change()');
  legacy_projected_recorder regprocedure := to_regprocedure('public.record_row_change_of_columns()');
  owner_id oid := pg_catalog.quote_ident(current_user)::regrole;
  overload oid;
  source_table record;
  source_trigger record;
  legacy_sequence regclass;
  old_sequence record;
  sequence_value bigint;
  sequence_called boolean;
  highest_note bigint;
  old_clock text := 'clock_timestamp()';
  cutover_capture text := nullif(current_setting('watcher_parity.cutover_capture', true), '');
  cutover_slot text := nullif(current_setting('watcher_parity.cutover_slot', true), '');
  cutover_lsn text := nullif(current_setting('watcher_parity.cutover_lsn', true), '');
  legacy_through jsonb;
  scoped_emitters jsonb := coalesce(nullif(current_setting('watcher_parity.scoped_emitters', true), ''), '[]')::jsonb;
  scoped record;
  attribution_sources jsonb := coalesce(nullif(current_setting('watcher_parity.attribution_sources', true), ''), '[]')::jsonb;
  attributed_sources oid[] := '{}';
  attribution_source regclass;
  stamp_name constant name := 'zzzz_stamp_row_change_actor';
  marker_lsn pg_lsn;
  phase jsonb;
  definition text;
  old_call text;
  new_call text;
  projected_arguments text[];
BEGIN
  PERFORM set_config('search_path', 'pg_catalog, pg_temp', true);

  IF current_setting('wal_level') <> 'logical' THEN
    RAISE EXCEPTION 'The server is not configured for logical replication';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = owner_id
  ) THEN
    RAISE EXCEPTION 'Install the WAL producer as this database owner';
  END IF;

  FOREACH overload IN ARRAY ARRAY[
    'pg_catalog.pg_logical_emit_message(boolean,text,text,boolean)'::regprocedure::oid,
    'pg_catalog.pg_logical_emit_message(boolean,text,bytea,boolean)'::regprocedure::oid
  ] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      WHERE p.oid = overload AND a.privilege_type = 'EXECUTE'
        AND a.grantee <> p.proowner AND a.grantee <> owner_id
    ) OR NOT has_function_privilege(current_user, overload, 'EXECUTE') THEN
      RAISE EXCEPTION 'The server must restrict raw logical message emission to the database owner';
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_publication WHERE pubname = 'row_change_messages'
      AND (puballtables OR pubowner <> owner_id)
  ) OR EXISTS (
    SELECT 1 FROM pg_publication_tables WHERE pubname = 'row_change_messages'
  ) OR EXISTS (
    SELECT 1 FROM pg_publication_namespace n JOIN pg_publication p ON p.oid = n.pnpubid
      WHERE p.pubname = 'row_change_messages'
  ) THEN
    RAISE EXCEPTION 'The owner logical-message publication must be empty';
  END IF;

  IF legacy_log IS NOT NULL THEN
    IF cutover_capture IS NULL OR cutover_capture !~ '^[a-z0-9][a-z0-9._-]{0,127}$' THEN
      RAISE EXCEPTION 'Name the armed watcher capture before changing the source triggers';
    END IF;
    IF to_regprocedure('watcher_parity.row_change_cutover()') IS NOT NULL THEN
      phase := watcher_parity.row_change_cutover();
      IF phase->>'capture' <> cutover_capture OR phase->>'slot' IS DISTINCT FROM cutover_slot THEN
        RAISE EXCEPTION 'The legacy source is already closed for a different capture or slot';
      END IF;
      IF EXISTS (SELECT FROM pg_trigger WHERE tgfoid = legacy_projected_recorder) THEN
        RAISE EXCEPTION 'A projected legacy recorder still has triggers after the phase marker';
      END IF;
      RETURN;
    END IF;
    IF legacy_recorder IS NULL OR NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgrelid = legacy_log AND tgname = 'shadow_row_change_in_wal'
        AND tgfoid = to_regprocedure('watcher_parity.shadow_row_change()') AND tgenabled = 'O'
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_replication_slots
      WHERE slot_name = cutover_slot AND database = current_database() AND plugin = 'pgoutput'
        AND NOT temporary AND NOT two_phase AND invalidation_reason IS NULL
        AND wal_status IN ('reserved', 'extended') AND confirmed_flush_lsn >= cutover_lsn::pg_lsn
    ) THEN
      RAISE EXCEPTION 'The parity producer and the slot must cover the verified closing WAL position';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_proc WHERE oid IN (legacy_recorder, legacy_projected_recorder) AND (proowner <> owner_id OR prosecdef)
    ) OR EXISTS (
      SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgfoid IN (legacy_recorder, legacy_projected_recorder) AND
        (t.tgisinternal OR t.tgconstraint <> 0
           OR (t.tgfoid = legacy_recorder AND t.tgnargs <> 0)
           OR (t.tgfoid = legacy_projected_recorder AND t.tgnargs = 0)
           OR t.tgtype::int & 1 = 0 OR t.tgtype::int & (2 | 64) <> 0 OR c.relowner <> owner_id)
    ) THEN
      RAISE EXCEPTION 'The old recorder must be an owner-installed invoker on ordinary AFTER row triggers';
    END IF;

    -- Take the source locks before the old log lock. A writer that already
    -- holds a source lock can otherwise deadlock waiting for its legacy insert.
    FOR source_table IN
      SELECT DISTINCT c.oid AS oid, n.nspname, c.relname
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE t.tgfoid IN (legacy_recorder, legacy_projected_recorder) ORDER BY n.nspname, c.relname
    LOOP
      EXECUTE format('LOCK TABLE %I.%I IN SHARE ROW EXCLUSIVE MODE', source_table.nspname, source_table.relname);
    END LOOP;
    LOCK TABLE public.row_changes IN ACCESS EXCLUSIVE MODE;

    SELECT pg_get_expr(d.adbin, d.adrelid) INTO old_clock
    FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = legacy_log AND a.attname = 'at';
    IF old_clock IS NULL OR old_clock NOT IN ('clock_timestamp()', 'now()', 'CURRENT_TIMESTAMP', 'transaction_timestamp()') THEN
      RAISE EXCEPTION 'The legacy recorder uses an unrecognized event timestamp default';
    END IF;

    legacy_sequence := pg_get_serial_sequence('public.row_changes', 'position')::regclass;
    IF legacy_sequence IS NULL THEN
      SELECT c.oid INTO STRICT legacy_sequence
      FROM pg_attrdef a JOIN pg_attribute field ON field.attrelid = a.adrelid AND field.attnum = a.adnum
      JOIN pg_depend d ON d.objid = a.oid AND d.classid = 'pg_attrdef'::regclass AND d.refclassid = 'pg_class'::regclass
      JOIN pg_class c ON c.oid = d.refobjid AND c.relkind = 'S'
      WHERE a.adrelid = legacy_log AND field.attname = 'position';
    END IF;
    SELECT * INTO STRICT old_sequence FROM pg_sequence WHERE seqrelid = legacy_sequence;
    IF old_sequence.seqtypid <> 'bigint'::regtype OR old_sequence.seqincrement <> 1
      OR old_sequence.seqcache <> 1 OR old_sequence.seqcycle THEN
      RAISE EXCEPTION 'The legacy row position must use an ascending noncycling bigint sequence without cached gaps';
    END IF;
    EXECUTE format('SELECT last_value, is_called FROM %s', legacy_sequence) INTO sequence_value, sequence_called;
    SELECT max(position) INTO highest_note FROM public.row_changes;
    SELECT jsonb_build_object('txid', txid::text, 'position', position::text) INTO legacy_through
    FROM public.row_changes ORDER BY txid DESC, position DESC LIMIT 1;
    IF highest_note IS NOT NULL AND highest_note >= sequence_value THEN
      sequence_value := highest_note;
      sequence_called := true;
    END IF;
    IF sequence_value >= old_sequence.seqmax THEN
      RAISE EXCEPTION 'The row position sequence has no space beyond the highest existing change';
    END IF;
  ELSIF legacy_recorder IS NOT NULL OR legacy_projected_recorder IS NOT NULL THEN
    RAISE EXCEPTION 'The old recorder remains without its change log';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'row_change_messages') THEN
    CREATE PUBLICATION row_change_messages;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'watcher_parity' AND nspowner <> owner_id
  ) THEN
    RAISE EXCEPTION 'The logical message schema belongs to another role';
  END IF;
  CREATE SCHEMA IF NOT EXISTS watcher_parity;
  REVOKE ALL ON SCHEMA watcher_parity FROM PUBLIC;

  IF legacy_log IS NULL THEN
    -- A rerun preserves the timestamp chosen on migration. A fresh database
    -- has neither the sequence nor the function and uses its setup default.
    IF to_regclass('watcher_parity.row_change_position') IS NOT NULL
      AND to_regprocedure('watcher_parity.emit_source_row_change()') IS NOT NULL THEN
      RETURN;
    END IF;
    CREATE SEQUENCE watcher_parity.row_change_position AS bigint;
  ELSE
    EXECUTE format(
      'CREATE SEQUENCE watcher_parity.row_change_position AS bigint MINVALUE %s MAXVALUE %s START WITH %s',
      old_sequence.seqmin, old_sequence.seqmax, old_sequence.seqstart);
    PERFORM setval('watcher_parity.row_change_position', sequence_value, sequence_called);
  END IF;
  REVOKE ALL ON SEQUENCE watcher_parity.row_change_position FROM PUBLIC;

  IF jsonb_typeof(scoped_emitters) <> 'array' THEN
    RAISE EXCEPTION 'Scoped emitter rights must be an array of role, relation and operation';
  END IF;
  FOR scoped IN SELECT * FROM jsonb_to_recordset(scoped_emitters) AS r(actor name, source regclass, operation text)
  LOOP
    IF scoped.actor IS NULL OR scoped.source IS NULL OR scoped.operation IS NULL
       OR scoped.operation NOT IN ('INSERT','UPDATE','DELETE')
       OR NOT EXISTS (
         SELECT 1 FROM pg_roles r JOIN pg_class c ON c.oid = scoped.source
         WHERE r.rolname = scoped.actor AND r.rolcanlogin
           AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolreplication)
           AND c.relowner = owner_id AND c.relkind IN ('r','p')
       ) OR (legacy_log IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM pg_trigger t WHERE t.tgrelid = scoped.source AND t.tgfoid IN (legacy_recorder, legacy_projected_recorder)
           AND t.tgtype::int & CASE scoped.operation WHEN 'INSERT' THEN 4 WHEN 'DELETE' THEN 8 ELSE 16 END <> 0
       )) THEN
      RAISE EXCEPTION 'A scoped emitter must name an existing restricted login, owner relation and tracked operation';
    END IF;
  END LOOP;

  CREATE FUNCTION watcher_parity.write_source_change(
    change_at timestamptz, changed_by name, place name, operation text, old_row jsonb, new_row jsonb
  ) RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $write$
  DECLARE
    payload jsonb := pg_catalog.jsonb_build_object(
      'where', current_database(), 'txid', pg_current_xact_id()::text,
      'position', nextval('watcher_parity.row_change_position')::text,
      'place', place,
      'change', CASE operation WHEN 'INSERT' THEN 'added' WHEN 'UPDATE' THEN 'changed' WHEN 'DELETE' THEN 'removed' END,
      'at', change_at, 'before', old_row, 'after', new_row, 'changed_by', changed_by
    );
  BEGIN
    IF to_regprocedure('public.change_write_tag()') IS NOT NULL THEN
      payload := payload || jsonb_strip_nulls(jsonb_build_object('write_tag', public.change_write_tag()));
    END IF;
    IF to_regprocedure('change_event_payloads.keep(jsonb)') IS NOT NULL THEN
      PERFORM change_event_payloads.keep(payload);
    END IF;
    IF to_regprocedure('change_event_activity.observe(timestamptz)') IS NOT NULL THEN
      PERFORM change_event_activity.observe(change_at);
    END IF;
    PERFORM pg_catalog.pg_logical_emit_message(true, 'row-change.v1', payload::text);
  END;
  $write$;
  REVOKE EXECUTE ON FUNCTION watcher_parity.write_source_change(timestamptz,name,name,text,jsonb,jsonb) FROM PUBLIC;

  IF jsonb_typeof(attribution_sources) <> 'array' THEN
    RAISE EXCEPTION 'Give the owner-approved source attribution relations as an array';
  END IF;
  CREATE FUNCTION watcher_parity.stamp_source_actor() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $stamp$
  BEGIN
    IF TG_LEVEL <> 'ROW' OR TG_WHEN <> 'BEFORE' OR TG_OP NOT IN ('INSERT', 'UPDATE') THEN
      RAISE EXCEPTION 'The source actor stamp only handles BEFORE writes';
    END IF;
    NEW.changed_by := CURRENT_USER::text;
    RETURN NEW;
  END;
  $stamp$;
  REVOKE EXECUTE ON FUNCTION watcher_parity.stamp_source_actor() FROM PUBLIC;

  -- Add attribution only where the owner has elected to do so. Existing
  -- attribution columns keep their own defaults, writes, ACLs and payload.
  -- A new column starts unknown on old rows and is private to owner readers.
  FOR attribution_source IN SELECT DISTINCT source::regclass FROM jsonb_array_elements_text(attribution_sources) AS source
  LOOP
    SELECT c.relowner, c.relkind, c.relispartition
    INTO STRICT source_table
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = attribution_source;
    IF source_table.relowner <> owner_id OR source_table.relkind <> 'r' OR source_table.relispartition
       OR (legacy_log IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM pg_trigger t WHERE t.tgrelid = attribution_source AND t.tgfoid IN (legacy_recorder, legacy_projected_recorder)
       )) THEN
      RAISE EXCEPTION 'Attribution requires a tracked owner table: %', attribution_source;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_attribute
      WHERE attrelid = attribution_source AND attname = 'changed_by' AND NOT attisdropped) THEN
      CONTINUE;
    END IF;
    -- Use the ALTER TABLE lock for the whole ACL check and metadata change.
    EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', attribution_source);
    IF EXISTS (
      SELECT 1 FROM pg_class c
      CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', owner_id))) acl
      WHERE c.oid = attribution_source AND acl.privilege_type = 'SELECT'
        AND CASE WHEN acl.grantee = 0 THEN true ELSE NOT pg_has_role(acl.grantee, owner_id, 'SET') END
    ) THEN
      RAISE EXCEPTION 'Attribution would expose a new column to an independent whole-table reader: %', attribution_source;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_trigger t WHERE t.tgrelid = attribution_source
        AND t.tgtype::int & 2 <> 0 AND t.tgtype::int & (4 | 16) <> 0 AND t.tgname >= stamp_name
    ) THEN
      RAISE EXCEPTION 'The actor stamp must follow the existing BEFORE writers on %', attribution_source;
    END IF;
    EXECUTE format('ALTER TABLE %s ADD COLUMN changed_by text', attribution_source);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION watcher_parity.stamp_source_actor()',
      stamp_name, attribution_source
    );
    attributed_sources := array_append(attributed_sources, attribution_source::oid);
  END LOOP;

  -- Restricted roles cannot mint raw messages or alter a role's identity with
  -- an arbitrary session setting. The invoker passes its own actor and row
  -- directly. The helper runs only inside a source trigger, on the installed
  -- role/relation/operation scope, and fails closed if the role could install
  -- its own trigger or function. No shared session state carries the actor.
  EXECUTE format($make_scoped$
    CREATE FUNCTION watcher_parity.write_scoped_change(
      change_at timestamptz, writer name, relation regclass, change_op text, old_row jsonb, new_row jsonb
    ) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $scoped$
    DECLARE
      permitted constant jsonb := %L::jsonb;
      source_name name;
    BEGIN
      IF pg_trigger_depth() < 1 OR (session_user <> writer AND NOT (
           pg_has_role(session_user, writer, 'SET') AND pg_has_role(session_user,
             (SELECT datdba FROM pg_database WHERE datname = current_database()), 'USAGE')
         )) OR NOT EXISTS (
           SELECT 1 FROM jsonb_to_recordset(permitted) AS r(actor name, source regclass, operation text)
           WHERE r.actor = writer AND r.source = relation AND r.operation = change_op
         ) OR NOT EXISTS (
           SELECT 1 FROM pg_roles r
           WHERE r.rolname = writer AND r.rolcanlogin
             AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolreplication)
         ) OR has_database_privilege(writer, current_database(), 'CREATE,TEMPORARY')
         OR EXISTS (SELECT 1 FROM pg_namespace n WHERE has_schema_privilege(writer, n.oid, 'CREATE'))
         OR EXISTS (
           SELECT 1 FROM pg_class c WHERE c.relkind IN ('r','p','v','f')
             AND has_table_privilege(writer, c.oid, 'TRIGGER')
         ) THEN
        RAISE EXCEPTION 'The scoped row writer cannot emit this trigger change';
      END IF;
      SELECT relname INTO STRICT source_name FROM pg_class WHERE oid = relation;
      PERFORM watcher_parity.write_source_change(change_at, writer, source_name, change_op, old_row, new_row);
    END;
    $scoped$
  $make_scoped$, scoped_emitters);
  REVOKE EXECUTE ON FUNCTION watcher_parity.write_scoped_change(timestamptz,name,regclass,text,jsonb,jsonb) FROM PUBLIC;

  -- Invoke as the source writer to preserve the exact effective actor across
  -- SET ROLE and SECURITY DEFINER writes.
  EXECUTE format($create_emitter$
    CREATE FUNCTION watcher_parity.emit_source_row_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $emit$
    DECLARE
      change_at timestamptz := %s;
      changed_by name := CURRENT_USER;
      old_row jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
      new_row jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
      columns text[];
    BEGIN
      IF TG_LEVEL <> 'ROW' OR TG_WHEN <> 'AFTER' OR TG_OP NOT IN ('INSERT','UPDATE','DELETE') THEN
        RAISE EXCEPTION 'The WAL producer only handles AFTER row changes';
      END IF;
      IF TG_NARGS = 1 AND TG_ARGV[0] = 'hide-added-attribution' THEN
        old_row := old_row - 'changed_by';
        new_row := new_row - 'changed_by';
      ELSIF TG_NARGS > 1 AND TG_ARGV[0] = 'project-columns' THEN
        columns := TG_ARGV[1:];
        IF old_row IS NOT NULL THEN
          SELECT jsonb_object_agg(column_name, old_row -> column_name) INTO old_row FROM unnest(columns) AS column_name;
        END IF;
        IF new_row IS NOT NULL THEN
          SELECT jsonb_object_agg(column_name, new_row -> column_name) INTO new_row FROM unnest(columns) AS column_name;
        END IF;
      ELSIF TG_NARGS <> 0 THEN
        RAISE EXCEPTION 'The WAL producer does not recognize these trigger arguments';
      END IF;
      IF has_function_privilege('watcher_parity.write_source_change(timestamptz,name,name,text,jsonb,jsonb)', 'EXECUTE') THEN
        PERFORM watcher_parity.write_source_change(change_at, changed_by, TG_TABLE_NAME, TG_OP, old_row, new_row);
      ELSE
        PERFORM watcher_parity.write_scoped_change(change_at, changed_by, TG_RELID::regclass, TG_OP, old_row, new_row);
      END IF;
      RETURN NULL;
    END;
    $emit$
  $create_emitter$, old_clock);
  REVOKE EXECUTE ON FUNCTION watcher_parity.emit_source_row_change() FROM PUBLIC;

  FOR scoped IN SELECT DISTINCT actor FROM jsonb_to_recordset(scoped_emitters) AS r(actor name)
  LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA watcher_parity TO %I', scoped.actor);
    EXECUTE format('GRANT EXECUTE ON FUNCTION watcher_parity.write_scoped_change(timestamptz,name,regclass,text,jsonb,jsonb) TO %I', scoped.actor);
  END LOOP;

  IF legacy_log IS NULL THEN
    RETURN;
  END IF;

  FOR source_trigger IN
    SELECT t.tgname, t.tgenabled, n.nspname, c.relname, t.tgrelid, t.tgfoid, pg_get_triggerdef(t.oid, false) AS ddl
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE t.tgfoid IN (legacy_recorder, legacy_projected_recorder) AND t.tgparentid = 0
    ORDER BY n.nspname, c.relname, t.tgname
  LOOP
    definition := source_trigger.ddl;
    IF source_trigger.tgfoid = legacy_projected_recorder THEN
      -- Preserve PostgreSQL's quoted argument list as it appears in the
      -- original trigger. The selected image may be needed to fit a fact.
      projected_arguments := regexp_match(definition, ' EXECUTE FUNCTION public[.]record_row_change_of_columns[(](.+)[)]$');
      IF projected_arguments IS NULL THEN
        RAISE EXCEPTION 'Cannot preserve the column arguments for %', source_trigger.tgname;
      END IF;
      old_call := ' EXECUTE FUNCTION public.record_row_change_of_columns(' || projected_arguments[1] || ')';
      new_call := ' EXECUTE FUNCTION watcher_parity.emit_source_row_change(''project-columns'', ' || projected_arguments[1] || ')';
    ELSE
      old_call := ' EXECUTE FUNCTION public.record_row_change()';
      new_call := CASE WHEN source_trigger.tgrelid = ANY (attributed_sources)
        THEN ' EXECUTE FUNCTION watcher_parity.emit_source_row_change(''hide-added-attribution'')'
        ELSE ' EXECUTE FUNCTION watcher_parity.emit_source_row_change()'
      END;
    END IF;
    IF left(definition, length('CREATE TRIGGER ')) <> 'CREATE TRIGGER '
      OR right(definition, length(old_call)) <> old_call THEN
      RAISE EXCEPTION 'Cannot preserve the trigger definition for %', source_trigger.tgname;
    END IF;
    EXECUTE 'CREATE OR REPLACE TRIGGER '
      || substr(definition, length('CREATE TRIGGER ') + 1,
                length(definition) - length('CREATE TRIGGER ') - length(old_call))
      || new_call;
    IF source_trigger.tgenabled <> 'O' THEN
      EXECUTE format('ALTER TABLE %I.%I %s TRIGGER %I',
        source_trigger.nspname, source_trigger.relname,
        CASE source_trigger.tgenabled WHEN 'D' THEN 'DISABLE' WHEN 'R' THEN 'ENABLE REPLICA' WHEN 'A' THEN 'ENABLE ALWAYS' END,
        source_trigger.tgname);
    END IF;
  END LOOP;

  -- The legacy reader can finish its kept frontier, but the closed log can no
  -- longer make facts on either path. Pause the old prune schedule beforehand.
  CREATE FUNCTION watcher_parity.refuse_closed_log_write() RETURNS trigger
  LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $closed$
  BEGIN
    RAISE EXCEPTION 'The old row-change log is closed for cutover';
  END;
  $closed$;
  REVOKE EXECUTE ON FUNCTION watcher_parity.refuse_closed_log_write() FROM PUBLIC;
  CREATE TRIGGER closed_for_wal_cutover
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.row_changes
    FOR EACH STATEMENT EXECUTE FUNCTION watcher_parity.refuse_closed_log_write();
  ALTER TABLE public.row_changes ENABLE ALWAYS TRIGGER closed_for_wal_cutover;

  -- No source writer can commit between replacing the legacy triggers and
  -- this marker. The same logical session must acknowledge the committed
  -- phase before it delivers any later source fact.
  marker_lsn := pg_logical_emit_message(true, 'row-change.cutover.v1',
    jsonb_build_object('where', current_database(), 'capture', cutover_capture)::text);
  phase := jsonb_build_object('capture', cutover_capture, 'slot', cutover_slot, 'marker_lsn', marker_lsn::text,
    'legacy_through', legacy_through, 'legacy_sequence', legacy_sequence::text,
    'attributed_sources', to_jsonb(attributed_sources::regclass[]));
  EXECUTE format('CREATE FUNCTION watcher_parity.row_change_cutover() RETURNS jsonb LANGUAGE sql IMMUTABLE RETURN %L::jsonb', phase);
  REVOKE EXECUTE ON FUNCTION watcher_parity.row_change_cutover() FROM PUBLIC;
END;
$wal_only$;
