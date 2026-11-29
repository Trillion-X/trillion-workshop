-- Optional rolling count for an audit that needs the number of source changes.
-- Only counts are kept, in complete seconds, for at most two days of activity.
DO $owner$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_database
    WHERE datname = current_database() AND pg_catalog.pg_get_userbyid(datdba) = current_user
  ) OR EXISTS (
    SELECT FROM pg_catalog.pg_namespace
    WHERE nspname = 'change_event_activity' AND pg_catalog.pg_get_userbyid(nspowner) <> current_user
  ) THEN
    RAISE EXCEPTION 'Install the activity count as this pursuit database owner';
  END IF;
END;
$owner$;

CREATE SCHEMA IF NOT EXISTS change_event_activity;
REVOKE ALL ON SCHEMA change_event_activity FROM PUBLIC;

CREATE TABLE IF NOT EXISTS change_event_activity.per_second (
  second timestamptz NOT NULL,
  shard smallint NOT NULL,
  changes bigint NOT NULL,
  PRIMARY KEY (second, shard)
);
REVOKE ALL ON change_event_activity.per_second FROM PUBLIC;

CREATE OR REPLACE FUNCTION change_event_activity.observe(changed_at timestamptz)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $observe$
DECLARE
  bucket timestamptz := date_trunc('second', changed_at);
  cutoff timestamptz := date_trunc('second', clock_timestamp()) - interval '48 hours';
  first_in_bucket boolean;
BEGIN
  IF bucket IS NULL OR NOT isfinite(bucket) OR bucket < cutoff THEN
    RETURN;
  END IF;
  -- Writes from the same transaction take one row lock. Different transactions
  -- in a busy second are spread over sixteen rows.
  INSERT INTO change_event_activity.per_second AS tally VALUES (
    bucket, (pg_current_xact_id()::text::numeric % 16)::smallint, 1
  )
  ON CONFLICT (second, shard) DO UPDATE SET changes = tally.changes + 1
  RETURNING old.second IS NULL INTO first_in_bucket;
  IF first_in_bucket THEN
    DELETE FROM change_event_activity.per_second WHERE second < cutoff;
  END IF;
END;
$observe$;
REVOKE EXECUTE ON FUNCTION change_event_activity.observe(timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION change_event_activity.count_day(reference timestamptz DEFAULT statement_timestamp())
RETURNS TABLE (changes bigint, counted_at timestamptz)
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $count$
  SELECT coalesce(sum(tally.changes), 0)::bigint, bounds.ends_at
  FROM (SELECT date_trunc('second', reference) AS ends_at) AS bounds
  LEFT JOIN change_event_activity.per_second AS tally
    ON tally.second >= bounds.ends_at - interval '24 hours' AND tally.second < bounds.ends_at
  GROUP BY bounds.ends_at
$count$;
REVOKE EXECUTE ON FUNCTION change_event_activity.count_day(timestamptz) FROM PUBLIC;
