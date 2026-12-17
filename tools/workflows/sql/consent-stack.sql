DO $pursuit_setup$
BEGIN
-- Row-change stack for one pursuit database (unqualified names: the function writes row_changes through the search path): every table with a tell_row_change trigger writes its rows here.
CREATE SEQUENCE IF NOT EXISTS row_changes_position_seq;
CREATE TABLE IF NOT EXISTS row_changes (
  position bigint NOT NULL DEFAULT nextval('row_changes_position_seq'::regclass) PRIMARY KEY,
  txid xid8 DEFAULT pg_current_xact_id(),
  at timestamptz DEFAULT clock_timestamp(),
  table_name text,
  op text,
  before jsonb,
  after jsonb,
  changed_by text DEFAULT CURRENT_USER);
-- The store carries an optional engine-issued write tag alongside the fact.
CREATE OR REPLACE FUNCTION public.change_write_tag() RETURNS text
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $change_write_tag$
  SELECT tag FROM (
    SELECT CASE WHEN name ~ '^[a-z][a-z0-9_]*[.]cause$'
      THEN current_setting(name, true) END AS tag
    FROM (SELECT current_setting('workflow.cause_setting', true) AS name) AS owner
  ) AS current_write
  WHERE octet_length(tag) <= 16384 AND tag ~ '^[A-Za-z0-9_-]+[.][0-9a-f]{64}$';
$change_write_tag$;
ALTER TABLE public.row_changes ADD COLUMN IF NOT EXISTS write_tag text;
ALTER TABLE public.row_changes ALTER COLUMN write_tag SET DEFAULT public.change_write_tag();
-- Reuse any complete B-tree whose first two keys have the same direction.
-- A backward scan reverses both directions. The cursor excludes null keys.
IF NOT EXISTS (
  SELECT 1
  FROM pg_catalog.pg_index AS idx
  JOIN pg_catalog.pg_class AS relation ON relation.oid = idx.indexrelid
  JOIN pg_catalog.pg_am AS access ON access.oid = relation.relam
  JOIN pg_catalog.pg_attribute AS tx
    ON tx.attrelid = idx.indrelid AND tx.attname = 'txid' AND NOT tx.attisdropped
  JOIN pg_catalog.pg_attribute AS pos
    ON pos.attrelid = idx.indrelid AND pos.attname = 'position' AND NOT pos.attisdropped
  JOIN pg_catalog.pg_opclass AS tx_ops
    ON tx_ops.oid = idx.indclass[0] AND tx_ops.opcdefault AND tx_ops.opcintype = tx.atttypid
  JOIN pg_catalog.pg_opclass AS pos_ops
    ON pos_ops.oid = idx.indclass[1] AND pos_ops.opcdefault AND pos_ops.opcintype = pos.atttypid
  WHERE idx.indrelid = 'public.row_changes'::regclass
    AND access.amname = 'btree'
    AND idx.indislive AND idx.indisready AND idx.indisvalid
    AND idx.indpred IS NULL
    AND idx.indnkeyatts >= 2
    AND idx.indkey[0] = tx.attnum AND idx.indkey[1] = pos.attnum
    AND (idx.indoption[0]::int & 1) = (idx.indoption[1]::int & 1)
) THEN
  CREATE INDEX row_changes_txid_position_idx ON public.row_changes (txid, position);
END IF;

-- An old replay may find no candidates. Seek by time before sorting the
-- matching cursor tuples, without reading the heap on a fully visible page.
CREATE INDEX IF NOT EXISTS row_changes_at_cursor_idx
  ON public.row_changes (at) INCLUDE (txid, position);

-- The expected list is the pursuit owner's complete inventory of places for this log.
-- Only a confirmed empty list allows pruning with no readers. Each declared
-- place (including an inheritable fallback) must belong to this database.
CREATE OR REPLACE FUNCTION public.prune_row_changes(expected_waiters jsonb)
RETURNS TABLE (deleted bigint, blocked text)
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $prune_row_changes$
DECLARE
  waiter record;
  settings jsonb;
  after_txid xid8;
  after_position bigint;
  least_after_txid xid8;
  least_after_position bigint;
  before_txid xid8;
  before_position bigint;
  first_replay_txid xid8;
  first_replay_position bigint;
  replay_at timestamptz;
  replay_place text;
  horizon xid8;
BEGIN
  IF jsonb_typeof(expected_waiters) IS DISTINCT FROM 'array' THEN
    RETURN QUERY SELECT 0::bigint, 'a complete waiter inventory is required'::text;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(expected_waiters) AS policy(value)
    WHERE jsonb_typeof(value) IS DISTINCT FROM 'object'
      OR jsonb_typeof(value->'kept_as') IS DISTINCT FROM 'string'
      OR coalesce(value->>'kept_as', '') = ''
      OR jsonb_typeof(value->'where') IS DISTINCT FROM 'string'
      OR coalesce(value->>'where', '') = ''
      OR (value ? 'from_the_start' AND jsonb_typeof(value->'from_the_start') IS DISTINCT FROM 'boolean')
  ) OR EXISTS (
    SELECT 1
    FROM jsonb_array_elements(expected_waiters) AS policy(value)
    GROUP BY value->>'kept_as' HAVING count(*) > 1
  ) THEN
    RETURN QUERY SELECT 0::bigint, 'the waiter inventory is malformed or repeats a key'::text;
    RETURN;
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RETURN QUERY SELECT 0::bigint, 'pruning needs read committed to see places kept while it waited'::text;
    RETURN;
  END IF;

  IF jsonb_array_length(expected_waiters) > 0 THEN
    IF to_regclass('public.kept_waiter_places') IS NULL THEN
      RETURN QUERY SELECT 0::bigint, 'the declared places are not held in this database'::text;
      RETURN;
    END IF;
    -- A replay registers its hold in the same keeper before reading history.
    -- This lock serializes pruning with those writes and with other pruners,
    -- while ordinary row-change SELECT and source writes stay available.
    LOCK TABLE public.kept_waiter_places IN SHARE ROW EXCLUSIVE MODE;
  END IF;
  -- The cluster-wide xmin is a conservative lower bound on the reader's
  -- per-database horizon. It protects rows around any open transaction.
  horizon := pg_snapshot_xmin(pg_current_snapshot());

  IF jsonb_array_length(expected_waiters) > 0 THEN
    FOR waiter IN
      SELECT policy.value AS policy, keeper.place AS held
      FROM jsonb_array_elements(expected_waiters) AS policy(value)
      LEFT JOIN public.kept_waiter_places AS keeper
        ON keeper.tool = 'tool:notice-when-something-shows-up'
        AND keeper.kept_as = policy.value->>'kept_as'
    LOOP
      IF waiter.held #>> '{payload,where}' IS DISTINCT FROM waiter.policy->>'where'
        OR coalesce(waiter.held #>> '{state,after,txid}', '') !~ '^[0-9]+$'
        OR coalesce(waiter.held #>> '{state,after,position}', '') !~ '^[0-9]+$'
      THEN
        RETURN QUERY SELECT 0::bigint, format('no usable place for %s', waiter.policy->>'kept_as');
        RETURN;
      END IF;
      after_txid := (waiter.held #>> '{state,after,txid}')::xid8;
      after_position := (waiter.held #>> '{state,after,position}')::bigint;
      IF least_after_txid IS NULL OR (after_txid, after_position) < (least_after_txid, least_after_position) THEN
        least_after_txid := after_txid;
        least_after_position := after_position;
      END IF;

      -- A declared replay is protected before it begins. Its keeper can also
      -- register an in-flight replay under the same lock as place writes.
      FOR settings IN
        SELECT rule.value
        FROM (VALUES (waiter.policy), (waiter.held #> '{state,retention}')) AS rule(value)
        WHERE rule.value IS NOT NULL AND rule.value <> 'null'::jsonb
      LOOP
        IF jsonb_typeof(settings) <> 'object'
          OR coalesce(jsonb_typeof(settings->'replay_from'), 'null') NOT IN ('null', 'string')
          OR coalesce(jsonb_typeof(settings->'replay_after'), 'null') NOT IN ('null', 'string')
        THEN
          RETURN QUERY SELECT 0::bigint, format('malformed replay for %s', waiter.policy->>'kept_as');
          RETURN;
        END IF;

        replay_place := settings->>'replay_after';
        IF replay_place IS NOT NULL THEN
          IF replay_place !~ '^[0-9]+:[0-9]+$' THEN
            RETURN QUERY SELECT 0::bigint, format('malformed replay place for %s', waiter.policy->>'kept_as');
            RETURN;
          END IF;
          after_txid := split_part(replay_place, ':', 1)::xid8;
          after_position := split_part(replay_place, ':', 2)::bigint;
          IF (after_txid, after_position) < (least_after_txid, least_after_position) THEN
            least_after_txid := after_txid;
            least_after_position := after_position;
          END IF;
        END IF;

        replay_at := (settings->>'replay_from')::timestamptz;
        IF replay_at IS NOT NULL THEN
          IF NOT isfinite(replay_at) THEN
            RETURN QUERY SELECT 0::bigint, format('non-finite replay time for %s', waiter.policy->>'kept_as');
            RETURN;
          END IF;
          -- The reader takes the suffix starting at the first matching
          -- position. Later positions can have an earlier wall time.
          SELECT c.txid, c.position INTO before_txid, before_position
          FROM public.row_changes AS c
          WHERE c.txid < horizon AND c.at >= replay_at
          ORDER BY c.txid, c.position LIMIT 1;
          IF FOUND AND (first_replay_txid IS NULL
            OR (before_txid, before_position) < (first_replay_txid, first_replay_position)) THEN
            first_replay_txid := before_txid;
            first_replay_position := before_position;
          END IF;
        END IF;
      END LOOP;
    END LOOP;
  END IF;

  DELETE FROM public.row_changes AS c
  WHERE c.at < statement_timestamp() - interval '7 days'
    AND c.txid < horizon
    AND (least_after_txid IS NULL OR (c.txid, c.position) <= (least_after_txid, least_after_position))
    AND (first_replay_txid IS NULL OR (c.txid, c.position) < (first_replay_txid, first_replay_position));
  GET DIAGNOSTICS deleted = ROW_COUNT;
  blocked := NULL;
  RETURN NEXT;
EXCEPTION
  WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow OR numeric_value_out_of_range THEN
    RETURN QUERY SELECT 0::bigint, 'a waiter cursor or replay setting is invalid'::text;
END
$prune_row_changes$;

CREATE OR REPLACE FUNCTION public.record_row_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE kept bigint;
BEGIN
  BEGIN
    INSERT INTO row_changes (table_name, op, before, after) VALUES (TG_TABLE_NAME, TG_OP, CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END, CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END) RETURNING position INTO kept;
    PERFORM pg_notify('row_changes', kept::text);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'record_row_change: % (the % on % went through untold)', SQLERRM, TG_OP, TG_TABLE_NAME;
  END;
  RETURN NULL;
END $function$
;

-- Consent stack for one pursuit database: the tables and functions the fence reads. No grant or subject rows.
CREATE TABLE IF NOT EXISTS public."use_grants" (
  "id" text NOT NULL,
  "subject" text NOT NULL,
  "how" text DEFAULT ''::text NOT NULL,
  "purpose" text DEFAULT ''::text NOT NULL,
  "surface" text DEFAULT ''::text NOT NULL,
  "effect" text NOT NULL,
  "evidence" text NOT NULL,
  "given_at" timestamp with time zone NOT NULL,
  "withdrawn_at" timestamp with time zone,
  "holds_until" timestamp with time zone,
  "recorded_by" text NOT NULL,
  "recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
  "version" bigint DEFAULT ((EXTRACT(epoch FROM clock_timestamp()) * (1000)::numeric))::bigint NOT NULL,
  CONSTRAINT "use_grants_pkey" PRIMARY KEY (id)
);

CREATE TABLE IF NOT EXISTS public."material_subjects" (
  "id" bigint NOT NULL,
  "material" text NOT NULL,
  "span_start" numeric,
  "span_end" numeric,
  "subject" text NOT NULL,
  "how" text NOT NULL,
  "sure" real,
  "found_by" text NOT NULL,
  "found_at" timestamp with time zone DEFAULT now() NOT NULL,
  "derived_from" text,
  "made_by" text,
  CONSTRAINT "material_subjects_pkey" PRIMARY KEY (id)
);

CREATE TABLE IF NOT EXISTS public."material_prefix_rules" (
  "prefix" text NOT NULL,
  "shape" text NOT NULL,
  "why" text NOT NULL,
  CONSTRAINT "material_prefix_rules_pkey" PRIMARY KEY (prefix)
);

CREATE TABLE IF NOT EXISTS public."mentions" (
  "statement" bigint NOT NULL,
  "role" text NOT NULL,
  "scheme" text NOT NULL,
  "value" text NOT NULL,
  CONSTRAINT "mentions_pkey" PRIMARY KEY (statement, role, scheme, value)
);

CREATE TABLE IF NOT EXISTS public."statements" (
  "id" bigint NOT NULL,
  "source" text NOT NULL,
  "told" text NOT NULL,
  "place" text,
  "change" text,
  "at" timestamp with time zone NOT NULL,
  "recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "key" text,
  "before" jsonb,
  "after" jsonb,
  "detail" jsonb,
  "meaning" text,
  "retracts" bigint,
  "holds_from" timestamp with time zone,
  "holds_until" timestamp with time zone,
  "erased_at" timestamp with time zone,
  CONSTRAINT "statements_pkey" PRIMARY KEY (id),
  CONSTRAINT "statements_source_told_key" UNIQUE (source, told)
);

CREATE TABLE IF NOT EXISTS public."business_setup" (
  "id" text NOT NULL,
  "business_name" text,
  "candidates_not_filled" text,
  "chosen_for" text,
  "currency" text,
  "domain" text,
  "email_sending_domain" text,
  "first_offer_name" text,
  "first_offer_price_text" text,
  "no_source_found" text,
  "owner_email" text,
  "owner_name" text,
  "sources" text,
  "extra" text,
  "owner_names" text[] DEFAULT '{}'::text[] NOT NULL,
  CONSTRAINT "business_setup_pkey" PRIMARY KEY (id)
);

ALTER TABLE public.use_grants ADD COLUMN IF NOT EXISTS covers_below boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.surface_covers(p text, below boolean, v text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$ select p = '' or v = p or (coalesce(below, false) and starts_with(v, p || '/')) $function$;

CREATE OR REPLACE FUNCTION public.covers(p text, v text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$ select p = '' or v = p or starts_with(v, p || '/') or starts_with(v, p || ':') $function$;

CREATE OR REPLACE FUNCTION public.stands(id bigint, known timestamp with time zone)
 RETURNS boolean
 LANGUAGE sql
 STABLE
AS $function$
  SELECT NOT EXISTS (SELECT 1 FROM statements x WHERE x.retracts = stands.id AND x.recorded_at <= stands.known) $function$;

-- A consent verdict is decided once, when what it is decided from changes, and every read uses the saved answer (the owner of the account, Dec 4
-- 2026: "its a one time check on the fresh"). Measured before: use_grants (41 rows) was read in full 5,722,340 times and
-- material_subjects (95 rows) 5,075,137 times in the 41 hours to 11:16 AM CST Dec 4, once per candidate checked, while neither
-- table changed. pair_decided is the decision; pair_allowed and material_allowed read consent_pair_verdicts and
-- consent_material_verdicts, which refresh_consent_verdicts rewrites in one statement whenever use_grants, material_subjects or
-- consent_uses change. A verdict holds until the first time a grant that covers it starts, is withdrawn or runs out
-- (valid_until); past that, and for a use or material nobody has decided yet, the read decides it live, so no answer is ever
-- older than its facts. consent_uses names the uses decided ahead besides those the grants name.
CREATE TABLE IF NOT EXISTS public.consent_uses (purpose text NOT NULL, surface text NOT NULL, CONSTRAINT consent_uses_pkey PRIMARY KEY (purpose, surface));
INSERT INTO public.consent_uses (purpose, surface) VALUES
  ('publish', 'site'), ('members', 'members-page'), ('publish', 'social/instagram'), ('publish', 'social/youtube'), ('coach/review', '')
ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS public.consent_pair_verdicts (
  subject text NOT NULL, how text NOT NULL, purpose text NOT NULL, surface text NOT NULL, allowed boolean NOT NULL,
  decided_at timestamp with time zone NOT NULL DEFAULT now(), valid_until timestamp with time zone,
  CONSTRAINT consent_pair_verdicts_pkey PRIMARY KEY (subject, how, purpose, surface));
CREATE TABLE IF NOT EXISTS public.consent_material_verdicts (
  material text NOT NULL, purpose text NOT NULL, surface text NOT NULL, allowed boolean NOT NULL,
  decided_at timestamp with time zone NOT NULL DEFAULT now(), valid_until timestamp with time zone,
  CONSTRAINT consent_material_verdicts_pkey PRIMARY KEY (material, purpose, surface));
CREATE INDEX IF NOT EXISTS material_subjects_material_idx ON public.material_subjects (material);

-- The decision itself, from the grants as they stand now.
CREATE OR REPLACE FUNCTION public.pair_decided(s text, h text, pu text, su text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select exists (select 1 from use_grants g where g.effect = 'allow' and covers(g.subject, s) and covers(g.how, h)
                   and covers(g.purpose, pu) and surface_covers(g.surface, g.covers_below, su)
                   and g.given_at <= now() and (g.withdrawn_at is null or g.withdrawn_at > now())
                   and (g.holds_until is null or g.holds_until > now()))
  and not exists (select 1 from use_grants g where g.effect = 'deny' and covers(g.subject, s) and covers(g.how, h)
                   and covers(g.purpose, pu) and surface_covers(g.surface, g.covers_below, su)
                   and g.given_at <= now() and (g.withdrawn_at is null or g.withdrawn_at > now())
                   and (g.holds_until is null or g.holds_until > now()))
$function$;

-- The first future moment a grant covering the pair starts, is withdrawn or runs out: when the saved verdict stops holding.
CREATE OR REPLACE FUNCTION public.pair_valid_until(s text, h text, pu text, su text)
 RETURNS timestamp with time zone
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select min(t) from use_grants g, unnest(array[g.given_at, g.withdrawn_at, g.holds_until]) t
   where t > now() and covers(g.subject, s) and covers(g.how, h) and covers(g.purpose, pu) and surface_covers(g.surface, g.covers_below, su)
$function$;

-- Decide every verdict again from the current facts, in one statement: every subject a material, a grant or a person alias
-- names (plus 'unexamined') with every way a material or a grant names (plus the ways a post's text is checked: named,
-- quoted, appears), for each use a grant or consent_uses names; then each material for each of those uses. A subject first
-- seen in a post's words is decided live, once, as the fresh fact it is.
CREATE OR REPLACE FUNCTION public.refresh_consent_verdicts()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  DELETE FROM consent_pair_verdicts;
  INSERT INTO consent_pair_verdicts (subject, how, purpose, surface, allowed, valid_until)
  SELECT p.subject, p.how, u.purpose, u.surface, pair_decided(p.subject, p.how, u.purpose, u.surface),
         pair_valid_until(p.subject, p.how, u.purpose, u.surface)
    FROM (SELECT s.subject, h.how
            FROM (SELECT subject FROM material_subjects UNION SELECT subject FROM use_grants WHERE subject <> ''
                  UNION SELECT person FROM person_aliases UNION SELECT 'unexamined') s
           CROSS JOIN (SELECT how FROM material_subjects UNION SELECT how FROM use_grants WHERE how <> ''
                       UNION VALUES ('named'), ('quoted'), ('appears'), ('unexamined'), ('gap')) h) p
   CROSS JOIN (SELECT purpose, surface FROM consent_uses UNION SELECT DISTINCT purpose, surface FROM use_grants) u;
  DELETE FROM consent_material_verdicts;
  INSERT INTO consent_material_verdicts (material, purpose, surface, allowed, valid_until)
  SELECT s.material, v.purpose, v.surface, bool_and(v.allowed), min(v.valid_until)
    FROM (SELECT DISTINCT material, subject, how FROM material_subjects) s
    JOIN consent_pair_verdicts v ON v.subject = s.subject AND v.how = s.how
   GROUP BY s.material, v.purpose, v.surface;
END $function$;

CREATE OR REPLACE FUNCTION public.refresh_consent_verdicts_on_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$ BEGIN PERFORM refresh_consent_verdicts(); RETURN NULL; END $function$;

CREATE OR REPLACE TRIGGER use_grants_decide_verdicts AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.use_grants
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_consent_verdicts_on_change();
CREATE OR REPLACE TRIGGER material_subjects_decide_verdicts AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.material_subjects
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_consent_verdicts_on_change();
CREATE OR REPLACE TRIGGER consent_uses_decide_verdicts AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.consent_uses
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_consent_verdicts_on_change();

-- The saved verdict while it holds, else the decision made now.
CREATE OR REPLACE FUNCTION public.pair_allowed(s text, h text, pu text, su text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select coalesce((select v.allowed from consent_pair_verdicts v
                    where v.subject = s and v.how = h and v.purpose = pu and v.surface = su
                      and (v.valid_until is null or v.valid_until > now())),
                  pair_decided(s, h, pu, su))
$function$;

-- material_looked: the moments of a material someone looked at for people (workflow:find-who-is-in-a-clip writes one row per
-- look). A span of a material with a stretch longer than 2.1 s that nobody looked at counts as unexamined. Taken into this
-- source on Dec 4 2026 from ethos_for_who_runs_it, where it ran with no source (rows from 4:59 PM CST Dec 2).
CREATE SEQUENCE IF NOT EXISTS public.material_looked_id_seq;
CREATE TABLE IF NOT EXISTS public.material_looked (
  id bigint NOT NULL DEFAULT nextval('material_looked_id_seq'::regclass), material text NOT NULL, span_start numeric NOT NULL,
  span_end numeric NOT NULL, looked_at numeric[] NOT NULL, seen_seconds numeric, max_gap_s numeric, found_by text NOT NULL,
  found_at timestamp with time zone NOT NULL DEFAULT now(), derived_from text, made_by text,
  CONSTRAINT material_looked_pkey PRIMARY KEY (id));
CREATE INDEX IF NOT EXISTS material_looked_material ON public.material_looked (material);

-- The longest stretch of the span a..b of material m that nobody looked at; a material never looked at is all gap.
CREATE OR REPLACE FUNCTION public.material_gap_s(m text, a numeric, b numeric)
 RETURNS numeric
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  with pts as (select distinct x from material_looked l, unnest(l.looked_at) x where l.material = m and x >= a and x <= b),
  edges as (select a as x union select b union select x from pts),
  ord as (select x, lag(x) over (order by x) p from edges)
  select case when not exists (select 1 from material_looked where material = m) then 1000000000 else coalesce(max(x - p), 0) end from ord $function$;

CREATE OR REPLACE FUNCTION public.material_refusals(m text, a numeric, b numeric, pu text, su text)
 RETURNS TABLE(refused_subject text, refused_how text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  with subjects as (
    select s.subject, s.how from material_subjects s
     where s.material = m
       and (a is null or s.span_end is null or s.span_end > a)
       and (b is null or s.span_start is null or s.span_start < b)
    union all
    select 'unexamined', 'unexamined' where not exists (select 1 from material_subjects s where s.material = m)
    union all
    select 'unexamined', 'gap' where a is not null and b is not null and material_gap_s(m, a, b) > 2.1
  )
  select distinct sb.subject, sb.how from subjects sb where not pair_allowed(sb.subject, sb.how, pu, su)
$function$;

CREATE OR REPLACE FUNCTION public.material_allowed(m text, a numeric, b numeric, pu text, su text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select coalesce(
    (select v.allowed from consent_material_verdicts v
      where a is null and b is null and v.material = m and v.purpose = pu and v.surface = su
        and (v.valid_until is null or v.valid_until > now())),
    (with subjects as (
       select s.subject, s.how from material_subjects s
        where s.material = m
          and (a is null or s.span_end is null or s.span_end > a)
          and (b is null or s.span_start is null or s.span_start < b)
       union all
       select 'unexamined', 'unexamined' where not exists (select 1 from material_subjects s where s.material = m)
       union all
       select 'unexamined', 'gap' where a is not null and b is not null and material_gap_s(m, a, b) > 2.1
     )
     select coalesce(bool_and(pair_allowed(subject, how, pu, su)), true) from subjects))
$function$;

CREATE OR REPLACE FUNCTION public.material_pickable(candidates text[], pu text, su text)
 RETURNS TABLE(material text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT m FROM unnest(coalesce(candidates, (SELECT array_agg(DISTINCT s.material) FROM material_subjects s), '{}')) m
   WHERE material_allowed(m, NULL, NULL, pu, su) ORDER BY m
$function$;

CREATE OR REPLACE FUNCTION public.post_people(caption text)
 RETURNS TABLE(subject text, via text)
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE r record; k record;
BEGIN
  FOR r IN
    SELECT DISTINCT m.scheme, m.value FROM mentions m
     WHERE m.role = 'address' AND m.scheme IN ('email', 'handle', 'name') AND length(btrim(m.value, '@')) >= 3
       AND lower(coalesce(caption, '')) ~ ('(^|[^a-z0-9_])' || regexp_replace(lower(btrim(m.value, '@')), '([^a-z0-9 ])', E'\\\\\\1', 'g') || '([^a-z0-9_]|$)')
  LOOP
    subject := NULL;
    FOR k IN SELECT DISTINCT pm.value FROM mentions am
               JOIN statements st ON st.id = am.statement AND st.meaning = 'same-person' AND st.retracts IS NULL AND st.erased_at IS NULL
                AND coalesce(st.holds_from, '-infinity') <= now() AND coalesce(st.holds_until, 'infinity') > now() AND stands(st.id, now())
               JOIN mentions pm ON pm.statement = st.id AND pm.role = 'person' AND pm.scheme = 'person'
              WHERE am.role = 'address' AND am.scheme = r.scheme AND am.value = r.value LOOP
      subject := k.value; via := r.scheme || ' match'; RETURN NEXT;
    END LOOP;
    IF subject IS NULL THEN subject := r.scheme || ':' || r.value; via := r.scheme || ' match, no person known'; RETURN NEXT; END IF;
  END LOOP;
END $function$;

CREATE OR REPLACE FUNCTION public.public_figure_cleared(who text, pu text, su text, p_use text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH n AS (SELECT replace(replace(lower(btrim(who)), '%', ''), '_', '') AS v),
  live AS (SELECT g.* FROM use_grants g, n
            WHERE n.v <> '' AND length(n.v) >= 4
              AND (g.subject = 'public-figure:' || n.v OR g.subject LIKE 'public-figure:% ' || n.v)
              AND covers(g.how, p_use) AND covers(g.purpose, pu) AND surface_covers(g.surface, g.covers_below, su)
              AND g.given_at <= now() AND (g.withdrawn_at IS NULL OR g.withdrawn_at > now())
              AND (g.holds_until IS NULL OR g.holds_until > now()))
  SELECT EXISTS (SELECT 1 FROM live WHERE effect = 'allow' AND evidence ~ '^https?://')
     AND NOT EXISTS (SELECT 1 FROM live WHERE effect = 'deny')
$function$;

DROP FUNCTION IF EXISTS public.public_figure_cleared(text, text, text);

CREATE OR REPLACE FUNCTION public.owner_named(who text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (SELECT 1 FROM business_setup b, unnest(b.owner_names) n
                  WHERE length(btrim(coalesce(who, ''))) >= 4 AND lower(btrim(n)) = lower(btrim(who)))
$function$;

CREATE OR REPLACE FUNCTION public.consent_stop(checked jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE bad text;
BEGIN
  IF jsonb_typeof(checked) IS DISTINCT FROM 'array' OR jsonb_array_length(checked) = 0 THEN
    RAISE EXCEPTION 'consent refused: nothing was checked, so nothing may post' USING ERRCODE = 'P0001';
  END IF;
  SELECT string_agg(x->>'address' || ' (' || (SELECT string_agg(DISTINCT r->>'refused_subject' || ' ' || (r->>'refused_how'), ', ') FROM jsonb_array_elements(x->'refused') r) || ')', '; ')
    INTO bad FROM jsonb_array_elements(coalesce(checked, '[]')) x WHERE (x->>'allowed')::boolean IS NOT TRUE;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'consent refused: someone shown or named here holds no grant for this use: %', bad USING ERRCODE = 'P0001';
  END IF;
  RETURN jsonb_build_object('cleared', jsonb_array_length(coalesce(checked, '[]')));
END $function$;

CREATE OR REPLACE FUNCTION public.consent_model_answer(answer text)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE a jsonb;
BEGIN
  IF answer IS NULL THEN RETURN NULL; END IF;
  BEGIN
    a := substring(answer from '(?s)\{.*\}')::jsonb;
  EXCEPTION WHEN others THEN
    RETURN NULL;
  END;
  IF a IS NULL OR jsonb_typeof(a) <> 'object' OR jsonb_typeof(a->'posts') IS DISTINCT FROM 'array' THEN
    RETURN NULL;
  END IF;
  RETURN a;
END $function$;

CREATE OR REPLACE FUNCTION public.consent_gate(checked jsonb) RETURNS jsonb LANGUAGE plpgsql SET search_path TO 'public', 'pg_temp' AS $f$
BEGIN
  IF jsonb_typeof(checked) IS DISTINCT FROM 'array' OR jsonb_array_length(checked) = 0 THEN
    RAISE EXCEPTION 'consent refused: nothing was checked, so nothing may post' USING ERRCODE = 'P0001';
  END IF;
  RETURN consent_stop(checked);
END $f$;

CREATE OR REPLACE FUNCTION public.post_refusals(caption text, media text[], pu text, su text, suspects text[] DEFAULT '{}'::text[])
 RETURNS TABLE(refused_subject text, refused_how text, via text)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  RETURN QUERY SELECT c.refused_subject, c.refused_how, c.via FROM consent_refusals(jsonb_build_object('caption', caption, 'media', to_jsonb(coalesce(media, '{}'::text[]))), pu, su, suspects) c;
END
$function$;

CREATE OR REPLACE FUNCTION public.material_prefix_check(m text)
 RETURNS text
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM material_prefix_rules r WHERE m ~ r.shape) THEN
    RAISE EXCEPTION 'material % has no known fence prefix; the fence reads only the prefixes in material_prefix_rules', m USING ERRCODE = 'check_violation';
  END IF;
  RETURN m;
END $function$;

CREATE OR REPLACE FUNCTION public.material_must_have_a_known_prefix()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM material_prefix_check(NEW.material);
  RETURN NEW;
END $function$;

CREATE OR REPLACE TRIGGER tell_row_change AFTER INSERT OR DELETE OR UPDATE ON public.material_subjects FOR EACH ROW EXECUTE FUNCTION record_row_change();
CREATE OR REPLACE TRIGGER material_subjects_known_prefix BEFORE INSERT OR UPDATE OF material ON public.material_subjects FOR EACH ROW EXECUTE FUNCTION material_must_have_a_known_prefix();

INSERT INTO public.material_prefix_rules (prefix, shape, why) VALUES
 ('clip/', '^clip/.+', 'a clip in Files, by its Files name or identity'),
 ('image/', '^image/.+', 'an image in Files, by its Files name or identity'),
 ('recording/', '^recording/1f:[0-9a-f]{64}$', 'a recording, by its content identity (the fence reads recording/1f:...)'),
 ('carousel_slide/', '^carousel_slide/.+', 'a slide of a carousel, by its folder and number')
ON CONFLICT (prefix) DO NOTHING;

CREATE SCHEMA IF NOT EXISTS use_binding;

CREATE TABLE IF NOT EXISTS public.use_settings (
  name text PRIMARY KEY,
  value text NOT NULL
);

CREATE TABLE IF NOT EXISTS use_binding.claims (
  nonce text PRIMARY KEY,
  xact xid8 NOT NULL UNIQUE,
  purpose text,
  surface text,
  claimed_by name NOT NULL,
  claimed_at timestamp with time zone NOT NULL DEFAULT now(),
  until timestamp with time zone NOT NULL
);

CREATE OR REPLACE FUNCTION use_binding.run_purpose()
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'use_binding', 'pg_temp'
AS $function$ SELECT CASE WHEN c.nonce IS NOT NULL AND c.purpose IS NOT NULL THEN c.purpose ELSE (SELECT s.value FROM public.use_settings s WHERE s.name = 'purpose_when_unstated') END FROM (SELECT pg_current_xact_id_if_assigned() AS xact) t LEFT JOIN use_binding.claims c ON c.xact = t.xact $function$;

CREATE OR REPLACE FUNCTION use_binding.run_surface()
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'use_binding', 'pg_temp'
AS $function$ SELECT coalesce(c.surface, '') FROM (SELECT pg_current_xact_id_if_assigned() AS xact) t LEFT JOIN use_binding.claims c ON c.xact = t.xact $function$;

CREATE OR REPLACE FUNCTION public.run_purpose()
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$select use_binding.run_purpose()$function$;

CREATE OR REPLACE FUNCTION public.run_surface()
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$select use_binding.run_surface()$function$;

CREATE TABLE IF NOT EXISTS public.person_aliases (
  alias text NOT NULL,
  person text NOT NULL,
  source text NOT NULL,
  added_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (alias, person)
);

INSERT INTO public.person_aliases (alias, person, source)
SELECT DISTINCT n.alias, z.subj, 'name or surname of the public-figure grant subject ' || z.subj
  FROM (SELECT g.subject AS subj, lower(btrim(substr(g.subject, length('public-figure:') + 1))) AS name FROM use_grants g WHERE g.subject LIKE 'public-figure:%') z,
       LATERAL (SELECT z.name AS alias WHERE length(z.name) >= 4
                UNION SELECT split_part(z.name, ' ', 2) WHERE z.name ~ '^[^ ]+ [^ ]+$' AND length(split_part(z.name, ' ', 2)) >= 4) n
ON CONFLICT (alias, person) DO NOTHING;

DO $seed$
BEGIN
  IF to_regclass('public.mentions') IS NOT NULL THEN
    INSERT INTO public.person_aliases (alias, person, source)
    SELECT DISTINCT n.alias, z.subj, 'name or surname of the public-figure person mention ' || z.subj
      FROM (SELECT DISTINCT m.value AS subj, lower(btrim(substr(m.value, length('public-figure:') + 1))) AS name FROM mentions m WHERE m.scheme = 'person' AND m.value LIKE 'public-figure:%') z,
           LATERAL (SELECT z.name AS alias WHERE length(z.name) >= 4
                    UNION SELECT split_part(z.name, ' ', 2) WHERE z.name ~ '^[^ ]+ [^ ]+$' AND length(split_part(z.name, ' ', 2)) >= 4) n
    ON CONFLICT (alias, person) DO NOTHING;
  END IF;
END
$seed$;

-- person_aliases names people a post's words are checked against: a change to it decides the verdicts again. Then every saved
-- verdict is decided now from the facts as they stand; the triggers keep them decided after each change.
CREATE OR REPLACE TRIGGER person_aliases_decide_verdicts AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.person_aliases
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_consent_verdicts_on_change();
PERFORM public.refresh_consent_verdicts();

CREATE OR REPLACE FUNCTION public.quote_attributed(p_value jsonb, p_subject text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (SELECT 1 FROM jsonb_path_query(p_value, 'strict $.**') o
                  WHERE jsonb_typeof(o) = 'object' AND o ?| ARRAY['quote', 'text'] AND coalesce(o->>'quote', o->>'text', '') <> ''
                    AND lower(btrim(o->>'speaker')) = lower(btrim(substr(p_subject, length('public-figure:') + 1))))
  OR EXISTS (SELECT 1 FROM material_subjects ms
              WHERE ms.subject = p_subject AND ms.how = 'quoted'
                AND ms.material IN (SELECT x #>> '{}' FROM jsonb_path_query(p_value, 'strict $.**') x WHERE jsonb_typeof(x) = 'string'))
$function$;

CREATE OR REPLACE FUNCTION public.consent_refusals(p_value jsonb, p_purpose text, p_surface text, p_suspects text[] DEFAULT '{}'::text[])
 RETURNS TABLE(refused_subject text, refused_how text, via text)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE all_text text;
BEGIN
  all_text := coalesce((SELECT string_agg(t, ' ') FROM (
    SELECT x #>> '{}' AS t FROM unnest(ARRAY['caption', 'title', 'alt', 'credit', 'text', 'headline', 'body']) k, jsonb_path_query(p_value, ('strict $.**.' || k)::jsonpath) x WHERE jsonb_typeof(x) = 'string'
    UNION ALL SELECT x #>> '{}' FROM jsonb_path_query(p_value, 'strict $.**.caption_by_platform.*') x WHERE jsonb_typeof(x) = 'string'
  ) audience), '');
  RETURN QUERY
  WITH named_m AS (
    SELECT DISTINCT x #>> '{}' AS m FROM jsonb_path_query(p_value, 'strict $.**') x
     WHERE jsonb_typeof(x) = 'string' AND EXISTS (SELECT 1 FROM material_prefix_rules r WHERE (x #>> '{}') ~ r.shape)
  ), subjects AS (
    SELECT s.subject, s.how, 'material ' || s.material AS via FROM material_subjects s WHERE s.material IN (SELECT m FROM named_m)
    UNION ALL
    SELECT 'unexamined'::text, 'unexamined'::text, 'no examined material'::text FROM named_m n WHERE NOT EXISTS (SELECT 1 FROM material_subjects s WHERE s.material = n.m)
  ), shown AS (
    SELECT DISTINCT sb.subject, sb.how, sb.via FROM subjects sb WHERE NOT pair_allowed(sb.subject, sb.how, p_purpose, p_surface)
  ), named AS (
    SELECT DISTINCT p.subject, 'named'::text, 'text ' || p.via FROM post_people(all_text) p WHERE NOT pair_allowed(p.subject, 'named', p_purpose, p_surface)
       AND NOT (pair_allowed(p.subject, 'quoted', p_purpose, p_surface) AND quote_attributed(p_value, p.subject))
    UNION
    SELECT DISTINCT a.person, 'named'::text, 'alias ' || a.alias FROM person_aliases a
     WHERE lower(all_text) ~ ('(^|[^a-z0-9_])' || regexp_replace(lower(a.alias), '([^a-z0-9 ])', E'\\\\\\1', 'g') || '([^a-z0-9_]|$)')
       AND NOT pair_allowed(a.person, 'named', p_purpose, p_surface)
       AND NOT (pair_allowed(a.person, 'quoted', p_purpose, p_surface) AND quote_attributed(p_value, a.person))
  ), people AS (
    SELECT DISTINCT lower(btrim(z.n)) AS nm FROM (
      SELECT x #>> '{}' AS n FROM jsonb_path_query(p_value, 'strict $.**.people[*]') x WHERE jsonb_typeof(x) = 'string'
      UNION ALL SELECT x->>'name' FROM jsonb_path_query(p_value, 'strict $.**.people[*]') x WHERE jsonb_typeof(x) = 'object'
      UNION ALL SELECT x #>> '{}' FROM jsonb_path_query(p_value, 'strict $.**.subjects[*]') x WHERE jsonb_typeof(x) = 'string'
    ) z WHERE btrim(coalesce(z.n, '')) <> ''
  ), structured AS (
    SELECT DISTINCT 'public-figure:' || pe.nm, 'appears'::text, 'structured people field'::text FROM people pe
     WHERE NOT owner_named(pe.nm) AND NOT pair_allowed('public-figure:' || pe.nm, 'appears', p_purpose, p_surface)
  ), guessed AS (
    SELECT DISTINCT 'suspect:' || lower(btrim(s)), 'named'::text, 'ai suspected, no row clears them'::text FROM unnest(coalesce(p_suspects, '{}')) s
     WHERE btrim(s) <> '' AND NOT pair_allowed('suspect:' || lower(btrim(s)), 'named', p_purpose, p_surface)
       AND NOT public_figure_cleared(s, p_purpose, p_surface, 'named')
       AND NOT owner_named(s)
       AND NOT EXISTS (SELECT 1 FROM post_people(s) q WHERE pair_allowed(q.subject, 'named', p_purpose, p_surface))
  )
  SELECT * FROM shown UNION SELECT * FROM named UNION SELECT * FROM structured UNION SELECT * FROM guessed;
END
$function$;

CREATE OR REPLACE FUNCTION public.post_refusals_for_value(p_value jsonb, p_purpose text, p_surface text)
 RETURNS TABLE(refused_subject text, refused_how text)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  RETURN QUERY SELECT DISTINCT c.refused_subject, c.refused_how FROM consent_refusals(p_value, p_purpose, p_surface, '{}') c;
END
$function$;

CREATE OR REPLACE FUNCTION public.post_destination_text(p_dest jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE WHEN jsonb_typeof(p_dest) = 'object' THEN (p_dest->>'kind') || ':' || (p_dest->>'site') ELSE p_dest #>> '{}' END
$function$;

CREATE OR REPLACE FUNCTION public.post_destination_surface(p_value jsonb, p_dest jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE WHEN jsonb_typeof(p_dest) = 'object' THEN 'publish/site/article'
              ELSE coalesce(p_value->'surfaces'->>(p_dest #>> '{}'), 'social/' || (p_dest #>> '{}')) END
$function$;

CREATE OR REPLACE FUNCTION public.post_go_state_must_clear_consent()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE x jsonb; d text; mats text[]; cap text; pu text; su text; n integer;
BEGIN
  IF NEW.status NOT IN ('scheduled', 'queued') THEN
    RETURN NEW;
  END IF;
  IF jsonb_typeof(NEW.value->'destinations') IS DISTINCT FROM 'array' OR jsonb_array_length(NEW.value->'destinations') = 0 THEN
    RAISE EXCEPTION 'post % has no destination, so it may not be set to go', NEW.post_id USING ERRCODE = 'P0001';
  END IF;
  mats := ARRAY(SELECT m->>'material' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.value->'media') = 'array' THEN NEW.value->'media' ELSE '[]'::jsonb END) m);
  IF array_position(mats, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'post % has media with no material, so it may not be set to go', NEW.post_id USING ERRCODE = 'P0001';
  END IF;
  cap := coalesce(NEW.value->>'caption', '');
  pu := coalesce(nullif(NEW.value->>'purpose', ''), 'publish');
  FOR x IN SELECT jsonb_array_elements(NEW.value->'destinations') LOOP
    d := post_destination_text(x);
    su := post_destination_surface(NEW.value, x);
    SELECT count(*) INTO n FROM post_refusals_for_value(NEW.value, pu, su);
    IF n > 0 THEN
      RAISE EXCEPTION 'post % may not go to %: consent refused (% rows)', NEW.post_id, d, n USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  RETURN NEW;
END $function$;

DO $guard$
BEGIN
  IF to_regclass('public.post') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS post_go_state_consent ON public.post;
    CREATE TRIGGER post_go_state_consent BEFORE INSERT OR UPDATE OF status, value ON public.post FOR EACH ROW EXECUTE FUNCTION post_go_state_must_clear_consent();
  END IF;
END
$guard$;

-- The set-up workflow's own tables; a regenerated recipe keeps them.
CREATE TABLE IF NOT EXISTS setup_gaps (id text PRIMARY KEY, stage text NOT NULL, step text NOT NULL, undecided text NOT NULL, chosen text, status text NOT NULL DEFAULT 'open', kept_at timestamptz NOT NULL DEFAULT now(), evidence text, closed_by text);
CREATE TABLE IF NOT EXISTS setup_stages (stage text PRIMARY KEY, label text NOT NULL, status text NOT NULL, evidence text, grp text, kept_at timestamptz NOT NULL DEFAULT now(), steps_status jsonb, gaps text[]);
-- calendar_tasks, the pursuit task ledger, with its status list. Shape copied from the account's own store.
CREATE TABLE IF NOT EXISTS public.task_statuses (name text NOT NULL, mark text NOT NULL, tone text, counts_as_done boolean NOT NULL DEFAULT false, place integer NOT NULL, closed boolean NOT NULL DEFAULT false, CONSTRAINT task_statuses_pkey PRIMARY KEY (name));
INSERT INTO public.task_statuses (name, mark, tone, counts_as_done, place, closed) VALUES
  ('Done', 'done', NULL, true, 1, true),
  ('Redone by hand', 'done', '#d97706', false, 2, false),
  ('In progress', 'checking', '#2563eb', false, 3, false),
  ('Waiting', 'checking', '#a16207', false, 4, false),
  ('Blocked', 'unknown', '#dc2626', false, 5, false),
  ('Broken', 'unknown', '#dc2626', false, 6, false),
  ('To do', 'todo', NULL, false, 7, false),
  ('Not started', 'todo', NULL, false, 8, false),
  ('Not needed', 'todo', '#94a3b8', false, 9, true),
  ('Unknown', 'unknown', '#6b7280', false, 10, false),
  ('Landed, not live', 'landed', '#0891b2', false, 11, false),
  ('Withdrawn', 'todo', '#94a3b8', false, 12, true)
ON CONFLICT (name) DO NOTHING;
CREATE TABLE IF NOT EXISTS public.calendar_tasks (
  "id" text NOT NULL,
  "title" text,
  "parent_id" jsonb,
  "duplicate_of" text,
  "collection_id" jsonb,
  "description" text,
  "priority" text,
  "labels" jsonb,
  "duration_minutes" numeric,
  "minimum_duration_minutes" numeric,
  "slice_of" text,
  "deadline_type" text,
  "start_on" date,
  "blocked_by" jsonb,
  "pinned_until" date,
  "snoozed_until" date,
  "reminder_at" date,
  "reminder_delivered_at" date,
  "created_at" date,
  "time_spent_minutes" numeric,
  "placed_by" text,
  "due" date,
  "starts_at" date,
  "ends_at" date,
  "recurrence" text,
  "recurrence_series" text,
  "recurrence_index" numeric,
  "recurrence_rule_revision" numeric,
  "recurrence_anchor_date" date,
  "smart_list" text,
  "source_id" text,
  "source_url" text,
  "manual_order" text,
  "status" text,
  "children" jsonb,
  "assignee" text,
  "notes" text,
  "evidence" text,
  "job" text,
  "rules_judge_from" date,
  "handover" text,
  "progress_6_50pm" text,
  "progress_9_34pm" text,
  "check" text,
  "check_why" text,
  "list" jsonb,
  "pursuit" text,
  "parent" jsonb,
  "made_at" timestamptz DEFAULT now(),
  "changed_at" timestamptz DEFAULT now(),
  "plain_title" text,
  "plain_detail" text,
  "waiting_on" text,
  "assignees" jsonb,
  "taken_by" text,
  "taken_at" text,
  "sent_by" text,
  "sent_at" text,
  "outcome" text,
  "result" text,
  "summary" text,
  "finished_by" text,
  "finished_at" text,
  "details" jsonb,
  "moved_from" text,
  "check_spec" jsonb,
  CONSTRAINT calendar_tasks_pkey PRIMARY KEY (id),
  CONSTRAINT calendar_tasks_priority_check CHECK (priority = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text, 'urgent'::text])),
  CONSTRAINT calendar_tasks_status_is_a_kept_status FOREIGN KEY (status) REFERENCES public.task_statuses(name) ON UPDATE CASCADE
);
-- A reply-bearing task becomes a workflow fact on entering a terminal status.
CREATE OR REPLACE TRIGGER tell_row_change AFTER INSERT ON public.calendar_tasks
  FOR EACH ROW WHEN (NEW.details ? 'told_as' AND NEW.status IN ('Done', 'Broken', 'Not needed'))
  EXECUTE FUNCTION public.record_row_change();
CREATE OR REPLACE TRIGGER tell_row_change_when_finished AFTER UPDATE ON public.calendar_tasks
  FOR EACH ROW WHEN (NEW.details ? 'told_as' AND OLD.status IS DISTINCT FROM NEW.status
    AND NEW.status IN ('Done', 'Broken', 'Not needed'))
  EXECUTE FUNCTION public.record_row_change();
-- Tables the content engine (keep-the-content-engine-writing) reads and writes, shape copied from the account's own store.
CREATE TABLE IF NOT EXISTS public.content_series (id text NOT NULL, name text NOT NULL, program_offer_ref text, cta_target text, kind text NOT NULL, CONSTRAINT content_series_pkey PRIMARY KEY (id));
CREATE TABLE IF NOT EXISTS public.series_episodes (series_id text NOT NULL, episode integer NOT NULL, source_ref text, article_id text, newsletter_section_id text, thread_post_id text, ig_post_ids jsonb NOT NULL DEFAULT '[]'::jsonb, video_identity jsonb, status text NOT NULL DEFAULT 'draft'::text, CONSTRAINT series_episodes_pkey PRIMARY KEY (series_id, episode), CONSTRAINT series_episodes_series_id_fkey FOREIGN KEY (series_id) REFERENCES public.content_series(id));
CREATE TABLE IF NOT EXISTS public.article_drafts (id text NOT NULL, title text NOT NULL, body text NOT NULL, site text NOT NULL, status text NOT NULL DEFAULT 'draft'::text, made_from text[] NOT NULL DEFAULT '{}'::text[], kept_at timestamp with time zone NOT NULL DEFAULT now(), CONSTRAINT article_drafts_pkey PRIMARY KEY (id));
CREATE TABLE IF NOT EXISTS public.article_site_destinations (site text NOT NULL, connection text NOT NULL, publish_sql text NOT NULL, written_by text NOT NULL, kept_at timestamp with time zone NOT NULL DEFAULT now(), canonical_template text, CONSTRAINT article_site_destinations_pkey PRIMARY KEY (site));
CREATE TABLE IF NOT EXISTS public.post (post_id text NOT NULL, person text NOT NULL, status text NOT NULL, value jsonb NOT NULL, updated_at timestamp with time zone NOT NULL DEFAULT now(), CONSTRAINT post_pkey PRIMARY KEY (post_id));
CREATE TABLE IF NOT EXISTS public.seeds (id text NOT NULL, words text NOT NULL, came_from jsonb NOT NULL, media jsonb, at timestamp with time zone NOT NULL, kept_at timestamp with time zone NOT NULL DEFAULT now(), CONSTRAINT seeds_pkey PRIMARY KEY (id));
CREATE TABLE IF NOT EXISTS public.search_rules (id text NOT NULL, rule text NOT NULL, applies_to text NOT NULL, value jsonb NOT NULL, why text NOT NULL, decided_by text NOT NULL, decided_at timestamp with time zone NOT NULL DEFAULT now(), CONSTRAINT search_rules_pkey PRIMARY KEY (id));
CREATE TABLE IF NOT EXISTS public.voice_verdicts (id bigint NOT NULL, at timestamp with time zone NOT NULL DEFAULT now(), model text NOT NULL, workflow text, step text, kind_of_words text, words jsonb NOT NULL, line_scores jsonb NOT NULL, score double precision, held boolean NOT NULL, his_reaction text, reacted_at timestamp with time zone, channel text, tells_broken jsonb, new_claims jsonb, not_fluent jsonb, dropped_claims jsonb, laws_broken jsonb, CONSTRAINT voice_verdicts_pkey PRIMARY KEY (id));
CREATE TABLE IF NOT EXISTS public.content_engine_wakes (wake_id text NOT NULL, woke_at timestamp with time zone NOT NULL DEFAULT now(), picked jsonb NOT NULL DEFAULT '[]'::jsonb, skipped jsonb NOT NULL DEFAULT '[]'::jsonb, CONSTRAINT content_engine_wakes_pkey PRIMARY KEY (wake_id));
CREATE TABLE IF NOT EXISTS public.content_engine_item_outcomes (item_id text NOT NULL, wake_id text NOT NULL, outcome text NOT NULL, why text NOT NULL DEFAULT ''::text, at timestamp with time zone NOT NULL DEFAULT now(), CONSTRAINT content_engine_item_outcomes_pkey PRIMARY KEY (item_id));
CREATE TABLE IF NOT EXISTS public.wf_runs (run_id text NOT NULL, workflow text NOT NULL, lane text NOT NULL DEFAULT ''::text, request text NOT NULL DEFAULT ''::text, started_by text NOT NULL DEFAULT ''::text, started_at timestamp with time zone, computer text NOT NULL DEFAULT ''::text, status text NOT NULL, waiting jsonb NOT NULL DEFAULT '[]'::jsonb, failed jsonb NOT NULL DEFAULT '[]'::jsonb, updated_at timestamp with time zone NOT NULL DEFAULT now(), seed text NOT NULL DEFAULT ''::text, CONSTRAINT wf_runs_pkey PRIMARY KEY (run_id));
CREATE INDEX IF NOT EXISTS wf_runs_named_lane_updated_idx ON public.wf_runs (lane, updated_at DESC) WHERE lane <> '';
CREATE INDEX IF NOT EXISTS wf_runs_started_by_start_idx ON public.wf_runs (started_by, started_at DESC NULLS LAST);
-- answer_rights and cancel_rights: who may answer, and who may stop, a person's wf runs (tools/workflow-host): one row per grant, deleted to revoke it.
CREATE TABLE IF NOT EXISTS public.answer_rights (person text NOT NULL, actor text NOT NULL, because text NOT NULL, set_at timestamp with time zone NOT NULL DEFAULT now(), CONSTRAINT answer_rights_pkey PRIMARY KEY (person, actor));
CREATE TABLE IF NOT EXISTS public.cancel_rights (person text NOT NULL, actor text NOT NULL, because text NOT NULL, set_at timestamp with time zone NOT NULL DEFAULT now(), CONSTRAINT cancel_rights_pkey PRIMARY KEY (person, actor));

-- piece_reference_picks: the references a creative job was built from, keyed by the made file's identity (1f: + BLAKE3 hex).
-- Written by workflow:pick-references-from-the-inspiration-library when a making run passes its file identity.
CREATE TABLE IF NOT EXISTS public.piece_reference_picks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  file_identity text NOT NULL CHECK (file_identity ~ '^1f:[0-9a-f]{64}$'),
  reference_kind text NOT NULL,
  reference_id text NOT NULL,
  url text,
  why text NOT NULL,
  picked_at timestamptz NOT NULL DEFAULT now(),
  run text
);
CREATE INDEX IF NOT EXISTS piece_reference_picks_by_identity ON public.piece_reference_picks (file_identity);
-- A loop step that reads an optional field of its item without omit_if_missing fails every firing for an item without it
-- (workflow:check-my-code-against-my-rules, hourly, Nov 28 to Dec 1 2026): a write that ADDS such a binding to a recipe is refused.
IF to_regclass('public.workflow_recipes') IS NOT NULL THEN
CREATE OR REPLACE FUNCTION unguarded_optional_loop_bindings(def jsonb, schema jsonb) RETURNS text[] LANGUAGE plpgsql IMMUTABLE AS $unguarded_loop$
DECLARE
  lp record; b jsonb; found text[] := '{}'; src text; item text; field text; items_schema jsonb; req jsonb; used jsonb;
BEGIN
  IF def IS NULL OR schema IS NULL OR jsonb_typeof(def->'steps') <> 'array' THEN RETURN found; END IF;
  FOR lp IN SELECT s->'config' AS c FROM jsonb_array_elements(def->'steps') s WHERE s->>'kind' = 'loop' LOOP
    src := lp.c #>> '{source,select,path}'; item := lp.c->>'item_var';
    CONTINUE WHEN lp.c #>> '{source,select,from}' IS DISTINCT FROM 'input' OR src IS NULL OR item IS NULL;
    items_schema := schema #> ARRAY['properties', src, 'items'];
    CONTINUE WHEN items_schema IS NULL OR jsonb_typeof(items_schema->'properties') <> 'object';
    req := coalesce(items_schema->'required', '[]'::jsonb);
    SELECT u INTO used FROM jsonb_array_elements(coalesce(def->'uses', '[]'::jsonb)) u WHERE u->>'id' = lp.c->>'definition_id' LIMIT 1;
    CONTINUE WHEN used IS NULL;
    FOR b IN SELECT v FROM jsonb_path_query(used->'steps', 'strict $.**') v
             WHERE jsonb_typeof(v) = 'object' AND v->>'$kind' = 'binding' AND v #>> '{select,from}' = 'loop' LOOP
      CONTINUE WHEN coalesce((b->>'omit_if_missing')::boolean, false) OR (b #>> '{select,path}') NOT LIKE item || '.%';
      field := split_part(b #>> '{select,path}', '.', 2);
      IF items_schema->'properties' ? field AND NOT req ? field THEN found := found || (item || '.' || field); END IF;
    END LOOP;
  END LOOP;
  RETURN found;
END $unguarded_loop$;
CREATE OR REPLACE FUNCTION refuse_unguarded_optional_loop_bindings() RETURNS trigger LANGUAGE plpgsql AS $refuse_loop$
DECLARE now_bad text[]; was_bad text[] := '{}'; fresh text[];
BEGIN
  now_bad := unguarded_optional_loop_bindings(NEW.definition, NEW.input_schema);
  IF TG_OP = 'UPDATE' THEN was_bad := unguarded_optional_loop_bindings(OLD.definition, OLD.input_schema); END IF;
  SELECT coalesce(array_agg(DISTINCT x), '{}') INTO fresh FROM unnest(now_bad) x WHERE NOT x = ANY(was_bad);
  IF cardinality(fresh) > 0 THEN
    RAISE EXCEPTION 'recipe % refused: a loop step reads % of its item, and the input schema marks that field optional, so an item without it fails the run on every firing; add omit_if_missing: true to that binding (or mark the field required)', NEW.recipe, fresh USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $refuse_loop$;
DROP TRIGGER IF EXISTS workflow_recipes_loop_item_optional_fields_guarded ON public.workflow_recipes;
CREATE TRIGGER workflow_recipes_loop_item_optional_fields_guarded BEFORE INSERT OR UPDATE OF definition, input_schema ON public.workflow_recipes FOR EACH ROW EXECUTE FUNCTION refuse_unguarded_optional_loop_bindings();
END IF;
-- A fires_when condition that reads a routed row change (where, place or change) and also reads a field no routed row-change
-- part carries can never choose: the chooser counts it unfinished for every part (workflow:write-camera-prompts-from-crossings
-- read path [kind] from Dec 13 2026 and never started; a part carries the row as after, so after.kind). The fields each routed
-- part carries are DATA here (routed_part_shapes: the columns workflow:read-my-workflows' change readers select; carry is never
-- judged), one function says which condition fields fall outside them, a write that ADDS such a field is refused, and
-- workflow:find-workflows-that-can-never-fire sweeps the ones already kept with the same function (Dec 14 2026). A recipes
-- table with no fires_when column holds no condition to check.
IF to_regclass('public.workflow_recipes') IS NOT NULL AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
    AND table_name = 'workflow_recipes' AND column_name = 'fires_when') THEN
CREATE TABLE IF NOT EXISTS public.routed_part_shapes (shape text PRIMARY KEY, marked_by text[] NOT NULL, carries text[] NOT NULL, why text NOT NULL);
INSERT INTO public.routed_part_shapes (shape, marked_by, carries, why) VALUES ('row-change', ARRAY['where','place','change'], ARRAY['where','place','change','before','after','changed','kinds'],
  'The part workflow:route-each-row-change hands tool:choose-the-workflows-that-fire for each row change: the columns its change readers (workflow:read-my-workflows readers[].changes.rows) select, carry left out because the chooser never judges it. A condition that reads any marked_by field is a row-change condition.')
  ON CONFLICT (shape) DO UPDATE SET marked_by = EXCLUDED.marked_by, carries = EXCLUDED.carries, why = EXCLUDED.why;
CREATE OR REPLACE FUNCTION public.fires_when_unreachable_fields(conditions jsonb) RETURNS TABLE (n int, label text, shape text, field text) LANGUAGE sql STABLE AS $unreachable$
  SELECT c.n::int, c.c->>'label', s.shape, f.id || ' (path ' || f.path::text || ')'
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(conditions) = 'array' THEN conditions ELSE '[]'::jsonb END) WITH ORDINALITY c(c, n)
  CROSS JOIN LATERAL (SELECT coalesce(x->>'id', '') AS id, coalesce(x->'path', jsonb_build_array(x->>'id')) AS path
                      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.c #> '{condition,fields}') = 'array' THEN c.c #> '{condition,fields}' ELSE '[]'::jsonb END) x) f
  CROSS JOIN public.routed_part_shapes s
  WHERE NOT (f.path->>0 = ANY (s.carries))
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(c.c #> '{condition,fields}') g WHERE coalesce(g->'path'->>0, g->>'id') = ANY (s.marked_by))
$unreachable$;
CREATE OR REPLACE FUNCTION public.refuse_unreachable_fires_when_fields() RETURNS trigger LANGUAGE plpgsql AS $refuse_unreachable$
DECLARE fresh text;
BEGIN
  SELECT string_agg(format('condition %s (%s) reads %s, which no routed %s part carries (it carries %s)', u.n, u.label, u.field, u.shape,
           (SELECT array_to_string(p.carries, ', ') FROM public.routed_part_shapes p WHERE p.shape = u.shape)), '; ')
    INTO fresh
    FROM public.fires_when_unreachable_fields(NEW.fires_when) u
    WHERE TG_OP = 'INSERT' OR NOT EXISTS (SELECT 1 FROM public.fires_when_unreachable_fields(OLD.fires_when) o WHERE o.label IS NOT DISTINCT FROM u.label AND o.field = u.field);
  IF fresh IS NOT NULL THEN
    RAISE EXCEPTION 'recipe % refused: %; the chooser would count it unfinished for every part and it would never fire. Read the field where the part carries it (a row''s own column is under after, e.g. ["after","kind"])', NEW.recipe, fresh USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $refuse_unreachable$;
DROP TRIGGER IF EXISTS workflow_recipes_fires_when_reads_what_parts_carry ON public.workflow_recipes;
CREATE TRIGGER workflow_recipes_fires_when_reads_what_parts_carry BEFORE INSERT OR UPDATE OF fires_when ON public.workflow_recipes FOR EACH ROW EXECUTE FUNCTION refuse_unreachable_fires_when_fields();
END IF;
-- Every table of this database tells its changes (Dec 14 2026: make-a-database-for-each-pursuit attaches record_row_change to
-- every table it makes): tell_changes_of_every_table() gives each public table that has no tell_ trigger of its own, and that
-- this login may put a trigger on, one tell_row_change trigger, and answers the tables it gave one. A table with a tell_ trigger
-- keeps its own choice (calendar_tasks tells only a new task and a finished one). A table named in tables_that_do_not_tell
-- never tells, each with its why: row_changes and kept_waiter_places (a told change, or a kept place, would be told again and
-- again) and the consent verdicts (consent_pair_verdicts, consent_material_verdicts: decided again by the grant triggers on each
-- change of their facts; the facts tell).
-- Called here for the tables made so far, and by read-it-back for the tables the later steps make.
CREATE TABLE IF NOT EXISTS public.tables_that_do_not_tell (table_name text PRIMARY KEY, why text NOT NULL);
INSERT INTO public.tables_that_do_not_tell (table_name, why) VALUES
  ('row_changes', 'the change log itself: a told change would be told again and again'),
  ('kept_waiter_places', 'each waiter keeps its place here as it tells; telling the place would move it again'),
  ('consent_pair_verdicts', 'verdicts the grant triggers decide again on each change of their facts; the facts tell'),
  ('consent_material_verdicts', 'verdicts the grant triggers decide again on each change of their facts; the facts tell')
ON CONFLICT (table_name) DO NOTHING;
CREATE OR REPLACE FUNCTION public.tell_changes_of_every_table() RETURNS SETOF text LANGUAGE plpgsql AS $tell_every_table$
DECLARE t regclass;
BEGIN
  FOR t IN SELECT c.oid::regclass FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      AND NOT EXISTS (SELECT 1 FROM public.tables_that_do_not_tell x WHERE x.table_name = c.relname) AND has_table_privilege(c.oid, 'TRIGGER')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal AND g.tgname LIKE 'tell\_%')
    ORDER BY c.relname
  LOOP
    EXECUTE format('CREATE TRIGGER tell_row_change AFTER INSERT OR DELETE OR UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION public.record_row_change()', t);
    RETURN NEXT t::text;
  END LOOP;
END $tell_every_table$;
PERFORM public.tell_changes_of_every_table();
-- A recipe is written only from what was read. A writer working from an older copy drops the steps added since, and every run
-- of that recipe then loses them. Each write that changes what a recipe does or when it runs names, in the same transaction,
-- the kept_at it read (SET LOCAL recipes.read_kept_at, or set_config('recipes.read_kept_at', value, true) in the statement);
-- a write that names none, or names a kept_at that is no longer current, is refused, and a write that drops steps names each
-- one (SET LOCAL recipes.removes_steps). A write the database makes itself on behalf of another write (a trigger's nested
-- update, such as keeping a recipe's embedded copies in step, pg_trigger_depth() above 1) is not an outside writer and is not
-- asked for a read time; every write that changes the recipe still moves kept_at, so a later writer holding the older
-- read is refused. Before (Dec 17 2026): the guard only recorded a write that named no read time, and recorded the nested
-- embedded-copy refresh as such a writer (workflow:make-one-piece-of-content-from-audience-to-publish at 9:32 and 9:49 AM CST).
IF to_regclass('public.workflow_recipes') IS NOT NULL AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
    AND table_name = 'workflow_recipes' AND column_name = 'kept_at') THEN
CREATE OR REPLACE FUNCTION public.refuse_stale_recipe_writes() RETURNS trigger LANGUAGE plpgsql AS $written_from_what_was_read$
DECLARE
  read_at text := nullif(current_setting('recipes.read_kept_at', true), '');
  said text[] := string_to_array(coalesce(nullif(current_setting('recipes.removes_steps', true), ''), ''), ',');
  removed text[];
BEGIN
  -- kept_at is when a recipe was last kept: any change to what it does or when it runs is a new keeping.
  IF NOT EXISTS (SELECT 1 FROM unnest(ARRAY['definition', 'wakes', 'fires_when', 'input_schema', 'job', 'title', 'produces', 'source']) k
                 WHERE to_jsonb(NEW) -> k IS DISTINCT FROM to_jsonb(OLD) -> k) THEN
    RETURN NEW;
  END IF;
  IF pg_trigger_depth() = 1 THEN
    IF read_at IS NULL THEN
      RAISE EXCEPTION 'recipe % refused: this write names no read time, so it could overwrite steps kept since you read it. Read the recipe''s kept_at, then in the same transaction SET LOCAL recipes.read_kept_at = ''<that kept_at>'' (or put set_config(''recipes.read_kept_at'', <that kept_at>, true) in the statement) and re-apply your change', OLD.recipe
        USING ERRCODE = 'check_violation';
    END IF;
    IF read_at::timestamptz IS DISTINCT FROM OLD.kept_at THEN
      RAISE EXCEPTION 'recipe % refused: it was kept again at % after you read it at %; read it again and re-apply your change', OLD.recipe, OLD.kept_at, read_at
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  removed := array(
    SELECT s->>'id' FROM jsonb_array_elements(coalesce(OLD.definition->'steps', '[]'::jsonb)) s
    EXCEPT
    SELECT s->>'id' FROM jsonb_array_elements(coalesce(NEW.definition->'steps', '[]'::jsonb)) s);
  IF cardinality(removed) > 0 AND NOT (removed <@ said) THEN
    RAISE EXCEPTION 'recipe % refused: this write removes step(s) % that it does not name. A write made from an older copy drops steps added since; read the recipe again and re-apply your change, or name each removal with SET LOCAL recipes.removes_steps = ''%''',
      OLD.recipe, array_to_string(array(SELECT unnest(removed) EXCEPT SELECT unnest(said)), ', '), array_to_string(removed, ',')
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.kept_at := clock_timestamp();
  RETURN NEW;
END $written_from_what_was_read$;
DROP TRIGGER IF EXISTS workflow_recipes_written_from_what_was_read ON public.workflow_recipes;
CREATE TRIGGER workflow_recipes_written_from_what_was_read BEFORE UPDATE ON public.workflow_recipes FOR EACH ROW EXECUTE FUNCTION public.refuse_stale_recipe_writes();
DROP TABLE IF EXISTS public.recipe_writes_without_read_time;
END IF;
END
$pursuit_setup$;
