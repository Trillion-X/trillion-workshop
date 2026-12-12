"""Before a piece is posted: what each place must be told about its voice, and where its end screen and cards go.

    python3 -I do-work/plan_disclosure_and_end_screen.py --request REQUEST.json     (or the request on standard input)

Nothing is read from a person's database and nothing is posted; the answer is a plan and its refusals, from the edit's own data
and the place rows of tools/social-posts/read-data/post-places.json (one row per place, which says how that place is told).

request = {
  destinations:  [place slug, ...]            the places the post goes to (youtube, tiktok, ...)
  duration_s:    seconds of the cut (else the end of the last timeline segment)
  edit, timeline, plan, beats:                 the edit's own data (a path or the JSON): edit.json (audio_graph.narration), the
                                               timeline (seg, start, dur), the plan (segments, each naming its beat) and the script's
                                               beats (id, teach). Or give voiced_spans / teaching_spans [{id, from_s, to_s}] directly.
  ctas:          [{id, target: {kind, ref?}, placements: [{surface: card|end_screen, from_s, to_s?}]}]
                 kind is next_in_series, best_for_viewer, site_link or channel. All but channel name a ref (the piece, the link).
  cta_block:     {from_s, to_s?}               where the call to action runs in the cut; the end-screen window starts there
  live:          {ref: {url, seen_live}}       what is live; a next_in_series target must be in it
  places:        the place rows (tests only; else the Workshop's own)
}

What it checks, each refusal named with its numbers:
  disclosure   a placement in a generated voice (an edit.json narration line made by the cutter's voiced-line step) means every
               place must carry its synthetic-content setting (the place row's synthetic_disclosure: setting, value); a place with
               no such setting, or whose sender does not send it yet, refuses. Without one, nothing is added.
  next_in_series   refused until its target is live (seen_live).
  end screen   a place whose row has end_screen: the window (the CTA block, held to the place's longest end screen) is at least
               min_seconds, and covers no teaching line (a segment whose script beat has teach true).
Prints {passed, refusals, problems, disclosure, end_screen, cards, settings_by_platform}; always exits 0 for a request it could read;
a request it cannot read exits 2."""
import json
import os
import sys

KINDS = ('next_in_series', 'best_for_viewer', 'site_link', 'channel')
NEEDS_REF = ('next_in_series', 'best_for_viewer', 'site_link')
HERE = os.path.dirname(os.path.abspath(__file__))
PLACES = os.path.join(HERE, '..', '..', 'social-posts', 'read-data', 'post-places.json')
GENERATED = 'voiced line'


def loaded(value):
    """a field given as a path or as the JSON itself"""
    if value is None or isinstance(value, (list, dict)):
        return value
    with open(value) as f:
        return json.load(f)


class MissingTeachingMap(ValueError):
    """An EDL needs actual beat links before its teaching overlap can be checked."""


def segment_rows(value, field):
    """Accept the legacy list/segments shape and the canonical timeline/EDL containers."""
    value = loaded(value)
    if value is None or value == {}:
        return []
    if field == 'plan' and isinstance(value, dict) and 'spine' in value:
        value = value['spine']
    if isinstance(value, dict):
        value = value.get('segments')
    if not isinstance(value, list) or any(not isinstance(row, dict) for row in value):
        raise ValueError(f'{field} must contain a segment list')
    return value


def place_rows(given):
    rows = given.get('places')
    if rows is None:
        rows = loaded(PLACES)['places']
    return {(r.get('platform') or str(r['id']).split(':', 1)[-1]): r for r in rows}


def teaching_spans(given):
    if given.get('teaching_spans') is not None:
        return given['teaching_spans']
    raw_plan = loaded(given.get('plan'))
    timeline, plan, beats = segment_rows(given.get('timeline'), 'timeline'), segment_rows(raw_plan, 'plan'), given.get('beats')
    teach = {str(b.get('id')) for b in (beats or []) if isinstance(b, dict) and b.get('teach') is True}
    if isinstance(raw_plan, dict) and 'spine' in raw_plan and not beats:
        raise MissingTeachingMap('The EDL needs the script beats or explicit teaching_spans before an end-screen overlap can be checked')
    if isinstance(raw_plan, dict) and 'spine' in raw_plan and teach:
        known = {str(b.get('id')) for b in beats if isinstance(b, dict)}
        if (not timeline or not plan or len(timeline) != len(plan)
                or any(str(row.get('beat')) not in known for row in plan)
                or any(seg.get('render_segment_id') is not None and seg['render_segment_id'] != row.get('id')
                       for seg, row in zip(timeline, plan))):
            raise MissingTeachingMap('The EDL needs complete matching beat links or explicit teaching_spans before an end-screen overlap can be checked')
    if not (timeline and plan and beats):
        return []
    spans = []
    for seg, step in zip(timeline, plan):
        if str(step.get('beat')) in teach:
            start = float(seg['start'])
            spans.append({'id': str(step['beat']), 'from_s': start, 'to_s': round(start + float(seg['dur']), 4)})
    return spans


def voiced_spans(given):
    """the segments the cutter laid a generated voice line in: each 'voiced line' narration of edit.json, matched to the timeline
    segment that starts with it"""
    if given.get('voiced_spans') is not None:
        return given['voiced_spans']
    edit, timeline = loaded(given.get('edit')), segment_rows(given.get('timeline'), 'timeline')
    if not edit:
        return []
    lines = [n for n in (edit.get('audio_graph') or {}).get('narration') or [] if str(n.get('name', '')).startswith(GENERATED)]
    spans = []
    for n in lines:
        start = float(n['start'])
        seg = min(timeline or [], key=lambda s: abs(float(s['start']) - start), default=None)
        end = round(float(seg['start']) + float(seg['dur']), 4) if seg is not None and abs(float(seg['start']) - start) <= 0.05 else start
        spans.append({'id': str(n['name']).split(':')[0], 'from_s': start, 'to_s': end})
    return spans


def plan(given):
    rows = place_rows(given)
    destinations = [str(d) for d in given.get('destinations') or []]
    refusals = []
    timeline = segment_rows(given.get('timeline'), 'timeline')
    duration = float(given['duration_s']) if given.get('duration_s') is not None else (
        round(max((float(s['start']) + float(s['dur']) for s in timeline), default=0), 4))
    if not destinations:
        refusals.append({'rule': 'destinations', 'where': 'the post', 'says': 'no place was named, so nothing is planned'})
    if duration <= 0:
        refusals.append({'rule': 'duration', 'where': 'the cut', 'says': 'the cut has no length (duration_s, or a timeline)'})
    for d in destinations:
        if d not in rows:
            refusals.append({'rule': 'place', 'where': d, 'says': f'{d} has no place row in post-places.json'})
    voices = voiced_spans(given)

    # disclosure
    disclosure = {'needed': bool(voices), 'voiced': voices, 'by_place': {}}
    settings_by_platform = {}
    for d in destinations:
        row = rows.get(d)
        if row is None:
            continue
        sd = row.get('synthetic_disclosure')
        if not voices:
            disclosure['by_place'][d] = {'set': False, 'why': 'no generated voice in the cut'}
        elif not isinstance(sd, dict) or not sd.get('setting'):
            disclosure['by_place'][d] = {'set': False, 'why': 'the place row has no synthetic_disclosure setting'}
            refusals.append({'rule': 'disclosure', 'where': d, 'says': f"the cut has a generated voice ({', '.join(v['id'] for v in voices)}) and {d} has no synthetic-content setting in its place row, so it cannot be told; leave {d} out or add the setting to its row"})
        elif sd.get('the_sender_sets_it') is not True:
            disclosure['by_place'][d] = {'set': False, 'setting': sd['setting'], 'why': 'the sender does not send this setting yet'}
            refusals.append({'rule': 'disclosure', 'where': d, 'says': f"the cut has a generated voice and {d} must carry {sd['setting']}={sd.get('value')!r}, but the sender does not send it yet (the place row says the_sender_sets_it is not true); make the sender send it, or leave {d} out"})
        else:
            disclosure['by_place'][d] = {'set': True, 'setting': sd['setting'], 'value': sd.get('value', True)}
            settings_by_platform.setdefault(d, {})[sd['setting']] = sd.get('value', True)

    # calls to action
    ctas, live = [c for c in given.get('ctas') or [] if isinstance(c, dict)], given.get('live') or {}
    for c in ctas:
        t = c.get('target') or {}
        kind, ref = t.get('kind'), t.get('ref')
        if kind not in KINDS:
            refusals.append({'rule': 'cta-target', 'where': str(c.get('id')), 'says': f"target kind {kind!r} is not one of {', '.join(KINDS)}"})
            continue
        if kind in NEEDS_REF and not ref:
            refusals.append({'rule': 'cta-target', 'where': str(c.get('id')), 'says': f'a {kind} call to action names its target (ref)'})
        if kind == 'next_in_series' and ref and not (isinstance(live.get(ref), dict) and live[ref].get('seen_live') is True):
            refusals.append({'rule': 'next-in-series-live', 'where': str(c.get('id')),
                             'says': f'next_in_series points at {ref}, which is not live yet (seen_live); it is refused until the next piece is up'})
        for p in c.get('placements') or []:
            if p.get('surface') not in ('card', 'end_screen') or not isinstance(p.get('from_s'), (int, float)) or not 0 <= p['from_s'] <= duration:
                refusals.append({'rule': 'cta-time', 'where': str(c.get('id')), 'says': f"a placement is a card or an end_screen at a second inside the cut (0 to {duration}): {json.dumps(p)}"})
    block = given.get('cta_block') or {}
    end_ctas = [(c, p) for c in ctas for p in c.get('placements') or [] if p.get('surface') == 'end_screen']

    teaching, teaching_problem = [], None
    if end_ctas and any(isinstance((rows.get(d) or {}).get('end_screen'), dict) for d in destinations):
        try:
            teaching = teaching_spans(given)
        except MissingTeachingMap as error:
            teaching_problem = str(error)
            refusals.append({'rule': 'teaching-spans', 'where': 'the cut', 'says': teaching_problem})

    end_screen, cards = {}, []
    for c in ctas:
        for p in c.get('placements') or []:
            if p.get('surface') == 'card':
                cards.append({'cta': c.get('id'), 'kind': (c.get('target') or {}).get('kind'), 'ref': (c.get('target') or {}).get('ref'), 'from_s': p['from_s']})
    for d in destinations:
        row = rows.get(d) or {}
        es = row.get('end_screen')
        if not end_ctas or not isinstance(es, dict):
            continue
        if not isinstance(block.get('from_s'), (int, float)):
            refusals.append({'rule': 'end-screen-window', 'where': d, 'says': 'the cut has end-screen elements but no cta_block (where the call to action runs)'})
            continue
        top = min(float(block['to_s']), duration) if isinstance(block.get('to_s'), (int, float)) else duration
        start = max(float(block['from_s']), top - float(es['max_seconds']))
        window = round(top - start, 4)
        problems_here = int(teaching_problem is not None)
        if window < float(es['min_seconds']):
            problems_here += 1
            refusals.append({'rule': 'end-screen-window', 'where': d, 'says': f"the {d} end screen window is {window} s ({start} to {top} s); it must be at least {es['min_seconds']} s, {round(float(es['min_seconds']) - window, 4)} s short"})
        for s in teaching:
            overlap = round(min(top, float(s['to_s'])) - max(start, float(s['from_s'])), 4)
            if overlap > 0.01:
                problems_here += 1
                refusals.append({'rule': 'end-screen-over-teaching', 'where': d, 'says': f"the {d} end screen window ({start} to {top} s) covers teaching line {s['id']} ({s['from_s']} to {s['to_s']} s) by {overlap} s; start it at or after {s['to_s']} s"})
        elements = []
        for c, p in end_ctas:
            kind = (c.get('target') or {}).get('kind')
            element = (es.get('elements') or {}).get(kind)
            if not element:
                problems_here += 1
                refusals.append({'rule': 'end-screen-element', 'where': d, 'says': f"{d} has no end-screen element for a {kind} call to action ({c.get('id')})"})
            elif not start - 0.001 <= float(p['from_s']) <= top:
                problems_here += 1
                refusals.append({'rule': 'end-screen-element', 'where': d, 'says': f"{c.get('id')} is set at {p['from_s']} s, outside the end screen window {start} to {top} s"})
            else:
                elements.append({'cta': c.get('id'), 'kind': kind, 'element': element, 'ref': (c.get('target') or {}).get('ref'),
                                 'from_s': p['from_s'], 'to_s': p.get('to_s', top)})
        end_screen[d] = {'from_s': start, 'to_s': top, 'window_s': window, 'ok': problems_here == 0, 'elements': elements, 'set_by': es.get('set_by')}
    return {'passed': not refusals, 'refusals': refusals, 'problems': [r['says'] for r in refusals], 'disclosure': disclosure,
            'end_screen': end_screen, 'cards': cards, 'settings_by_platform': settings_by_platform}


def main(argv):
    try:
        if '--request' in argv:
            with open(argv[argv.index('--request') + 1]) as f:
                given = json.load(f)
        else:
            given = json.load(sys.stdin)
        out = plan(given)
    except Exception as error:
        print(json.dumps({'error': f'{type(error).__name__}: {error}'}))
        return 2
    print(json.dumps(out))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
