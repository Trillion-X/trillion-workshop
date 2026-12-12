"""What the shot match grades toward and which recordings it leaves alone, read from the owner's rows, never typed into a request.

  the target  the owner's format colour target row: coach_settings id record:setting:colour-target~format~<owner>-<option>
              (<option> the plan's format.option, e.g. short-form), its settings->value->settings: {target, tolerance,
              clipped_share_max, limits}. A request's own `colour` overrides it; with neither, the spans move toward their pooled
              look.
  graded      a recording graded before it came to the cut: its things row in the owner's database is a finished export
              (kind render) or carries a colour_look fact or graded: true. A request's looks.graded (clip names) overrides it.
              Whatever either says, a span already within tolerance of the target gets no LUT (media-composition match-shots.mjs).

The owner is the request's `owner`, which build settles before anything is laid out (scratch.with_owner: the request's, the keep
row's --owner, else the asking run's database), so this file decides no owner of its own. The rows use the same request SQL
reader as kept_facts.py. With no owner or no reader nothing is read, and the cut says so in grade/colour.json.

Why (Dec 2 2026, a short-form cut v18): a graded export was graded again into dark and green, and the fix that first named the
target and the graded clips in the request would have to be remembered by every editor of every cut.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'track-and-compare-movement', 'do-work'))
import measured_facts  # noqa: E402
from kept_facts import sql_ask  # noqa: E402


def owner_of(req):
    """the pursuit the cut is for, as build settled it (scratch.with_owner)"""
    owner = req.get('owner')
    return owner if owner and str(owner).replace('_', '').replace('-', '').isalnum() else None


def _ask(req, owner):
    return sql_ask(req, f'{owner}_for_who_runs_it') if owner else None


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
            rows = run_sql(ask, "select identity, kind, (facts ? 'colour_look') as look, coalesce(facts->>'graded', '') as graded, "
                                "coalesce(facts->'colour'->>'transfer', '') as transfer "
                                "from public.things where identity in (select jsonb_array_elements_text($1::jsonb))",
                           [json.dumps(sorted(set(identities.values())))])
        except RuntimeError as e:
            rows = []
            why['graded_not_read'] = str(e)[:200]
        # a recording whose colour fact says its pictures are log-encoded is a camera original, never a finished export, whatever
        # other row names its bytes (Dec 9 2026: an S-Log3 original also kept as kind 'render' by a scratch keeper was left
        # undecoded as "graded" and every comparison with it refused as flat and washed out)
        log_encoded = {r['identity']: r['transfer'] for r in rows if 'log' in str(r.get('transfer') or '').lower()}
        by_identity = {}
        for r in rows:
            if r['identity'] in log_encoded:
                why.setdefault('not_graded', {})[r['identity']] =f"its colour fact says {log_encoded[r['identity']]}: a camera original"
                continue
            if r.get('kind') == 'render' or r.get('look') in (True, 't', 'true') or r.get('graded') == 'true':
                by_identity[r['identity']] = 'a finished export (things kind render)' if r.get('kind') == 'render' else 'its things row says it is graded'
        for clip, identity in identities.items():
            if identity in by_identity:
                graded.add(clip)
                why['graded'][clip] = by_identity[identity]
    return colour, graded, why


# the parts of a recording's colour fact (things.facts.colour, read from the file by media-composition recording-colour.mjs)
# the shot match reads: how its picture is encoded, so a log recording is decoded by its own curve, gamut and range
ENCODING = ('transfer', 'gamut', 'matrix', 'range', 'bits')


def encodings_of(req, identities, run_sql=None):
    """({clip: {transfer, gamut, matrix, range}} for each clip whose recording's things row carries a colour fact that names
    a transfer, why). A clip with no such fact is left out: the shot match then reads its transfer from its own code values."""
    run_sql = run_sql or measured_facts.run_sql
    ask = _ask(req, owner_of(req))
    if not ask or not identities:
        return {}, 'no owner or command to read the recordings\' colour facts with: transfers are read from code values'
    try:
        rows = run_sql(ask, "select identity, facts->'colour' as colour from public.things where identity in "
                            "(select jsonb_array_elements_text($1::jsonb)) and facts ? 'colour'",
                       [json.dumps(sorted(set(identities.values())))])
    except RuntimeError as e:
        return {}, f'the recordings\' colour facts could not be read ({str(e)[:200]}): transfers are read from code values'
    by_identity = {}
    for r in rows:
        c = r.get('colour')
        c = json.loads(c) if isinstance(c, str) else c
        if isinstance(c, dict) and c.get('transfer'):
            by_identity[r['identity']] = {k: c[k] for k in ENCODING if c.get(k)}
    found = {clip: by_identity[i] for clip, i in identities.items() if i in by_identity}
    return found, f'{len(found)} of {len(identities)} recordings carry a colour fact'


LOOKS_THAT_FIRE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'looks-that-fire.mjs')


def looks_of(req, identities, run_sql=None):
    """({clip: {look, rule, grade}} for each clip whose recording one of the owner's grade rules fires for, why). The owner's
    things rows of kind grade_rule ({look, fires_when: {condition}}, in id order) are asked of each recording's own facts by
    the formula engine (looks-that-fire.mjs); the first rule that holds names a colour_look row, whose ffmpeg_chain is the
    clip's grade: the look the shot match fits before (a log recording is decoded before it) and moves after. A request's
    own `looks` is the cut's (Plan.look_fields) and nothing is read here; a clip no rule fires for keeps no look."""
    run_sql = run_sql or measured_facts.run_sql
    if req.get('looks'):
        return {}, 'the request names its own looks'
    ask = _ask(req, owner_of(req))
    if not ask or not identities:
        return {}, 'no owner or command to read the grade rules with: no look'
    try:
        rules = run_sql(ask, "select id, facts->>'look' as look, facts->'fires_when' as fires_when from public.things "
                             "where kind = 'grade_rule' and facts ? 'look' order by id", [])
        # one identity can have several rows (its recording's, and passages or notes made from it): the recording's facts are
        # read with the others', its row (the one carrying the colour fact) first, so a later row never hides them
        records = run_sql(ask, "select identity, facts from public.things where identity in "
                               "(select jsonb_array_elements_text($1::jsonb)) order by identity, (facts ? 'colour') desc, id",
                          [json.dumps(sorted(set(identities.values())))])
    except RuntimeError as e:
        return {}, f'the grade rules could not be read ({str(e)[:200]}): no look'
    if not rules:
        return {}, 'the owner keeps no grade rule: no look'
    load = lambda v: json.loads(v) if isinstance(v, str) else v  # noqa: E731
    facts = {}
    for r in records:
        held = facts.setdefault(r['identity'], {})
        for k, v in (load(r.get('facts')) or {}).items():
            held.setdefault(k, v)
    asked = {'rules': [{'id': r['id'], 'look': r['look'], 'fires_when': load(r.get('fires_when'))} for r in rules],
             'records': [{'key': clip, 'facts': facts[i]} for clip, i in identities.items() if i in facts]}
    import subprocess
    got = subprocess.run(['node', LOOKS_THAT_FIRE], input=json.dumps(asked), capture_output=True, text=True)
    if got.returncode:
        return {}, f'the grade rules could not be asked ({got.stderr.strip()[-300:]}): no look'
    answer = json.loads(got.stdout)
    fires = answer.get('fires') or {}
    if not fires:
        unread = answer.get('unread') or []
        return {}, 'no grade rule fires for these recordings' + (
            f" (missing on the recordings: {sorted({m for u in unread for m in u['missing']})})" if unread else '')
    try:
        chains = {r['id']: r['c'] for r in run_sql(ask, "select id, facts->>'ffmpeg_chain' as c from public.things where kind = "
                                                         "'colour_look' and id in (select jsonb_array_elements_text($1::jsonb))",
                                                    [json.dumps(sorted({f['look'] for f in fires.values()}))])}
    except RuntimeError as e:
        return {}, f'the looks could not be read ({str(e)[:200]}): no look'
    found = {clip: {'look': f['look'], 'rule': f['rule'], 'grade': chains[f['look']]}
             for clip, f in fires.items() if chains.get(f['look'])}
    lost = sorted({f['look'] for f in fires.values() if not chains.get(f['look'])})
    return found, f'{len(found)} of {len(identities)} recordings take a look from a grade rule' + (
        f'; looks with no ffmpeg_chain row: {lost}' if lost else '')
