-- tools/keep-a-postgres-database-on-a-computer/read-data/upsert-a-table-from-staging.sql
--
-- Writes one table's rows, read from the old database into a staging table, into the same table of a copy by primary key,
-- and never removes a row of the copy (scripts/refresh-changed-tables.sh fills and runs it once per table; Dec 1 2026: a copy
-- that deleted every row it was not handed wiped 115 customer comments and 279 changelog rows, so a copy only adds and
-- updates). A key the copy lacks is added; a key it has takes the staging row's values, and only when they differ (rows
-- compared as text, so a json column, which has no = operator, compares too); a key only the copy has stays as it is.
-- Generated columns are left to the copy to compute. Each sequence the table owns (a serial or identity column) is set
-- forward to the old database's value when that is higher, never back. A table with no primary key is refused by name before
-- anything is written. It runs inside the caller's transaction and commits nothing itself; it prints one notice, the count of
-- rows written, and no row value.
--
-- psql variables:
--   target         the table, schema.table
--   staging        a table with the target's columns by name, filled with the old database's rows
--   old_sequences  a table (name text, value bigint) of the old database's sequences, name as schema.sequence
SET LOCAL refresh.target = :'target';
SET LOCAL refresh.staging = :'staging';
SET LOCAL refresh.old_sequences = :'old_sequences';
DO $upsert$
DECLARE
  target regclass := current_setting('refresh.target')::regclass;
  staging regclass := current_setting('refresh.staging')::regclass;
  old_sequences regclass := current_setting('refresh.old_sequences')::regclass;
  keys text;
  columns text;
  updates text;
  written bigint;
  owned record;
  old_value bigint;
BEGIN
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY array_position(i.indkey, a.attnum)) INTO keys
    FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
    WHERE i.indrelid = target AND i.indisprimary;
  IF keys IS NULL THEN
    RAISE EXCEPTION '% has no primary key: refused, no row written', target;
  END IF;

  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum),
         string_agg(format('%1$I = excluded.%1$I', a.attname), ', ' ORDER BY a.attnum) FILTER (WHERE NOT k.is_key)
    INTO columns, updates
    FROM pg_attribute a
    CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM pg_index i
      WHERE i.indrelid = target AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS is_key) k
    WHERE a.attrelid = target AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '';

  -- OVERRIDING SYSTEM VALUE: an identity column takes the old database's value, as every other column does.
  EXECUTE format('INSERT INTO %s AS t (%s) OVERRIDING SYSTEM VALUE SELECT %s FROM %s ON CONFLICT (%s) DO %s',
    target, columns, columns, staging, keys,
    coalesce('UPDATE SET ' || updates || ' WHERE (t.*)::text IS DISTINCT FROM (excluded.*)::text', 'NOTHING'));
  GET DIAGNOSTICS written = ROW_COUNT;

  FOR owned IN
    SELECT s.oid::regclass AS sequence, n.nspname || '.' || s.relname AS name
      FROM pg_depend d
      JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
      JOIN pg_namespace n ON n.oid = s.relnamespace
      WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.refobjid = target
        AND d.deptype IN ('a', 'i')
  LOOP
    EXECUTE format('SELECT max(value) FROM %s WHERE name = $1', old_sequences) INTO old_value USING owned.name;
    IF old_value > coalesce(pg_sequence_last_value(owned.sequence), old_value - 1) THEN
      PERFORM setval(owned.sequence, old_value, true);
    END IF;
  END LOOP;

  RAISE NOTICE '%: % rows written, none removed', target, written;
END
$upsert$;
