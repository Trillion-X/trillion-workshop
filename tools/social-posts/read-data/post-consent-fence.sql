-- The consent fence for a pursuit's post table. The policy post.consent_fence reads the post's own value: every string in it
-- is a material, the fence takes the subjects of the materials that match a material_subjects row, and refuses an unknown
-- or unexamined one. Nothing here names a pursuit, database or login: the functions are created in the database the statement runs in.
-- Applied to one pursuit database on 2026-11-21, before 12:07 CST, by hand (no owner renders it yet; see the calendar task).
-- The current consent-stack owns the refusal rules, including caption aliases, attributed quotes, structured people and
-- unexamined material. The policy uses the Boolean SECURITY DEFINER boundary below so a purpose-bound reader never needs
-- access to the private subject, alias or grant tables. Keep the older named-material helpers for existing callers, but do
-- not use their narrower rules for this policy. Apply after the owner's consent-stack; do not grant the reader those tables.
DO $apply$
BEGIN
CREATE OR REPLACE FUNCTION public.named_materials(value jsonb) RETURNS SETOF text LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp'
AS $function$
  select x #>> '{}' from jsonb_path_query(value, 'strict $.**') x where jsonb_typeof(x) = 'string'
$function$;

CREATE OR REPLACE FUNCTION public.material_refusals_post(value jsonb, pu text, su text) RETURNS TABLE(refused_subject text, refused_how text) LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp'
AS $function$
  with named as (select distinct m from named_materials(value) m),
  subjects as (
    select s.subject, s.how from material_subjects s where s.material in (select m from named)
    union all
    select 'unexamined', 'unexamined' where not exists (select 1 from material_subjects s where s.material in (select m from named))
  )
  select distinct sb.subject, sb.how from subjects sb where not pair_allowed(sb.subject, sb.how, pu, su)
$function$;

CREATE OR REPLACE FUNCTION public.material_allowed_post(value jsonb, pu text, su text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
  select not exists (select 1 from public.post_refusals_for_value(value, pu, su))
$function$;

-- Preserve the existing policy's command, roles and permissiveness while repairing its predicate.
ALTER POLICY consent_fence ON public.post
  USING (public.material_allowed_post(value, public.run_purpose(), public.run_surface()))
  WITH CHECK (public.material_allowed_post(value, public.run_purpose(), public.run_surface()));
END
$apply$;

