-- Isolated parity-test schema with only the columns used by either path.
-- The rule below is the same shared function read from the live approvals store
-- and kept in Workshop 2b8d91dd:tools/workflows/sql/approval-covers.sql.
CREATE TABLE public.workspace_records (label text NOT NULL, value jsonb);
CREATE TABLE public.approval_kind (kind text PRIMARY KEY, auto boolean NOT NULL);
CREATE TABLE public.approval_setting (
  person text NOT NULL, scope text NOT NULL, mode text NOT NULL CHECK (mode IN ('auto', 'ask')),
  PRIMARY KEY (person, scope)
);
CREATE TABLE public.use_grants (
  subject text NOT NULL, purpose text NOT NULL, recorded_at timestamptz NOT NULL, withdrawn_at timestamptz
);
CREATE TABLE public.approval_decision (
  id text PRIMARY KEY, post_id text NOT NULL, person text NOT NULL, at timestamptz NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approved', 'refused')),
  approved_how text, setting_id text, mode text, reason text, approved_by text
);

-- One rule for "may the AI keep, send or do this without asking the person". Read in this order, first decision wins:
--   1. approval_kind row for the kind of act: auto true covers it, auto false always asks.
--   2. the person's withdrawn grant for the same purpose (the last one) asks again.
--   3. approval_setting: the row for the scope, else the row for scope '*'; mode auto covers it, anything else asks.
--   4. no row: asks.
-- Returns covered (true means continue without asking), setting_id (approval_kind:<kind> or approval_setting:<person>:<scope>,
-- empty when nothing decided) and reason (words for the record). Callers still ask first for anything only the person
-- holds (a payment, a device in their hand) or that is another person's consent; this function never decides those.
CREATE OR REPLACE FUNCTION approval_covers(p_person text, p_scope text, p_kind text, p_purpose text)
RETURNS TABLE (covered boolean, setting_id text, reason text)
LANGUAGE sql STABLE AS $$
  WITH kind_row AS (SELECT k.auto FROM approval_kind k WHERE k.kind = p_kind LIMIT 1),
  set_row AS (SELECT a.scope, a.mode FROM approval_setting a
              WHERE a.person = p_person AND a.scope IN (p_scope, '*') ORDER BY (a.scope = '*') LIMIT 1),
  last_grant AS (SELECT g.withdrawn_at FROM use_grants g
                 WHERE g.subject = p_person AND g.purpose = p_purpose ORDER BY g.recorded_at DESC LIMIT 1)
  SELECT
    CASE WHEN EXISTS (SELECT 1 FROM kind_row WHERE auto = false) THEN false
         WHEN EXISTS (SELECT 1 FROM kind_row WHERE auto = true) THEN true
         WHEN (SELECT withdrawn_at FROM last_grant) IS NOT NULL THEN false
         WHEN (SELECT mode FROM set_row) = 'auto' THEN true
         ELSE false END AS covered,
    CASE WHEN EXISTS (SELECT 1 FROM kind_row) THEN 'approval_kind:' || p_kind
         WHEN EXISTS (SELECT 1 FROM set_row) THEN 'approval_setting:' || p_person || ':' || (SELECT scope FROM set_row)
         ELSE '' END AS setting_id,
    CASE WHEN EXISTS (SELECT 1 FROM kind_row WHERE auto = false) THEN 'approval_kind ' || p_kind || ' always asks'
         WHEN EXISTS (SELECT 1 FROM kind_row WHERE auto = true) THEN 'approval_kind ' || p_kind || ' is auto'
         WHEN (SELECT withdrawn_at FROM last_grant) IS NOT NULL THEN 'the grant for this purpose was withdrawn'
         WHEN (SELECT mode FROM set_row) = 'auto' THEN 'approval_setting ' || p_person || ':' || (SELECT scope FROM set_row) || ' is auto'
         WHEN EXISTS (SELECT 1 FROM set_row) THEN 'approval_setting ' || p_person || ':' || (SELECT scope FROM set_row) || ' asks'
         ELSE 'no approval_setting row for ' || p_person END AS reason
$$;
