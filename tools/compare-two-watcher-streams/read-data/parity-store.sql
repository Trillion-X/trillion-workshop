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

-- A fresh durable capture binds each side to a stable checkpoint key. It
-- can be armed before either worker starts and opened after both are ready.
-- Existing captures still require both original sessions and byte frontiers.
ALTER TABLE watcher_parity.captures
  ADD COLUMN IF NOT EXISTS durable_keepers jsonb,
  ALTER COLUMN old_run DROP NOT NULL,
  ALTER COLUMN shadow_run DROP NOT NULL,
  ALTER COLUMN opened_at DROP NOT NULL,
  ALTER COLUMN open_key DROP NOT NULL;
DO $receipt_mode$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'watcher_parity.captures'::regclass
                 AND conname = 'watcher_parity_receipt_mode') THEN
    ALTER TABLE watcher_parity.captures ADD CONSTRAINT watcher_parity_receipt_mode CHECK (
      CASE WHEN durable_keepers IS NULL THEN
        num_nonnulls(old_run, shadow_run, opened_at, open_key) = 4
      ELSE
        coalesce(jsonb_typeof(durable_keepers#>'{old,key}') = 'string'
          AND jsonb_typeof(durable_keepers#>'{shadow,key}') = 'string'
          AND jsonb_typeof(durable_keepers#>'{old,role}') = 'string'
          AND jsonb_typeof(durable_keepers#>'{shadow,role}') = 'string'
          AND durable_keepers#>>'{old,key}' <> ''
          AND durable_keepers#>>'{shadow,key}' <> ''
          AND durable_keepers#>>'{old,role}' <> ''
          AND durable_keepers#>>'{shadow,role}' <> ''
          AND durable_keepers#>>'{old,key}' <> durable_keepers#>>'{shadow,key}', false)
        AND (opened_at IS NULL) = (open_key IS NULL)
        AND (opened_at IS NOT NULL OR closed_at IS NULL)
      END
    );
  END IF;
END;
$receipt_mode$;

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
  WHERE c.id = capture_id AND c.durable_keepers IS NULL
    AND c.revision = expected_revision AND c.failure IS NULL AND c.verdict = 'collecting'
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

-- One database statement moves the versioned checkpoint and the receipt.
-- An old process that lost ownership can no longer append proof. Recovery
-- of a lost reply is a read of the committed checkpoint and exact receipt,
-- never a second observation. A second successful move of a key is counted.
CREATE OR REPLACE FUNCTION watcher_parity.keep_observation(
  tool_name text, keeper text, next_place jsonb, expected_version bigint,
  computer text, worker text, receipt jsonb
) RETURNS TABLE(version text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  capture watcher_parity.captures%ROWTYPE;
  side_name text := receipt->>'side';
  event_key text := receipt->>'key';
  event_position bigint;
  advanced bigint;
BEGIN
  SELECT c.* INTO STRICT capture FROM watcher_parity.captures c
    WHERE c.id = receipt->>'capture' FOR UPDATE;
  IF tool_name <> 'tool:notice-when-something-shows-up'
      OR side_name IS NULL OR side_name NOT IN ('old', 'shadow')
      OR capture.durable_keepers#>>ARRAY[side_name, 'key'] IS DISTINCT FROM keeper
      OR capture.durable_keepers#>>ARRAY[side_name, 'role'] IS DISTINCT FROM session_user::text
      OR capture.failure IS NOT NULL
      OR capture.source IS DISTINCT FROM receipt->>'source'
      OR capture.source IS DISTINCT FROM next_place#>>'{payload,where}'
      OR event_key IS DISTINCT FROM next_place#>>'{payload,key}'
      OR receipt IS DISTINCT FROM next_place->'parity_receipt'
      OR event_key IS NULL OR event_key !~ ':[1-9][0-9]*:[1-9][0-9]*$'
      OR left(event_key, length(current_database()) + 1) <> current_database() || ':' THEN
    RAISE EXCEPTION 'This observation does not belong to the durable comparison and checkpoint';
  END IF;
  event_position := split_part(event_key, ':', -1)::bigint;
  IF (side_name = 'old' AND (
        (next_place#>>'{state,after,txid}', next_place#>>'{state,after,position}')
          IS DISTINCT FROM (split_part(event_key, ':', -2), event_position::text)
        OR next_place#>>'{state,parity_capture}' IS DISTINCT FROM capture.id))
      OR (side_name = 'shadow' AND (
        next_place#>>'{state,logical_replication,pending,key}' IS DISTINCT FROM event_key
        OR next_place#>>'{state,logical_replication,cutover_capture}' IS DISTINCT FROM capture.id)) THEN
    RAISE EXCEPTION 'The checkpoint does not name the observed source position';
  END IF;

  -- The source may have asynchronous commits as its session default. Do
  -- not allow slot feedback to outrun a proof that is still only in memory.
  PERFORM set_config('synchronous_commit', 'on', true);
  UPDATE public.kept_waiter_places p
  SET place = next_place, version = p.version + 1, kept_at = clock_timestamp(), kept_on = computer
  WHERE p.tool = tool_name AND p.kept_as = keeper AND p.version = expected_version AND p.kept_by_run = worker
  RETURNING p.version INTO advanced;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF capture.open_key IS NOT NULL AND event_position >= split_part(capture.open_key, ':', -1)::bigint
      AND (capture.close_key IS NULL OR event_position <= split_part(capture.close_key, ':', -1)::bigint) THEN
    IF capture.verdict <> 'collecting' THEN
      RAISE EXCEPTION 'An in-window event cannot be observed after this comparison was sealed';
    END IF;
    INSERT INTO watcher_parity.receipts AS kept
      (capture, side, event_key, position, event_id, digest, outcome, observations, conflict)
    VALUES (capture.id, side_name, event_key, event_position, receipt->>'event_id',
            receipt->>'digest', receipt->>'outcome', 1, false)
    ON CONFLICT ON CONSTRAINT receipts_pkey DO UPDATE
      SET observations = kept.observations + 1,
          conflict = kept.conflict OR ((kept.event_id, kept.digest, kept.outcome)
            IS DISTINCT FROM (excluded.event_id, excluded.digest, excluded.outcome));
    UPDATE watcher_parity.captures c SET
      old_observed = c.old_observed + CASE WHEN side_name = 'old' THEN 1 ELSE 0 END,
      shadow_observed = c.shadow_observed + CASE WHEN side_name = 'shadow' THEN 1 ELSE 0 END
    WHERE c.id = capture.id;
  END IF;
  RETURN QUERY SELECT advanced::text;
END;
$$;

-- Open only once both stable places are initialized, while observation
-- writes are fenced by the same capture lock. The marker and its window
-- become visible together. The database owner supplies mark_boundary.
CREATE OR REPLACE FUNCTION watcher_parity.open_durable(capture_id text)
RETURNS TABLE(event_key text, emitted_at timestamptz)
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  capture watcher_parity.captures%ROWTYPE;
  marker record;
BEGIN
  SELECT c.* INTO STRICT capture FROM watcher_parity.captures c
    WHERE c.id = capture_id AND c.durable_keepers IS NOT NULL
      AND c.failure IS NULL AND c.verdict = 'collecting' FOR UPDATE;
  IF capture.open_key IS NOT NULL THEN
    RETURN QUERY SELECT capture.open_key, capture.opened_at;
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.kept_waiter_places p WHERE p.tool = 'tool:notice-when-something-shows-up'
      AND p.kept_as = capture.durable_keepers#>>'{old,key}'
      AND p.place#>>'{state,parity_capture}' = capture_id
  ) OR NOT EXISTS (
    SELECT 1 FROM public.kept_waiter_places p WHERE p.tool = 'tool:notice-when-something-shows-up'
      AND p.kept_as = capture.durable_keepers#>>'{shadow,key}'
      AND p.place#>>'{state,logical_replication,cutover_capture}' = capture_id
      AND p.place#>>'{state,logical_replication,committed_at}' IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Both durable comparison checkpoints must be ready before opening';
  END IF;
  SELECT * INTO STRICT marker FROM watcher_parity.mark_boundary(capture_id, 'open');
  UPDATE watcher_parity.captures c SET open_key = marker.event_key, opened_at = marker.emitted_at
    WHERE c.id = capture_id;
  RETURN QUERY SELECT marker.event_key, marker.emitted_at;
END;
$$;

CREATE OR REPLACE FUNCTION watcher_parity.report(capture_id text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
WITH capture AS MATERIALIZED (
  SELECT c.*, coalesce(
    c.failure IS NULL AND c.closed_at >= c.opened_at + interval '24 hours'
    AND (c.durable_keepers IS NOT NULL OR (
      (c.cursors #>> '{old,after}')::bigint >= c.old_through_byte
      AND (c.cursors #>> '{shadow,after}')::bigint >= c.shadow_through_byte)), false) AS drained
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
