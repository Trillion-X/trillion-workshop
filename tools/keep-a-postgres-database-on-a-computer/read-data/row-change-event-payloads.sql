-- Optional event fields for workflows that need more than the delivered fact can carry.
-- Install as the pursuit owner and declare the source relations and fields before cutover.
DO $owner$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_database
    WHERE datname = current_database() AND pg_catalog.pg_get_userbyid(datdba) = current_user
  ) OR EXISTS (
    SELECT FROM pg_catalog.pg_namespace
    WHERE nspname = 'change_event_payloads' AND pg_catalog.pg_get_userbyid(nspowner) <> current_user
  ) THEN
    RAISE EXCEPTION 'Install the event payload store as the pursuit database owner';
  END IF;
END;
$owner$;

CREATE SCHEMA IF NOT EXISTS change_event_payloads;
REVOKE ALL ON SCHEMA change_event_payloads FROM PUBLIC;

CREATE TABLE IF NOT EXISTS change_event_payloads.fields (
  place text PRIMARY KEY,
  before_shape jsonb NOT NULL CHECK (jsonb_typeof(before_shape) = 'object'),
  after_shape jsonb NOT NULL CHECK (jsonb_typeof(after_shape) = 'object')
);

CREATE TABLE IF NOT EXISTS change_event_payloads.events (
  txid xid8 NOT NULL,
  position bigint NOT NULL,
  kept_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  event jsonb NOT NULL,
  PRIMARY KEY (txid, position)
);
CREATE INDEX IF NOT EXISTS change_event_payloads_kept_at_idx ON change_event_payloads.events (kept_at);
REVOKE ALL ON change_event_payloads.fields, change_event_payloads.events FROM PUBLIC;

-- A true leaf keeps its value. An object selects only its named descendants.
CREATE OR REPLACE FUNCTION change_event_payloads.project(image jsonb, shape jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp
AS $project$
  SELECT CASE WHEN jsonb_typeof(image) = 'object' THEN coalesce((
    SELECT jsonb_object_agg(field, CASE WHEN pick = 'true'::jsonb THEN image->field
      ELSE change_event_payloads.project(image->field, pick) END)
    FROM jsonb_each(shape) AS wanted(field, pick)
    WHERE image ? field AND (pick = 'true'::jsonb OR jsonb_typeof(pick) = 'object')
  ), '{}'::jsonb) ELSE image END
$project$;
REVOKE EXECUTE ON FUNCTION change_event_payloads.project(jsonb,jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION change_event_payloads.keep(payload jsonb)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $keep$
DECLARE
  wanted change_event_payloads.fields%ROWTYPE;
  projected jsonb;
  source_txid xid8;
  source_position bigint;
BEGIN
  SELECT * INTO wanted FROM change_event_payloads.fields WHERE place = payload->>'place';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF payload->>'where' IS DISTINCT FROM current_database() OR payload->>'change' IS NULL
    OR payload->>'change' NOT IN ('added', 'changed', 'removed') THEN
    RAISE EXCEPTION 'The event payload must belong to this database and have a change kind';
  END IF;

  source_txid := (payload->>'txid')::xid8;
  source_position := (payload->>'position')::bigint;
  SELECT jsonb_build_object(
    'txid', payload->>'txid', 'position', payload->>'position',
    'table_name', payload->>'place', 'at', payload->'at', 'changed_by', payload->'changed_by',
    'op', CASE payload->>'change' WHEN 'added' THEN 'INSERT' WHEN 'changed' THEN 'UPDATE' ELSE 'DELETE' END,
    'before', change_event_payloads.project(payload->'before', wanted.before_shape),
    'after', change_event_payloads.project(payload->'after', wanted.after_shape)
  ) INTO projected;

  INSERT INTO change_event_payloads.events (txid, position, event)
  VALUES (source_txid, source_position, projected)
  ON CONFLICT (txid, position) DO NOTHING;
  IF NOT FOUND AND NOT EXISTS (
    SELECT FROM change_event_payloads.events AS saved
    WHERE saved.txid = source_txid AND saved.position = source_position AND saved.event = projected
  ) THEN
    RAISE EXCEPTION 'The same change key identifies different event payloads';
  END IF;
END;
$keep$;
REVOKE EXECUTE ON FUNCTION change_event_payloads.keep(jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION change_event_payloads.read(event_key text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $read$
  WITH supplied AS (
    SELECT regexp_match(event_key, '^([^:]+):([0-9]{1,20}):([0-9]{1,19})$') AS fields
  ), wanted AS (
    SELECT CASE WHEN fields[2]::numeric <= 18446744073709551615 THEN fields[2]::xid8 END AS txid,
           CASE WHEN fields[3]::numeric <= 9223372036854775807 THEN fields[3]::bigint END AS position
    FROM supplied WHERE fields[1] = current_database()
  )
  SELECT saved.event FROM wanted JOIN change_event_payloads.events AS saved USING (txid, position)
$read$;
REVOKE EXECUTE ON FUNCTION change_event_payloads.read(text) FROM PUBLIC;

-- The owner supplies an explicit inventory of keys still needed by any workflow
-- that can read this source. An empty array confirms there are none.
CREATE OR REPLACE FUNCTION change_event_payloads.prune(protected_keys text[])
RETURNS bigint LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $prune$
DECLARE
  deleted bigint;
BEGIN
  IF protected_keys IS NULL OR EXISTS (
    SELECT FROM unnest(protected_keys) AS pending(key)
    WHERE key IS NULL OR split_part(key, ':', 1) <> current_database()
      OR key !~ '^[^:]+:[0-9]{1,20}:[0-9]{1,19}$'
  ) THEN
    RAISE EXCEPTION 'Supply the verified inventory of this source’s in-flight keys';
  END IF;
  DELETE FROM change_event_payloads.events AS saved
  WHERE kept_at < statement_timestamp() - interval '7 days'
    AND NOT (concat(current_database(), ':', saved.txid, ':', saved.position) = ANY(protected_keys));
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END;
$prune$;
REVOKE EXECUTE ON FUNCTION change_event_payloads.prune(text[]) FROM PUBLIC;
