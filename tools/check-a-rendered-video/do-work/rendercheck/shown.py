"""What a cut's edit shows the viewer, and for how long: every held, slowed or laid-over picture in a media-composition edit
(spine.segments and image_overlays), in cut seconds, judged against the limits' `seen` minimums. One reader for the render
check (checks/dwell.py) and for the cut's makers (the `shown` command, run by continue-an-existing-cut before it renders),
so what a maker refuses and what the check fails are the same measure.

Kinds (each a key of `seen`, seconds a viewer needs to see and understand that kind of thing):
  freeze   a held frame: a segment's `freeze` {mode, duration}, a split's `still` {duration}, a clip held on one frame (`still`)
  slow     a slowed stretch: a segment played below 1x as a whole (`speed`), or a dip of a `speed_ramp` (a constant-speed span
           slower than 1x and slower than the spans either side of it, as the compositor plays it: keyframe times are source
           seconds from `in`, the speed is constant until the next keyframe, video-compose.mjs rampCumulative)
  graphic  a picture laid over the cut to point something out (image_overlays: an arrow, a circle, a mark), from start to end
Shots and inserts (seen.shot, seen.insert) are the cut-placement check's; words on a graphic are dwell's reading time over seen.text.

Why (the person, Dec 9 2026 ~1:25 PM CST, about a short-form cut, its version 26): "the video was frozen for only 0.1 seconds which ...
no one can even tell what ... one is trying to demonstrate that is way too short"; and ~1:48 PM: "it's not just about pointing
graphics though": every thing a viewer is shown and must register stays on screen long enough to understand it."""

KINDS = ('freeze', 'slow', 'graphic')


def ramp_spans(ramp, in_len):
    """[(out_start, out_end, speed)] of a speed_ramp over in_len source seconds, in seconds from the clip's start on screen."""
    pts = sorted(({'t': max(0.0, float(p['t'])), 's': float(p['speed'])} for p in ramp or []
                  if isinstance(p, dict) and isinstance(p.get('t'), (int, float)) and isinstance(p.get('speed'), (int, float)) and p['speed'] > 0),
                 key=lambda p: p['t'])
    if not pts:
        return []
    if pts[0]['t'] > 0:
        pts.insert(0, {'t': 0.0, 's': pts[0]['s']})
    end = max(pts[-1]['t'], in_len if isinstance(in_len, (int, float)) else pts[-1]['t'])
    out, at = [], 0.0
    for i, p in enumerate(pts):
        nxt = pts[i + 1]['t'] if i + 1 < len(pts) else end
        if nxt <= p['t']:
            continue
        secs = (nxt - p['t']) / p['s']
        if out and out[-1][2] == p['s']:
            out[-1] = (out[-1][0], at + secs, p['s'])
        else:
            out.append((at, at + secs, p['s']))
        at += secs
    return out


def ramp_dips(spans, slow_below):
    """The spans of ramp_spans that are a slowed moment: slower than slow_below and slower than the span on each side (a clip's
    first and last span are compared with normal speed, 1x, the picture around the clip)."""
    out = []
    for i, (a, b, s) in enumerate(spans):
        before = spans[i - 1][2] if i else 1.0
        after = spans[i + 1][2] if i + 1 < len(spans) else 1.0
        if s < slow_below and s < before and s < after:
            out.append((a, b, s))
    return out


def in_edit(edit, clips, slow_below):
    """Every held, slowed or laid-over picture of a media-composition edit: [{kind, id, at, seconds, what}] in cut seconds.
    clips: the edit's shown segments as the cut-placement check lays the spine end to end ({id, start, secs, ...}, checks/cut_placement.py edit_clips)."""
    segments = [s for s in (edit.get('spine') or {}).get('segments') or [] if s.get('hidden') is not True]
    found = []
    for seg, clip in zip(segments, clips):
        cid, start, secs = clip["id"], clip["start"], clip["secs"]
        freeze = seg.get('freeze') if isinstance(seg.get('freeze'), dict) else None
        if freeze and isinstance(freeze.get('duration'), (int, float)) and freeze['duration'] > 0:
            d = float(freeze['duration'])
            found.append({'kind': 'freeze', 'id': cid, 'at': start if freeze.get('mode') == 'head' else start + secs - d, 'seconds': d,
                          'what': f'segment {cid} holds its {"first" if freeze.get("mode") == "head" else "last"} frame (freeze)'})
        if isinstance(seg.get('still'), dict):
            found.append({'kind': 'freeze', 'id': cid, 'at': start, 'seconds': secs, 'what': f'segment {cid} is a held frame (still)'})
            continue
        speed = seg.get('speed')
        if isinstance(speed, (int, float)) and 0 < speed < slow_below:
            found.append({'kind': 'slow', 'id': cid, 'at': start, 'seconds': secs, 'what': f'segment {cid} plays at {speed:g}x'})
            continue
        uniform = speed if isinstance(speed, (int, float)) and speed > 0 else 1.0
        seen_spans = set()
        for src in [seg] + [s for s in seg.get('sources') or [] if isinstance(s, dict)]:
            if not src.get('speed_ramp'):
                continue
            in_len = (src['out'] - (src.get('in') or 0.0)) if isinstance(src.get('out'), (int, float)) else secs * uniform
            for a, b, s in ramp_dips(ramp_spans(src['speed_ramp'], in_len), slow_below):
                key = (round(a / uniform, 3), round(b / uniform, 3), s)
                if key in seen_spans:
                    continue
                seen_spans.add(key)
                found.append({'kind': 'slow', 'id': cid, 'at': start + a / uniform, 'seconds': (b - a) / uniform,
                              'what': f'segment {cid} slows to {s * uniform:g}x (speed_ramp)'})
    for i, ov in enumerate(edit.get('image_overlays') or []):
        if isinstance(ov, dict) and isinstance(ov.get('start'), (int, float)) and isinstance(ov.get('end'), (int, float)):
            name = ov.get('id') or (ov.get('image_path') or '').rsplit('/', 1)[-1] or f'image overlay {i}'
            found.append({'kind': 'graphic', 'id': str(name), 'at': float(ov['start']), 'seconds': float(ov['end']) - float(ov['start']),
                          'what': f'graphic {name} laid over the cut'})
    return sorted(found, key=lambda x: x['at'])


def judged(things, seen, tolerance_s):
    """Each thing with its need (seen[kind]) and short: shown for less than it needs, beyond the tolerance."""
    return [{**t, 'need': float(seen[t['kind']]), 'short': t['seconds'] + tolerance_s < float(seen[t['kind']])} for t in things]
