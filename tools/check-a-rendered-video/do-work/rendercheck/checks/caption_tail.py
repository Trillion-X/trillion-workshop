"""caption-tail: the last caption stays on screen to the end of the picture when the picture runs on after it by no more than hold_to_end_s.
The last caption is the spec event that carries word times and says its last word latest; its final box is the one the drawn overlay's
timeline places last (`boxes`, ids `<event id>-<group>-<lit words>`). The caption's end is the first overlay frame after that box appears in
which the box's area is no longer covered (alpha over alpha_threshold on at least min_cover_frac of it), measured in the drawn overlay, not
read from the spec. The picture's end is the video's length less the overlay's start. A caption that goes away tail seconds before the
picture ends fails when tail is more than tolerance_s and no more than hold_to_end_s (the person's correction, Dec 9 2026: a caption that goes
away a small moment before the clip ends should keep going to the end); a picture that runs on longer lets the caption end with its words.
Why (Dec 9 2026): a short's last caption left 0.067 s (two frames) before its picture ended and no check saw it."""
import re

import numpy as np

from drawn_spec import follows_speech      # beside the rendercheck package in do-work: one caption rule for every checker

from ..report import Finding

NAME = 'caption-tail'

OVERLAY_ONLY = True      # on a plain video (no overlay, no spec events) there is no caption to measure: an empty set, reported as a pass


def needs(ctx):
    return None if ctx.overlay and ctx.timeline else 'no overlay.mov or no timeline.json beside it'


def last_time(ev):
    return float((ev.get('ends') or ev['times'])[-1])


def run(ctx):
    c = ctx.cfg['caption_tail']
    captions = [ev for ev in ctx.spec.get('events', []) if follows_speech(ev)[0] and ev.get('times') and ev.get('id')]
    if not captions:
        return [Finding(NAME, 'INFO', 'no caption with word times in the spec: nothing to hold to the end', data={'empty_set': True})]
    last = max(captions, key=last_time)
    own = re.compile(re.escape(str(last['id'])) + r'-\d+-\d+')      # the renderer names a caption's boxes <id>-<group>-<lit words>, so another caption whose id starts with this one's is not its box
    boxes = [b for b in ctx.timeline.get('boxes', []) if own.fullmatch(str(b['id']))]
    if not boxes:
        return [Finding(NAME, 'WARN', f"the drawn overlay's timeline places no box for the last caption {last['id']!r}, so its end is not measured", data={'not_measured': True})]
    box = max(boxes, key=lambda b: b['t0'])
    alpha = ctx.overlay_alpha()
    ofps = ctx.overlay_fps()
    sx, sy = alpha.shape[2] / ctx.cfg['frame']['width'], alpha.shape[1] / ctx.cfg['frame']['height']
    x0, y0, x1, y1 = box['box']
    region = alpha[:, int(y0 * sy):max(int(y1 * sy), int(y0 * sy) + 1), int(x0 * sx):max(int(x1 * sx), int(x0 * sx) + 1)]
    covered = (region > c['alpha_threshold']).mean(axis=(1, 2)) >= c['min_cover_frac']
    start = int(round(box['t0'] * ofps))
    gone = np.flatnonzero(~covered[start:])
    end_s = (start + int(gone[0])) / ofps if len(gone) else len(covered) / ofps
    picture_end = ctx.info['duration'] - ctx.overlay_t0
    tail = picture_end - end_s
    where = f"the last caption {last['id']!r} goes away at {ctx.overlay_t0 + end_s:.2f}s and the picture runs to {ctx.overlay_t0 + picture_end:.2f}s ({tail:.2f}s later)"
    data = {'caption_end_s': ctx.overlay_t0 + end_s, 'picture_end_s': ctx.overlay_t0 + picture_end, 'tail_s': tail, 'hold_to_end_s': c['hold_to_end_s']}
    if c['tolerance_s'] < tail <= c['hold_to_end_s']:
        return [Finding(NAME, 'FAIL', f"{where}: the picture runs on by no more than {c['hold_to_end_s']:g}s, so the caption should stay to the end",
                        ctx.overlay_t0 + end_s, ctx.overlay_t0 + picture_end, data)]
    return [Finding(NAME, 'INFO', f"{where}: " + ('it holds to the end' if tail <= c['tolerance_s'] else f"more than {c['hold_to_end_s']:g}s, so it ends with its words"),
                    ctx.overlay_t0 + end_s, ctx.overlay_t0 + picture_end, data)]
