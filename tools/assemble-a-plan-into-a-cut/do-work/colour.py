"""What the shot match grades toward and which recordings it leaves alone, read from the owner's rows, never typed into a request.

  the target  the owner's format colour target row: coach_settings id record:setting:colour-target~format~<owner>-<option>
              (<option> the plan's format.option, e.g. short-form), its settings->value->settings: {target, tolerance,
              clipped_share_max, limits}. A request's own `colour` overrides it; with neither, the spans move toward their pooled
              look.
  graded      a recording graded before it came to the cut: its things row in the owner's database is a finished export
              (kind render) or carries a colour_look fact or graded: true. A request's looks.graded (clip names) overrides it.
              Whatever either says, a span already within tolerance of the target gets no LUT (media-composition match-shots.mjs).

The owner is the request's `owner`, which build settles before anything is laid out (scratch.with_owner: the request's, the keep
row's --owner, else the asking run's database), so this file decides no owner of its own. The rows are read through the person's installed command (the request's files_stream.shell) with
tool:run-sql-in-my-database, as kept_facts.py reads the owner's map. With no owner or no command nothing is read, and the cut
says so in grade/colour.json.

Why (Dec 2 2026, a short-form cut v18): a graded export was graded again into dark and green, and the fix that first named the
target and the graded clips in the request would have to be remembered by every editor of every cut.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'track-and-compare-movement', 'do-work'))
import measured_facts  # noqa: E402


def owner_of(req):
    """the pursuit the cut is for, as build settled it (scratch.with_owner)"""
    owner = req.get('owner')
    return owner if owner and str(owner).replace('_', '').replace('-', '').isalnum() else None


def _ask(req, owner):
    cli = (req.get('files_stream') or {}).get('shell')
    return {'sql': [cli, 'run-a-tool', 'tool:run-sql-in-my-database', '-'], 'database': f'{owner}_for_who_runs_it'} if cli and owner else None


def target_row_id(owner, plan):
    option = ((plan or {}).get('format') or {}).get('option')
    return f'record:setting:colour-target~format~{owner}-{option}' if owner and option else None


def of_cut(req, plan, identities, run_sql=None):
    """(colour, graded clips, why) for one cut. identities: {clip: Files identity}. colour is the target row's settings (or the
    request's override, or None); graded is the set of clip names never moved; why says where each came from."""
    run_sql = run_sql or measured_facts.run_sql
    owner = owner_of(req)
    ask = _ask(req, owner)
    why = {'owner': owner}
    colour = req.get('colour')
    if colour is not None:
        why['colour'] = 'the request'
    else:
        row = target_row_id(owner, plan)
        if ask and row:
            try:
                found = run_sql(ask, "select settings->'value'->'settings' as s from public.coach_settings where id = $1", [row])
                colour = found[0]['s'] if found else None
                why['colour'] = row if colour else f'{row} is not in {ask["database"]}: spans move toward their pooled look'
            except RuntimeError as e:
                why['colour'] = f'{row} could not be read ({e}): spans move toward their pooled look'
        else:
            why['colour'] = 'no owner, format option or command to read the colour target row with: spans move toward their pooled look'
    looks = req.get('looks') or {}
    if 'graded' in looks:
        graded = {c for c in looks['graded'] if c in identities}
        why['graded'] = {c: 'the request' for c in sorted(graded)}
        return colour, graded, why
    graded, why['graded'] = set(), {}
    if ask and identities:
        try:
            rows = run_sql(ask, "select identity, kind, (facts ? 'colour_look') as look, coalesce(facts->>'graded', '') as graded "
                                "from public.things where identity in (select jsonb_array_elements_text($1::jsonb))",
                           [json.dumps(sorted(set(identities.values())))])
        except RuntimeError as e:
            rows = []
            why['graded_not_read'] = str(e)[:200]
        by_identity = {}
        for r in rows:
            if r.get('kind') == 'render' or r.get('look') in (True, 't', 'true') or r.get('graded') == 'true':
                by_identity[r['identity']] = 'a finished export (things kind render)' if r.get('kind') == 'render' else 'its things row says it is graded'
        for clip, identity in identities.items():
            if identity in by_identity:
                graded.add(clip)
                why['graded'][clip] = by_identity[identity]
    return colour, graded, why
