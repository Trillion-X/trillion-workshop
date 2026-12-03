"""Layout dry-check: a cut's graphics laid out and looked at before anything is rendered, so a layout fault is refused in seconds
instead of after a full overlay and edit render.

The request's own overlay renderer lays the events out (a stills call with the renderer's `measure` spec: its build places every
element, refusing one that leaves its title-safe margin, and draws only the asked frames, transparent). Then, from those frames:

  title-safe   no opaque pixel of a graphic outside the request's safe_zone {x0, x1, y0, y1} (the format's limits); the renderer's
               own margin refusal is passed on as it is (the element's id and box)
  final frame  nothing opaque on the cut's last frame or at its end (an element still up when the overlay ends vanishes on screen)
  face         no graphic over a person's head while that segment is on screen: each head the person reader found for the segment
               (grown upward by the caption style's place.head_rise, heads taller than place.head_max_px left out, the same head
               geometry captions are placed with)
  legs         no caption over a person's legs or feet while that segment is on screen (a caption covers the torso only): the
               captions alone are laid out at the segment's sample times and looked at over each legs box the person reader
               found for it (from the hips down, feet included)
  end margin   every event ends at least layout_check.end_margin_s before the cut's end (DATA: cut-rules.json, or the
               request's rules from a row); what is still drawn on the last frame, fades and exits included, is the final-frame
               fault above
  frames       every segment's frames and breath pauses add up to its start and to the cut's length; every event's times sit
               inside the cut

Two moments, one check (cut.py):
  plan     right after lay_out, before pictures, shot matching, people or graphics layout: the plan's own graphics (README:
           plan_graphics), moved to the cut's seconds. The `check-layout` step runs this alone, as the first thing an edit does.
  cut      the whole cut spec, before the overlay render and the edit render, with the heads and legs read for its captions.

A fault is refused with the item and its numbers (README: The layout check). Numbers are DATA: cut-rules.json layout_check
{alpha_threshold, min_px} and the request's safe_zone; nothing here knows what a graphic looks like.
"""
import re
import shutil
import time

import numpy as np
from PIL import Image

import media
from fill import Refused
from timing import shifted, times_of

# the overlay renderer's own refusal of an element outside its margin (tools/render-a-motion-graphics-overlay overlay/build.py safe_box)
RENDERER_MARGIN = re.compile(r'(?P<item>\S+) at \[(?P<box>-?[\d.]+,-?[\d.]+,-?[\d.]+,-?[\d.]+)\] leaves the title-safe area \((?P<margin>\d+)px margin\)')
STILL_SECONDS = re.compile(r'(\d+(?:\.\d+)?)\.png$')


def plan_events(lay, renderer, devices):
    """the plan's own graphics of every segment, each moved to the cut's seconds and its id prefixed by its segment's, as cut_spec
    moves them (a recorded span's graphics are in its source's seconds from the span's start, less its head handle)"""
    if not any(s.get('graphics') for s in lay['segs']):
        return []
    pg, tf = devices['plan_graphics'], renderer.time_fields
    out = []
    for row in lay['timeline']:
        i = row['seg']
        s = lay['segs'][i]
        if not s.get('graphics'):
            continue
        a = max(0.0, s['from'] - lay['edge'][i][2]) if lay['piece'][i] == 'clip' else 0.0
        ev = [shifted({k: v for k, v in g.items() if k not in pg['notes']}, -a, tf) for g in s['graphics']
              if g.get(pg['times']['key']) == pg['times']['value']]
        out += renderer.prefixed(ev, row['start'], f's{i:02d}')
    return out


def frames_faults(lay, fr, seconds=None, events=(), time_fields=None):
    """the frames that do not add up: a segment whose frames are not a whole count, a segment that does not start where the frames
    and pauses before it end, a cut whose length is not their sum, an event timed outside the cut"""
    faults, t = [], 0.0
    for row in lay['timeline']:
        i = row['seg']
        n, pause = lay['frames'][i], lay['pause'].get(i, 0)
        if not isinstance(n, int) or n < 1:
            faults.append(f'frames: segment {i} has {n!r} frames; a segment is a whole number of frames, at least one')
            continue
        t += pause * fr
        if abs(row['start'] - t) > fr / 2:
            faults.append(f'frames: segment {i} starts at {row["start"]:.3f} s but the frames and pauses before it end at {t:.3f} s')
        if abs(row['dur'] - n * fr) > 1e-3:
            faults.append(f'frames: segment {i} lasts {row["dur"]:.4f} s but its {n} frames last {n * fr:.4f} s')
        t += n * fr
    if abs(lay['seconds'] - t) > fr / 2:
        faults.append(f'frames: the cut lasts {lay["seconds"]:.3f} s but its segments and pauses add to {t:.3f} s')
    if seconds is not None and abs(seconds - lay['seconds']) > fr / 2:
        faults.append(f'frames: the cut is made {seconds:.3f} s long but its timeline is {lay["seconds"]:.3f} s')
    end = lay['seconds'] if seconds is None else seconds
    for e in events:
        ts = times_of(e, time_fields)
        if ts and (min(ts) < -1e-3 or max(ts) > end + 1e-3):
            faults.append(f'frames: {e.get("id")} is timed {min(ts):.3f}..{max(ts):.3f} s, outside the cut (0..{end:.3f} s)')
    return faults


def up_at(events, t, renderer):
    """the ids and texts of the events on screen at t (from their first time to their last plus the renderer's exit time)"""
    tf, out = renderer.time_fields, []
    for e in events:
        ts = times_of(e, tf)
        if ts and min(ts) - 1e-3 <= t <= max(ts) + renderer.exit_s + 1e-3:
            text = e.get('text')
            out.append(f'{e.get("id")}' + (f' "{str(text)[:40]}"' if text else '') + f' (timed {min(ts):.2f}..{max(ts):.2f} s)')
    return ', '.join(out) or 'no event is timed here'


def opaque(path, threshold):
    return np.asarray(Image.open(path).getchannel('A')) > threshold


def box_of(mask):
    ys, xs = np.nonzero(mask)
    return [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]


def heads_rule(req, devices):
    """(head_rise, head_max_px) of the caption style's place rule, the head geometry captions are placed clear of"""
    style = req.get('style') or (devices.get('voiced_line') or {}).get('default_style')
    place = (((devices.get('voiced_line') or {}).get('styles') or {}).get(style) or {}).get('place') or {}
    return place.get('head_rise', 0.0), place.get('head_max_px')


def check(req, renderer, rules, lay, events, work, *, moment, seconds=None, heads=None, legs=None, captions=None, devices=None):
    """{passed, moment, faults, events, stills, took_s}; refused (Refused, every fault on its own line) when any fault is found"""
    started = time.monotonic()
    lc, fr = rules['layout_check'], media.frame_s(rules)
    end = lay['seconds'] if seconds is None else seconds
    faults = frames_faults(lay, fr, seconds, events, renderer.time_fields)
    gone_by = end - lc['end_margin_s']
    for e in events:
        ts = times_of(e, renderer.time_fields)
        if ts and max(ts) > gone_by + 1e-3:
            faults.append(f'end margin: {e.get("id")} ends at {max(ts):.3f} s; it must end by {gone_by:.3f} s (the cut ends at '
                          f'{end:.3f} s; rule: layout_check.end_margin_s {lc["end_margin_s"]} s before the end)')
    stills = {}
    if events:
        last = (round(end / fr) - 1) * fr
        times = {'final': [last, end]}
        for e in events:
            ts = times_of(e, renderer.time_fields)
            if ts:
                times.setdefault('event', []).append((min(ts) + max(ts)) / 2)
        windows = {r['seg']: (r['start'], r['start'] + r['dur']) for r in lay['timeline']}
        samples = (req.get('person_reader') or {}).get('samples', 5)
        for name, found in (('face', heads), ('legs', legs if captions else None)):
            for i in (found or {}):
                if found[i] and i in windows:
                    t0, t1 = windows[i]
                    times.setdefault(name, []).extend(t0 + (k + 0.5) * (t1 - t0) / samples for k in range(samples))
        wanted = sorted({round(min(max(t, 0.0), end), 2) for ts in times.values() for t in ts})
        folder = work / 'layout-check' / moment
        ident = renderer.ident('layout', moment)
        spec = renderer.spec('measure', {'id': ident, 'duration': round(end, 3), 'events': events})
        try:
            out = renderer.render(folder, spec, ident, stills=wanted)
        except Refused as refused:
            said = str(refused)
            m = RENDERER_MARGIN.search(said)
            if not m:
                raise
            x0, y0, x1, y1 = (float(v) for v in m['box'].split(','))
            zone = req.get('safe_zone') or {}
            room = (f'; the safe zone is x {zone["x0"]}..{zone["x1"]} ({zone["x1"] - zone["x0"]} px wide; rule: the request\'s '
                    f'safe_zone, row {zone.get("row") or "none named"})') if 'x0' in zone else ''
            faults.append(f'title-safe: {m["item"]} is laid out at [{x0:.0f},{y0:.0f},{x1:.0f},{y1:.0f}], {x1 - x0:.0f} px wide and '
                          f'{y1 - y0:.0f} px tall, leaving the renderer\'s {m["margin"]} px title-safe margin{room}')
            out = None
        if out is not None:
            pngs = sorted(out.glob('*.png'), key=lambda f: float(STILL_SECONDS.search(f.name).group(1)) if STILL_SECONDS.search(f.name) else 0)
            if len(pngs) != len(wanted):
                raise Refused(f'layout check: the renderer drew {len(pngs)} stills for {len(wanted)} asked times')
            stills = {t: opaque(f, lc['alpha_threshold']) for t, f in zip(wanted, pngs)}
            faults += looked(req, renderer, events, stills, times, lay, heads, devices, lc, end, fr)
            if times.get('legs'):
                faults += legs_covered(renderer, captions, legs, times['legs'], lay, lc, end, folder, moment)
        shutil.rmtree(folder, ignore_errors=True)
    result = {'passed': not faults, 'moment': moment, 'faults': faults, 'events': len(events), 'stills': len(stills),
              'took_s': round(time.monotonic() - started, 2)}
    if faults:
        raise Refused(f'layout check ({moment}, before any render) refused {len(faults)} fault(s):\n- ' + '\n- '.join(faults))
    return result


def looked(req, renderer, events, stills, times, lay, heads, devices, lc, end, fr):
    """the faults read from the stills: pixels outside the safe zone, anything on the final frame, a graphic over a head"""
    faults, zone, min_px = [], req.get('safe_zone') or {}, lc['min_px']
    if all(k in zone for k in ('x0', 'x1', 'y0', 'y1')):
        for t, mask in stills.items():
            outside = mask.copy()
            outside[zone['y0']:zone['y1'], zone['x0']:zone['x1']] = False
            if outside.sum() > min_px:
                w0, v0, w1, v1 = box_of(mask)
                x0, y0, x1, y1 = box_of(outside)
                faults.append(f'title-safe: at {t:.2f} s the graphics span [{w0},{v0},{w1},{v1}] ({w1 - w0} px wide, {v1 - v0} px tall) and '
                              f'{int(outside.sum())} px of them sit at [{x0},{y0},{x1},{y1}], outside the safe zone '
                              f'x {zone["x0"]}..{zone["x1"]} ({zone["x1"] - zone["x0"]} px wide), y {zone["y0"]}..{zone["y1"]} '
                              f'(rule: the request\'s safe_zone, row {zone.get("row") or "none named"}); up then: {up_at(events, t, renderer)}')
    seen = [(t, stills[t]) for t in sorted({round(min(max(v, 0.0), end), 2) for v in times.get('final', [])})
            if t in stills and stills[t].sum() > min_px]
    if seen:
        t, mask = seen[0]
        x0, y0, x1, y1 = box_of(mask)
        faults.append(f'final frame: {int(mask.sum())} px are still on screen at [{x0},{y0},{x1},{y1}] at '
                      f'{" and ".join(f"{u:.2f}" for u, _ in seen)} s (the last frame and the end of a cut of {end:.3f} s); '
                      f'up then: {up_at(events, t, renderer)}; each must be gone (its exit of {renderer.exit_s} s included) '
                      f'by {end - fr:.3f} s')
    if heads:
        rise, tallest = heads_rule(req, devices or {})
        windows = {r['seg']: (r['start'], r['start'] + r['dur']) for r in lay['timeline']}
        for i, boxes in heads.items():
            if not boxes or i not in windows:
                continue
            t0, t1 = windows[i]
            found = None
            for t, mask in sorted(stills.items()):
                if found or not t0 <= t <= t1:
                    continue
                for x, y, w, h in boxes:
                    if tallest is not None and h > tallest:
                        continue
                    top = max(0, int(y - h * rise))
                    covered = int(mask[top:int(y + h), max(0, int(x)):int(x + w)].sum())
                    if covered > min_px:
                        found = f'face: at {t:.2f} s (segment {i}) graphics cover {covered} px of the head at ' \
                                f'[{x:.0f},{top},{x + w:.0f},{y + h:.0f}] (rule: graphics never cover the person; head geometry ' \
                                f'from the caption style\'s place, head_rise {rise}); up then: {up_at(events, t, renderer)}'
                        break
            if found:
                faults.append(found)
    return faults


def legs_covered(renderer, captions, legs, at, lay, lc, end, folder, moment):
    """the captions alone, laid out at the legs' sample times: one fault per segment whose captions cover a person's legs or feet"""
    wanted = sorted({round(min(max(t, 0.0), end), 2) for t in at})
    ident = renderer.ident('layout', f'{moment}-captions')
    spec = renderer.spec('measure', {'id': ident, 'duration': round(end, 3), 'events': captions})
    out = renderer.render(folder / 'captions', spec, ident, stills=wanted)
    pngs = sorted(out.glob('*.png'), key=lambda f: float(STILL_SECONDS.search(f.name).group(1)) if STILL_SECONDS.search(f.name) else 0)
    if len(pngs) != len(wanted):
        raise Refused(f'layout check: the renderer drew {len(pngs)} caption stills for {len(wanted)} asked times')
    stills = {t: opaque(f, lc['alpha_threshold']) for t, f in zip(wanted, pngs)}
    windows = {r['seg']: (r['start'], r['start'] + r['dur']) for r in lay['timeline']}
    faults = []
    for i, boxes in sorted(legs.items()):
        if not boxes or i not in windows:
            continue
        t0, t1 = windows[i]
        found = None
        for t, mask in sorted(stills.items()):
            if found or not t0 <= t <= t1:
                continue
            for x, y, w, h in boxes:
                covered = int(mask[max(0, int(y)):int(y + h), max(0, int(x)):int(x + w)].sum())
                if covered > lc['min_px']:
                    cy, cx = mask.any(axis=1).nonzero()[0], mask.any(axis=0).nonzero()[0]
                    found = (f'legs: at {t:.2f} s (segment {i}) captions at [{cx.min()},{cy.min()},{cx.max() + 1},{cy.max() + 1}] cover '
                             f'{covered} px of a person\'s legs and feet at [{x:.0f},{y:.0f},{x + w:.0f},{y + h:.0f}] (rule: a caption '
                             f'covers the torso only, never the face, legs or feet; legs from the person reader, the hips down); '
                             f'up then: {up_at(captions, t, renderer)}')
                    break
        if found:
            faults.append(found)
    return faults
