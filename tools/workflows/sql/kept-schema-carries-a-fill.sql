-- tools/workflows/sql/kept-schema-carries-a-fill.sql
--
-- A workflow step that keeps rows declares it in its input, beside the shape of its answer: config.input.kept = {kind, where,
-- value_at, schema_at, fill}. Its kept rows are the things rows of `kind` (narrowed by `where`) in each owner's database the
-- map lists for the kind; `schema_at` is where in the step's input the schema those rows meet is
-- (submit.oneOf.0.properties.answer), and `fill` how rows written before a change are carried to it ({"sql": ...}, run
-- in each owner's database with $1 the kind; {} means nothing to fill).
--
-- This trigger refuses, in the write, any change to a kept step's schema that names no fill (config.input.kept.fill), so a change always says how
-- the rows already kept are carried (tightening_needs_a_fill {recipe, step}). It judges nothing else: whether the change
-- tightens, and whether the fill carries every row, is judged after the write by ai-command-center
-- .claude/hooks/kept-rows-follow-their-schema.py, which applies the fill to every owner's rows, checks them with `wf fits`
-- and puts the row back when any still misses (tightening_leaves_rows_behind {kind, field, count}).
--
-- Dec 4 2026: audience#kept in workflow:make-one-piece-of-content-from-audience-to-publish began to require blocked_by on
-- every access source; the 5 kept audience_research rows in ethos_for_who_runs_it lacked it, so each fresh run redid the
-- audience research in silence.

CREATE OR REPLACE FUNCTION public.kept_schema_changes_without_fill(old_def jsonb, new_def jsonb)
RETURNS SETOF text LANGUAGE sql IMMUTABLE AS $f$
  SELECT n.s->>'id'
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(new_def->'steps') = 'array' THEN new_def->'steps' ELSE '[]'::jsonb END) n(s)
  WHERE jsonb_typeof(n.s->'config'->'input'->'kept') = 'object'
    AND jsonb_typeof(n.s->'config'->'input'->'kept'->'fill') IS DISTINCT FROM 'object'
    AND (n.s->'config'->'input') #> string_to_array(coalesce(n.s->'config'->'input'->'kept'->>'schema_at', ''), '.')
        IS DISTINCT FROM (
          SELECT (o.s->'config'->'input') #> string_to_array(coalesce(n.s->'config'->'input'->'kept'->>'schema_at', ''), '.')
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(old_def->'steps') = 'array' THEN old_def->'steps' ELSE '[]'::jsonb END) o(s)
          WHERE o.s->>'id' = n.s->>'id' AND jsonb_typeof(o.s->'config'->'input'->'kept') = 'object'
          LIMIT 1)
$f$;

CREATE OR REPLACE FUNCTION public.refuse_kept_schema_change_without_fill()
RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE steps text;
BEGIN
  IF NEW.definition IS NULL THEN RETURN NEW; END IF;
  SELECT string_agg(s, ', ' ORDER BY s) INTO steps
  FROM kept_schema_changes_without_fill(CASE WHEN TG_OP = 'UPDATE' THEN OLD.definition END, NEW.definition) AS k(s);
  IF steps IS NOT NULL THEN
    RAISE EXCEPTION 'tightening_needs_a_fill: recipe % step % changes the schema its kept rows meet and names no config.input.kept.fill; give the fill that carries the rows already kept ({"sql": ...} with $1 the kind), or {} when nothing needs filling', NEW.recipe, steps
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $function$;

DROP TRIGGER IF EXISTS workflow_recipes_kept_schema_carries_a_fill ON public.workflow_recipes;
CREATE TRIGGER workflow_recipes_kept_schema_carries_a_fill BEFORE INSERT OR UPDATE OF definition ON public.workflow_recipes
  FOR EACH ROW EXECUTE FUNCTION refuse_kept_schema_change_without_fill();
