-- The pursuit retains only exact event digests, never the watched row images.
CREATE SCHEMA IF NOT EXISTS watcher_parity;
REVOKE ALL ON SCHEMA watcher_parity FROM PUBLIC;

CREATE TABLE IF NOT EXISTS watcher_parity.captures (
  id text PRIMARY KEY,
  source text NOT NULL,
  old_run text NOT NULL,
  shadow_run text NOT NULL CHECK (shadow_run <> old_run),
  revision bigint NOT NULL DEFAULT 0,
  cursors jsonb NOT NULL,
  opened_at timestamptz NOT NULL,
  open_key text NOT NULL CHECK (open_key ~ ':[1-9][0-9]*:[1-9][0-9]*$'),
  closed_at timestamptz,
  close_key text CHECK (close_key ~ ':[1-9][0-9]*:[1-9][0-9]*$'),
  old_through_byte bigint,
  shadow_through_byte bigint,
  -- Owner readback after the closing marker, kept with the comparison.
  old_complete boolean,
  old_horizon xid8,
  boundary_xmax xid8,
  close_lsn pg_lsn,
  shadow_flush_lsn pg_lsn,
  source_count bigint,
  old_observed bigint NOT NULL DEFAULT 0,
  shadow_observed bigint NOT NULL DEFAULT 0,
  failure text,
  verdict text NOT NULL DEFAULT 'collecting' CHECK (verdict IN ('collecting', 'sealed')),
  CHECK (closed_at IS NULL OR (
    num_nonnulls(close_key, old_through_byte, shadow_through_byte, old_horizon, boundary_xmax, close_lsn, shadow_flush_lsn, source_count) = 8
    AND split_part(close_key, ':', -1)::bigint > split_part(open_key, ':', -1)::bigint
    AND old_through_byte >= 0 AND shadow_through_byte >= 0 AND source_count >= 2
    AND old_complete IS TRUE AND old_horizon >= boundary_xmax AND shadow_flush_lsn >= close_lsn
  ))
);

CREATE TABLE IF NOT EXISTS watcher_parity.receipts (
  capture text NOT NULL REFERENCES watcher_parity.captures(id) ON DELETE CASCADE,
  side text NOT NULL CHECK (side IN ('old', 'shadow')),
  event_key text NOT NULL,
  position bigint NOT NULL CHECK (position > 0),
  event_id text NOT NULL CHECK (right(event_id, length(event_key) + 1) = '@' || event_key),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  outcome text NOT NULL CHECK (outcome IN ('accepted', 'filtered')),
  observations bigint NOT NULL CHECK (observations > 0),
  conflict boolean NOT NULL,
  PRIMARY KEY (capture, side, event_key),
  CHECK (split_part(event_key, ':', -1)::bigint = position)
);
CREATE INDEX IF NOT EXISTS watcher_parity_receipt_position ON watcher_parity.receipts(capture, position);

CREATE OR REPLACE FUNCTION watcher_parity.keep_page(
  capture_id text, expected_revision bigint, next_cursors jsonb, page jsonb, gap text
) RETURNS boolean
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  UPDATE watcher_parity.captures c
  SET revision = c.revision + 1, cursors = next_cursors, failure = gap,
      old_observed = c.old_observed + (SELECT count(*) FROM jsonb_array_elements(page) j WHERE j->>'side' = 'old'),
      shadow_observed = c.shadow_observed + (SELECT count(*) FROM jsonb_array_elements(page) j WHERE j->>'side' = 'shadow')
  WHERE c.id = capture_id AND c.revision = expected_revision AND c.failure IS NULL AND c.verdict = 'collecting'
    AND (next_cursors #>> '{old,after}')::bigint >= (c.cursors #>> '{old,after}')::bigint
    AND (next_cursors #>> '{shadow,after}')::bigint >= (c.cursors #>> '{shadow,after}')::bigint
    AND jsonb_typeof(next_cursors #> '{old,tail}') = 'string'
    AND jsonb_typeof(next_cursors #> '{shadow,tail}') = 'string';
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  INSERT INTO watcher_parity.receipts AS kept
      (capture, side, event_key, position, event_id, digest, outcome, observations, conflict)
    SELECT capture_id, side, event_key, min(position), min(event_id), min(digest), min(outcome), count(*),
           count(DISTINCT (position, event_id, digest, outcome)) > 1
    FROM jsonb_to_recordset(page) AS r(side text, event_key text, position bigint, event_id text, digest text, outcome text)
    GROUP BY side, event_key
    ON CONFLICT (capture, side, event_key) DO UPDATE
    SET observations = kept.observations + excluded.observations,
        conflict = kept.conflict OR excluded.conflict OR (
          (kept.position, kept.event_id, kept.digest, kept.outcome)
          IS DISTINCT FROM (excluded.position, excluded.event_id, excluded.digest, excluded.outcome));
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION watcher_parity.report(capture_id text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
WITH capture AS MATERIALIZED (
  SELECT c.*, coalesce(
    c.failure IS NULL AND c.closed_at >= c.opened_at + interval '24 hours'
    AND (c.cursors #>> '{old,after}')::bigint >= c.old_through_byte
    AND (c.cursors #>> '{shadow,after}')::bigint >= c.shadow_through_byte, false) AS drained
  FROM watcher_parity.captures c WHERE c.id = capture_id
), in_window AS MATERIALIZED (
  SELECT r.* FROM capture c JOIN watcher_parity.receipts r ON r.capture = c.id
  WHERE c.drained AND r.position BETWEEN split_part(c.open_key, ':', -1)::bigint AND split_part(c.close_key, ':', -1)::bigint
), paired AS (
  SELECT coalesce(o.event_key, s.event_key) AS event_key,
    o.event_key IS NOT NULL AS old_seen, s.event_key IS NOT NULL AS shadow_seen,
    o.outcome AS old_outcome, s.outcome AS shadow_outcome,
    o.observations AS old_observations, s.observations AS shadow_observations,
    coalesce(o.conflict, false) OR coalesce(s.conflict, false)
      OR (o.event_key IS NOT NULL AND s.event_key IS NOT NULL
           AND (o.event_id, o.digest, o.outcome) IS DISTINCT FROM (s.event_id, s.digest, s.outcome)) AS disagreed
  FROM (SELECT * FROM in_window WHERE side = 'old') o
  FULL JOIN (SELECT * FROM in_window WHERE side = 'shadow') s USING (event_key)
), counts AS (
  SELECT count(*) FILTER (WHERE old_seen) AS old_keys, count(*) FILTER (WHERE shadow_seen) AS shadow_keys,
    count(*) FILTER (WHERE old_outcome = 'accepted') AS old_accepted,
    count(*) FILTER (WHERE shadow_outcome = 'accepted') AS shadow_accepted,
    count(*) FILTER (WHERE old_outcome = 'filtered') AS old_filtered,
    count(*) FILTER (WHERE shadow_outcome = 'filtered') AS shadow_filtered,
    count(*) FILTER (WHERE NOT shadow_seen) AS missing_from_shadow,
    count(*) FILTER (WHERE NOT old_seen) AS missing_from_old,
    count(*) FILTER (WHERE disagreed) AS disagreement,
    coalesce(sum(old_observations - 1), 0) AS old_redeliveries,
    coalesce(sum(shadow_observations - 1), 0) AS shadow_redeliveries,
    bool_or(old_seen AND shadow_seen AND NOT disagreed AND event_key = (SELECT open_key FROM capture)) AS opening_seen,
    bool_or(old_seen AND shadow_seen AND NOT disagreed AND event_key = (SELECT close_key FROM capture)) AS closing_seen
  FROM paired
)
SELECT jsonb_build_object(
  'capture', c.id, 'source', c.source, 'opened_at', c.opened_at, 'closed_at', c.closed_at,
  'old_captured', c.old_observed, 'shadow_captured', c.shadow_observed,
  'old_after', c.cursors #> '{old,after}', 'shadow_after', c.cursors #> '{shadow,after}', 'failure', c.failure,
  'status', CASE WHEN c.failure IS NOT NULL THEN 'capture-incomplete'
    WHEN NOT c.drained THEN 'collecting'
    WHEN t.opening_seen IS NOT TRUE OR t.closing_seen IS NOT TRUE THEN 'missing-boundary'
    WHEN t.missing_from_old + t.missing_from_shadow + t.disagreement > 0
         OR t.old_keys <> c.source_count OR t.shadow_keys <> c.source_count THEN 'different'
    WHEN t.old_redeliveries + t.shadow_redeliveries > 0 THEN 'redelivered'
    ELSE 'matched' END,
  'window', CASE WHEN c.drained THEN to_jsonb(t) || jsonb_build_object('source_count', c.source_count) ELSE NULL END)
FROM capture c CROSS JOIN counts t;
$$;

-- The pursuit can seal a matched capture before switching or retiring anything.
-- Locking here makes the readback and fence against later collector CAS writes one act.
CREATE OR REPLACE FUNCTION watcher_parity.seal(capture_id text) RETURNS jsonb
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
DECLARE evidence jsonb;
BEGIN
  PERFORM 1 FROM watcher_parity.captures WHERE id = capture_id FOR UPDATE;
  evidence := watcher_parity.report(capture_id);
  IF (evidence->>'status') IS DISTINCT FROM 'matched' THEN
    RAISE EXCEPTION 'The watcher comparison is not matched';
  END IF;
  UPDATE watcher_parity.captures SET verdict = 'sealed', revision = revision + 1
    WHERE id = capture_id AND verdict = 'collecting';
  RETURN evidence;
END;
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA watcher_parity FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA watcher_parity FROM PUBLIC;
