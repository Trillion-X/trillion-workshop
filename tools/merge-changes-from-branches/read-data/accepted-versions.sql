-- tools/merge-changes-from-branches/read-data/accepted-versions.sql
--
-- One row per accepted version of a thing: each release/accepted/<8 hex> ref made by `branch` (frozen by
-- ref_rule:*:release-accepted-is-frozen), read from the owner's own statements, never a second table. The statement that made
-- the ref is the seed every later workflow of the thing starts from (Brian, Dec 10 2026: one seed "is supposed to go down many
-- branches and leaves ... automatically triggered ... no one is triggering these things manually"): the row-change waiter tells
-- it, workflow:route-each-row-change chooses each workflow row whose fires_when matches a release/accepted ref made, and each
-- of those runs reads its seed here by the statement id its fact carries (after.id).
--
--   statement             the statements row that made the ref (its id; the seed's identity)
--   thing, ref, version   what was accepted: the thing's id, the ref (release/accepted/<8 hex>) and the version id it names
--   at, by, run           when, who and which workflow run marked it (the statement's detail)
--   kind, title, facts    the thing's own row, so a later workflow reads the piece without a second lookup
--   supersedes_ref, supersedes_version       the thing's accepted version before this one (null for its first): what this one
--                                            replaces, so each later workflow can act on what it made from the older one
--   superseded_by_ref, superseded_by_version the thing's next accepted version (null while this is the newest): a workflow that
--                                            started from this one and has not yet sent anything stops when it is set
--
-- A retracted or erased statement is not an accepted version. Applied to each owner database that keeps statements (the same
-- database the version layer writes); the test fixture test/owner-database.sql holds it column for column.
create or replace view public.accepted_versions as
with made as (
  select s.id as statement,
         left(substr(s.source, 5), length(s.source) - 4 - length(s.key) - 1) as thing,
         s.key as ref,
         s.after #>> '{}' as version,
         s.at,
         s.detail ->> 'by' as by,
         s.detail ->> 'run' as run
    from public.statements s
   where s.place = 'refs' and s.change = 'made' and s.key like 'release/accepted/%' and s.erased_at is null
     and not exists (select 1 from public.statements r where r.retracts = s.id)
)
select m.statement, m.thing, m.ref, m.version, m.at, m.by, m.run,
       t.kind, t.title, t.facts,
       lag(m.ref) over w as supersedes_ref,
       lag(m.version) over w as supersedes_version,
       lead(m.ref) over w as superseded_by_ref,
       lead(m.version) over w as superseded_by_version
  from made m
  left join public.things t on t.id = m.thing
window w as (partition by m.thing order by m.statement);
