-- The tables, triggers and views one owner database holds for the merge tool, column for column as the owner databases
-- hold them (read from a live owner database on Dec 1 2026: statements, mentions, schemes, meanings, versions, things,
-- ref_heads, ref_holds). statements.id is generated always as identity in every owner database read (pg_attribute
-- attidentity 'a'), so a writer never names it. The meaning and mention rule tables are empty here; told_document is the
-- row as JSON.
create table public.schemes (scheme text primary key, fold_case boolean not null default false, most_things integer, words text, told_about boolean not null default false);
create table public.meanings (meaning text primary key, joins_from text, joins_to text, words text, tell_after interval, check ((joins_from is null) = (joins_to is null)));
create table public.statements (
  id bigint generated always as identity primary key, source text not null, told text not null, place text, change text, at timestamptz not null,
  recorded_at timestamptz not null default clock_timestamp(), key text, before jsonb, after jsonb, detail jsonb, meaning text,
  retracts bigint references public.statements(id), holds_from timestamptz, holds_until timestamptz, erased_at timestamptz,
  unique (source, told), check (holds_from is null or holds_until is null or holds_from < holds_until));
create table public.mentions (statement bigint not null references public.statements(id) on delete cascade, role text not null, scheme text not null, value text not null, primary key (statement, role, scheme, value));
create table public.meaning_rules (position integer, source text, place text, change text, path text, meaning text);
create table public.mention_rules (source text, place text, path text, role text, scheme text);
create function public.told_document(s public.statements) returns jsonb language sql stable as $$ select to_jsonb(s) $$;
create function public.fill_meaning() returns trigger language plpgsql as $f$
BEGIN
  IF NEW.meaning IS NULL THEN
    NEW.meaning := coalesce((SELECT r.meaning FROM meaning_rules r
      WHERE (r.source IS NULL OR r.source = NEW.source) AND (r.place IS NULL OR r.place = NEW.place)
        AND (r.change IS NULL OR r.change = NEW.change) AND (r.path IS NULL OR jsonb_path_exists(told_document(NEW), r.path::jsonpath))
      ORDER BY r.position LIMIT 1), 'unknown');
  END IF;
  IF NEW.retracts IS NOT NULL AND EXISTS (SELECT 1 FROM statements x WHERE x.id = NEW.retracts AND x.retracts IS NOT NULL) THEN
    RAISE EXCEPTION 'Statement % is itself a retraction. To undo it, tell the retracted statement again.', NEW.retracts;
  END IF;
  RETURN NEW;
END $f$;
create trigger fill_meaning before insert on public.statements for each row execute function public.fill_meaning();
create function public.fold_case() returns trigger language plpgsql as $f$
BEGIN
  IF (SELECT fold_case FROM schemes WHERE scheme = NEW.scheme) THEN NEW.value := lower(NEW.value); END IF;
  RETURN NEW;
END $f$;
create trigger fold_case before insert on public.mentions for each row execute function public.fold_case();

create table public.versions (
  id text primary key check (id ~ '^1f:[0-9a-f]{64}$'), thing text not null check (position('#' in thing) = 0), kind text not null,
  content jsonb not null, parents text[] not null default '{}', generation bigint not null default 0,
  open_conflicts integer generated always as (jsonb_array_length(jsonb_path_query_array(content, 'strict $.**."$conflict"'))) stored,
  made_by text not null, made_by_run text, note jsonb not null default '{}'::jsonb, made_at timestamptz not null default now());
create function public.versions_keep_shape() returns trigger language plpgsql as $f$
begin
  if tg_op <> 'INSERT' then
    raise exception 'A version is never changed or removed. Make a new version whose parents name %.', old.id;
  end if;
  if exists (select p from unnest(new.parents) p except select id from public.versions) then
    raise exception 'Version % names a parent this database does not hold. Fetch the parent first.', new.id;
  end if;
  new.generation := coalesce((select max(generation) + 1 from public.versions where id = any(new.parents)), 0);
  return new;
end $f$;
create trigger versions_keep_shape before insert or update or delete on public.versions for each row execute function public.versions_keep_shape();

create table public.things (
  id text primary key, kind text not null, title text not null, identity text check (identity is null or identity ~ '^1f:[0-9a-f]{64}$'),
  facts jsonb not null default '{}'::jsonb, set_by jsonb not null default '{}'::jsonb, state text not null default 'working',
  head text references public.versions(id), made_by text not null, made_at timestamptz not null default now(), changed_at timestamptz not null default now());

create view public.ref_heads as
select distinct on (s.source)
  left(substr(s.source, 5), length(s.source) - 4 - length(s.key) - 1) as thing, s.key as ref, s.source, s.told::numeric as sequence,
  (select max(x.told)::numeric from public.statements x where x.source = s.source) as last_told,
  s.after #>> '{}' as head, s.change, s.detail
from public.statements s
where s.place = 'refs' and s.change in ('made', 'moved', 'closed') and s.erased_at is null
  and not exists (select 1 from public.statements r where r.retracts = s.id)
order by s.source, s.told desc;
create view public.ref_holds as
select distinct on (s.source)
  s.source, s.key as ref, s.detail ->> 'by' as holder, s.holds_until, (s.change = 'held' and s.holds_until > now()) as held_now
from public.statements s
where s.place = 'refs' and s.change in ('held', 'released') and s.erased_at is null
  and not exists (select 1 from public.statements r where r.retracts = s.id)
order by s.source, s.told desc;

insert into public.schemes (scheme) values ('thing'), ('version'), ('actor');
insert into public.meanings (meaning) values ('ref-made'), ('ref-moved'), ('ref-held'), ('ref-released'), ('ref-closed'), ('ref-undone');
