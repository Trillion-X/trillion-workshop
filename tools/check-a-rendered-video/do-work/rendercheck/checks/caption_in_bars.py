"""caption-in-bars: on a shot fitted with bars above and below its picture, a caption sits in a bar, never over the picture (the person's
correction, Jibran, Dec 11 2026: "once u p ut i thoriital and had thhose bars and had teh space to mvoe the captiosn there then do it
otherwise its blocksings whas the viewing area"; a shot that fills the frame has no bars, and its caption stays where it is).

What is measured: the drawn overlay (overlay.mov), at its own full size, frame by frame, against the cut's clip geometry the overlay was drawn
with (the spec's `geometry`, clip_geometry.py's {frame, clips: [{at, secs, output}]}, and `geometry_at_s`, where the overlay starts on the
cut). Each caption box the overlay's timeline.json names (ids `<event id>-...`) whose whole time on screen is over shots fitted with bars
(every clip's output box shorter than the frame) is judged: in each of its frames, the opaque rows (alpha over alpha_threshold) inside the
box's rows (padded by row_pad_px) must not reach into the picture's rows (the highest top to the lowest bottom of those clips). The failing
frames of one box are one finding, with its times and the rows it covers. A box shown over a shot that fills the frame for any of its time is
not judged. Staying inside the platforms' safe rectangle is the safe-zone check's job, not repeated here.

A spec with no geometry, or an overlay without its timeline, is reported as not measured, never as a pass."""
import numpy as np

from .. import media
from ..report import Finding

NAME = 'caption-in-bars'
OVERLAY_ONLY = True      # on a plain video (nothing laid over it) there is nothing of this kind to measure: an empty set, reported as a pass


def _captions(ctx, types):
    return [e for e in (ctx.spec.get('events') or []) if isinstance(e, dict) and e.get('type') in types]


def needs(ctx):
    types = ctx.cfg['caption_in_bars']['types']
    if not ctx.overlay:
        return 'no overlay.mov'
    if not _captions(ctx, types):
        return f"no event in the spec is a caption (types {', '.join(types)})"
    return None


def _pictures(geometry, at_s, height):
    """[(t0, t1, top, bottom, barred)] in the overlay's seconds and rows: where each clip puts its picture."""
    sy = height / geometry['frame']['height']
    out = []
    for clip in geometry['clips']:
        o = clip['output']
        top, bottom = o['y'] * sy, (o['y'] + o['h']) * sy
        out.append((clip['at'] - at_s, clip['at'] - at_s + clip['secs'], top, bottom, top > 0.5 and bottom < height - 0.5))
    return out


def run(ctx):
    c = ctx.cfg['caption_in_bars']
    geometry = ctx.spec.get('geometry')
    boxes = (ctx.timeline or {}).get('boxes')
    if not (isinstance(geometry, dict) and isinstance(geometry.get('clips'), list) and isinstance(geometry.get('frame'), dict)):
        return [Finding(NAME, 'WARN', "the overlay's spec holds no clip geometry, so where each shot's picture lands is not known and the captions are not measured against it",
                        data={'not_measured': True})]
    if boxes is None:
        return [Finding(NAME, 'WARN', 'the overlay has no timeline.json naming where each caption box is, so the captions are not measured against the bars',
                        data={'not_measured': True})]
    info = media.probe(ctx.overlay)
    ow, oh = info['width'], info['height']
    ofps = ctx.overlay_fps()
    k = oh / (ctx.spec.get('canvas') or [ow, oh])[1]      # the spec's canvas pixels in the overlay's pixels
    pictures = _pictures(geometry, ctx.spec.get('geometry_at_s', 0), oh)
    ids = [e.get('id') for e in _captions(ctx, c['types'])]
    judged = []      # (box id, first frame, end frame, rows y0:y1 in overlay pixels, picture top, picture bottom)
    for b in boxes:
        if not any(str(b.get('id', '')).startswith(f'{i}-') for i in ids) or len(b.get('box') or []) != 4 or 't1' not in b:
            continue
        under = [p for p in pictures if p[0] < b['t1'] and p[1] > b['t0']]
        if not under or not all(p[4] for p in under):
            continue
        y0, y1 = max(0, int(b['box'][1] * k) - c['row_pad_px']), min(oh, int(b['box'][3] * k) + c['row_pad_px'] + 1)
        judged.append((b['id'], round(b['t0'] * ofps), round(b['t1'] * ofps), y0, y1, min(p[2] for p in under), max(p[3] for p in under)))
    if not judged:
        return [Finding(NAME, 'INFO', 'no caption is shown over a shot fitted with bars, so there is nothing to move into a bar', data={'empty_set': True})]
    over, reach = {}, {}      # box id -> frames whose caption ink reaches into the picture's rows; the rows it reaches
    last = max(j[2] for j in judged)
    for i, a in enumerate(media.alpha_stream(ctx.overlay, ow, oh)):
        if i >= last:
            break
        for sid, f0, f1, y0, y1, top, bottom in judged:
            if not f0 <= i < f1:
                continue
            rows = np.nonzero((a[y0:y1] > c['alpha_threshold']).any(axis=1))[0] + y0
            inside = rows[(rows >= top) & (rows < bottom)]
            if len(inside):
                over.setdefault(sid, []).append(i)
                r0, r1 = reach.get(sid, (oh, 0))[:2]
                reach[sid] = (min(r0, int(inside[0])), max(r1, int(inside[-1]) + 1), top, bottom)
    out = []
    for sid, frames in over.items():
        r0, r1, top, bottom = reach[sid]
        out.append(Finding(NAME, 'FAIL', f"caption {sid} covers the picture of a shot fitted with bars for {len(frames)} frame(s): its ink reaches rows {r0 / k:.0f} to "
                                         f"{r1 / k:.0f} of the picture's {top / k:.0f} to {bottom / k:.0f}; it belongs in a bar",
                           ctx.overlay_t0 + frames[0] / ofps, ctx.overlay_t0 + (frames[-1] + 1) / ofps,
                           {'box': sid, 'frames': len(frames), 'ink_rows': [round(r0 / k), round(r1 / k)], 'picture_rows': [round(top / k), round(bottom / k)]}))
    out.append(Finding(NAME, 'INFO', f"{len(judged)} caption box(es) shown over shots fitted with bars measured, {len(over)} over the picture",
                       data={'judged': len(judged), 'over_picture': len(over)}))
    return out
