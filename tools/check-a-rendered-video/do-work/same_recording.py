"""One recording, one look and one framing, measured on a made cut: every span of the same recording (the same Files identity, an
upscaled stand-in counted as the recording it was made from) must carry the same grade and the same crop, scale and fill.

Why (Dec 4 2026, about 12:40 PM CST, an owner watching a short-form cut): "at about 12 s the clip is colour graded, then the same
recording after the cut has no grade" and "at about 27 s the same clip is graded again but loses the crop-to-fill it had earlier".
The cutter chose each span's layout and shot-match on its own, and swapped an upscaled copy (a new identity) in for some spans, so
one recording showed fitted with bars, cropped at 1.1x and filled at 1.78x in one cut, with two looks.

Which clip is which recording, and where it sits in the cut, come from what the cutter wrote beside the cut:
  geometry.json  {frame, clips: [{id, source, still, output {x, y, w, h}, at?, secs?}]}  where each clip's picture lands
  framing.json   {clips: [{id, source, like?, layout, zoom, upscaled?}]}  the recording each clip was cut from (source is the
                 recording before any upscaled copy; a held frame names the span it is like)
  edit.json      the spine (segments with frames), read for each clip's place when the geometry gives no at/secs
                 (assemble-a-plan-into-a-cut clip_geometry.spine_places, the one reading of a clip's place)

framing(c, ...)  value: how many recordings are shown at more than one framing. A clip's framing is the share of the frame its
                 picture fills (output w x h over the frame); clips of one recording whose shares differ by more than
                 tolerance (default 0.02) differ. detail.recordings lists every recording with each clip's share, layout, zoom
                 and place in the cut.
look(c, ...)     value: how many recordings are shown with more than one look. Each moving clip of a recording with two or more
                 clips is read at samples places (default 3, edge_s in from its ends, default 0.2 s) inside its picture box and
                 outside the overlays up then (boxes, as span_picture takes them), by media-composition match-shots.mjs --stats, the
                 same measure the grade step uses: median L*, mean chroma and the cast of the white pixels [a*, b*]. The recording
                 fails when its clips' median L* spread more than tolerance.median_L, their chroma more than tolerance.chroma, or
                 two casts lie further apart than tolerance.cast (a* b* distance). Clips shorter than min_s (default 0.5 s) and held
                 frames are not read.
"""
import json
import math
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CUTTER = HERE.parents[1] / 'assemble-a-plan-into-a-cut' / 'do-work'


class Unmeasurable(Exception):
    pass


def _loaded(value, what):
    if value is None or isinstance(value, (dict, list)):
        return value
    path = Path(value)
    if not path.is_file():
        raise Unmeasurable(f'{what} {value!r} is neither the JSON nor a file')
    return json.loads(path.read_text())


def beside(geometry, name):
    """the cutter's NAME beside its geometry.json (the cutter writes them in one folder), else None"""
    if isinstance(geometry, str) and Path(geometry).is_file():
        p = Path(geometry).with_name(name)
        return str(p) if p.is_file() else None
    return None


def placed_clips(geometry, framing=None, edit=None):
    """([{id, recording, file, still, at, end, share, output, layout, zoom, upscaled}], (W, H)) of every clip in the geometry"""
    g = _loaded(geometry, 'geometry')
    if not g or not g.get('clips'):
        raise Unmeasurable('the cutter\'s geometry.json (each clip\'s source and picture box) is needed; the request gives none')
    f = _loaded(framing, 'framing') or {}
    e = _loaded(edit, 'edit')
    W, H = float(g['frame']['width']), float(g['frame']['height'])
    decided = {r['id']: r for r in f.get('clips', [])}
    places = {}
    if any(r.get('at') is None for r in g['clips']) and e:
        if str(CUTTER) not in sys.path:
            sys.path.insert(0, str(CUTTER))
        import clip_geometry
        places = {s.get('id'): (at, secs) for s, at, secs in clip_geometry.spine_places(e)}

    def recording(cid, seen=()):
        d = decided.get(cid) or {}
        if d.get('source'):
            return d['source']
        if d.get('like') and d['like'] not in seen:
            return recording(d['like'], seen + (cid,))
        return None

    out = []
    for r in g['clips']:
        at, secs = (r.get('at'), r.get('secs')) if r.get('at') is not None else places.get(r['id'], (None, None))
        o = r.get('output') or {}
        d = decided.get(r['id']) or {}
        out.append({'id': r['id'], 'recording': recording(r['id']) or r.get('source'), 'file': r.get('source'), 'still': bool(r.get('still')),
                    'at': at, 'end': round(at + secs, 4) if at is not None and secs else None,
                    'share': round(o.get('w', W) * o.get('h', H) / (W * H), 4), 'output': o,
                    'layout': d.get('layout'), 'zoom': d.get('zoom'), 'upscaled': bool(d.get('upscaled'))})
    return out, (W, H)


def by_recording(clips):
    groups = {}
    for c in clips:
        if c['recording']:
            groups.setdefault(c['recording'], []).append(c)
    return groups


def reasons_of(edit, reasons, plan=None):
    """{span id: why} the plan or the edit gives for a span's framing: the request's framing_reasons [{segments, why}] and each spine segment's
    framing.why, and each segment of the version's plan (plan.json, {segments: [{id, composition}]}) by its composition: the plan says how the
    shot is framed and why (\"whole court for the two outcomes\"); a reason is words (at least 10 characters), never a flag"""
    given = {}
    for seg in (_loaded(plan, 'plan') or {}).get('segments') or []:
        why = str(seg.get('composition') or '').strip()
        if len(why) >= 10:
            given[str(seg.get('id'))] = 'plan: ' + why
    for r in reasons or []:
        why = str(r.get('why') or '').strip()
        for sid in r.get('segments') or []:
            if len(why) >= 10:
                given[str(sid)] = why
    for s in ((_loaded(edit, 'edit') or {}).get('spine') or {}).get('segments') or []:
        why = str((s.get('framing') or {}).get('why') or '').strip() if isinstance(s.get('framing'), dict) else ''
        if len(why) >= 10:
            given[str(s.get('id'))] = why
    return given


def framing(c, geometry, framing_json=None, edit=None, reasons=None, plan=None):
    """(count of recordings shown at more than one framing without a reason, detail). A recording whose differing clips each carry a reason
    (reasons_of) is shown at its framings on purpose: reported as reasoned, not counted."""
    tol = float(c.get('tolerance', 0.02))
    clips, frame = placed_clips(geometry, framing_json, edit)
    why = reasons_of(edit, reasons, plan)
    recordings = []
    for rec, group in by_recording(clips).items():
        shares = [x['share'] for x in group]
        differ = len(group) > 1 and max(shares) - min(shares) > tol + 1e-9
        reasoned = differ and all(x['id'] in why for x in group)
        recordings.append({'recording': rec, 'differ': differ and not reasoned, 'spread': round(max(shares) - min(shares), 4),
                           **({'reasoned': {x['id']: why[x['id']] for x in group}} if reasoned else {}),
                           'clips': [{k: x[k] for k in ('id', 'at', 'end', 'share', 'layout', 'zoom', 'upscaled', 'still')} for x in group]})
    return sum(1 for r in recordings if r['differ']), {'recordings': recordings, 'tolerance': tol, 'frame': list(frame),
                                                       'by': 'geometry.json output box share of the frame, framing.json recording'}


def _cast_distance(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1]) if a and b else 0.0


def look(c, ctx, stats, masks=lambda t: []):
    """(count of recordings shown with more than one look, detail). stats(frames) is match-shots --stats over the cut at frames
    [{at, mask}]; masks(t) the overlay masks up at t"""
    tol = c.get('tolerance') or {}
    for key in ('median_L', 'chroma', 'cast'):
        if key not in tol:
            raise Unmeasurable(f'tolerance needs {key} (tolerance holds {sorted(tol)})')
    samples, edge, min_s = int(c.get('samples', 3)), float(c.get('edge_s', 0.2)), float(c.get('min_s', 0.5))
    clips, (W, H) = placed_clips(ctx.get('geometry'), ctx.get('framing'), ctx.get('edit'))
    recordings, unplaced = [], []
    for rec, group in by_recording(clips).items():
        moving = [x for x in group if not x['still']]
        if len(moving) < 2:
            continue
        read = []
        for x in moving:
            if x['at'] is None or x['end'] is None:
                unplaced.append(x['id'])
                continue
            a, b = x['at'], x['end']
            if b - a < min_s:
                continue
            lo, hi = (a + edge, b - edge) if b - a > 2 * edge else ((a + b) / 2, (a + b) / 2)
            times = [lo + (hi - lo) * k / max(1, samples - 1) for k in range(samples)] if samples > 1 else [(a + b) / 2]
            o = x['output']
            box = [o['x'] / W, o['y'] / H, (o['x'] + o['w']) / W, (o['y'] + o['h']) / H]
            outside = [m for m in ([0, 0, 1, box[1]], [0, box[3], 1, 1], [0, box[1], box[0], box[3]], [box[2], box[1], 1, box[3]])
                       if m[2] > m[0] and m[3] > m[1]]
            st = stats([{'at': round(t, 3), 'mask': masks(t) + outside} for t in times])['stats']
            read.append({'id': x['id'], 'start_s': round(a, 3), 'end_s': round(b, 3), 'layout': x['layout'], 'upscaled': x['upscaled'],
                         'median_L': round(st['median_L'], 2), 'chroma': round(st['chroma'], 2) if st.get('chroma') is not None else None,
                         'cast': [round(v, 2) for v in st['cast']] if st.get('cast') else None})
        if len(read) < 2:
            continue
        Ls = [r['median_L'] for r in read]
        chromas = [r['chroma'] for r in read if r['chroma'] is not None]
        casts = [r['cast'] for r in read if r['cast']]
        spread = {'median_L': round(max(Ls) - min(Ls), 2), 'chroma': round(max(chromas) - min(chromas), 2) if chromas else 0.0,
                  'cast': round(max((_cast_distance(p, q) for p in casts for q in casts), default=0.0), 2)}
        over = [k for k in ('median_L', 'chroma', 'cast') if spread[k] > float(tol[k]) + 1e-9]
        recordings.append({'recording': rec, 'differ': bool(over), 'spread': spread, 'over': over, 'clips': read})
    return sum(1 for r in recordings if r['differ']), {'recordings': recordings, 'tolerance': tol, 'samples': samples,
                                                       'not_placed': unplaced, 'by': 'media-composition match-shots.mjs --stats'}


def places(kind, detail):
    """[(what, start, end)] of every clip of a recording that differs from the recording's other clips"""
    out = []
    for r in detail.get('recordings', []):
        if not r.get('differ'):
            continue
        for x in r['clips']:
            if kind == 'same_recording_framing':
                out.append((f"{x['id']} shows {r['recording'][:11]} filling {x['share']} of the frame ({x.get('layout') or 'fitted with bars'})",
                            x.get('at'), x.get('end')))
            else:
                out.append((f"{x['id']} shows {r['recording'][:11]} at L* {x['median_L']}, chroma {x['chroma']}, cast {x['cast']}",
                            x['start_s'], x['end_s']))
    return out
