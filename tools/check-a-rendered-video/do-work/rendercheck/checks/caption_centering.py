"""caption-centering: a caption meant to sit horizontally centred has the middle of its drawn (opaque) box at half the frame's width
(the person's correction, Dec 10 2026, 5:17 PM CST: "the captions are shifted left and not centered"; rule
grade_rule:boxed-video-captions-stay-centered-in-the-frame).

What is measured: the drawn overlay (overlay.mov), at its own full size so one pixel is one pixel, frame by frame. In each frame the opaque pixels
(alpha over alpha_threshold) of the rows the caption occupies give a left and a right edge; the middle between them is compared with
width / 2. A frame fails when they differ by more than tolerance_px (in the video's pixels). Adjacent failing frames are one finding, with its times
and its offset (negative is left of centre). Staying inside the platforms' safe rectangle is the safe-zone check's job, not repeated here.

Which graphics are judged: only those the spec says are centred captions, never a graphic meant to sit off centre. An event is judged when its type
is one of the limits' types and its align, if it has one, is centre. When the spec holds other events too, the rows each judged caption occupies
come from the overlay's timeline.json (its boxes, ids `<event id>-...`) and only those rows are measured; with no timeline the check says it did
not measure. A spec with no events says nothing of intent, so the check is skipped."""
import numpy as np

from .. import media
from ..report import Finding

NAME = 'caption-centering'
OVERLAY_ONLY = True      # on a plain video (nothing laid over it) there is nothing of this kind to measure: an empty set, reported as a pass
CENTRE = (None, 'center', 'centre', 'centered', 'centred')


def _events(ctx):
    return [e for e in (ctx.spec.get('events') or []) if isinstance(e, dict)]


def _is_judged(e, types):
    return e.get('type') in types and str(e.get('align') or '').lower() in [str(c or '') for c in CENTRE]


def needs(ctx):
    types = ctx.cfg['caption_centering']['types']
    if not ctx.overlay:
        return 'no overlay.mov'
    events = _events(ctx)
    if not events:
        return 'the spec names no events, so which graphics are meant to sit centred is not known'
    if not any(_is_judged(e, types) for e in events):
        return f"no event in the spec is a centred caption (types {', '.join(types)})"
    return None


def _bands(ctx, judged, rest, pad, height, ofps, n):
    """For each overlay frame, the (y0, y1) rows its centred captions occupy, or None when none is shown; None for the whole list
    when the rows cannot be told (other graphics are laid over the cut and no timeline says where the captions are)."""
    if not rest:
        return [(0, height)] * n
    boxes = (ctx.timeline or {}).get('boxes') or []
    ids = [e.get('id') for e in judged]
    mine = [b for b in boxes if any(str(b.get('id', '')).startswith(f'{i}-') for i in ids) and len(b.get('box') or []) == 4]
    if not mine:
        return None
    out = []
    for i in range(n):
        t = i / ofps
        live = [b for b in mine if b['t0'] <= t < b['t1']]
        out.append((max(0, int(min(b['box'][1] for b in live)) - pad), min(height, int(max(b['box'][3] for b in live)) + pad + 1)) if live else None)
    return out


def _runs(flags):
    out, i, n = [], 0, len(flags)
    while i < n:
        if not flags[i]:
            i += 1
            continue
        j = i
        while j < n and flags[j]:
            j += 1
        out.append((i, j))
        i = j
    return out


def run(ctx):
    c = ctx.cfg['caption_centering']
    events = _events(ctx)
    judged = [e for e in events if _is_judged(e, c['types'])]
    rest = [e for e in events if not _is_judged(e, c['types'])]
    info = media.probe(ctx.overlay)
    ow, oh = info['width'], info['height']
    ofps = ctx.overlay_fps()
    n = max(1, round(info['duration'] * ofps))
    bands = _bands(ctx, judged, rest, c['row_pad_px'], oh, ofps, n)
    if bands is None:
        return [Finding(NAME, 'WARN', f"{len(rest)} other graphic(s) are laid over the cut and the overlay has no timeline.json saying which rows the centred captions occupy, so their centring is not measured",
                        data={'not_measured': True})]
    k = ctx.info['width'] / ow      # the overlay's pixels in the video's pixels
    offsets = []      # per overlay frame: the caption's middle less the frame's middle in video pixels, None where no caption is shown
    for i, a in enumerate(media.alpha_stream(ctx.overlay, ow, oh)):
        if i >= len(bands):
            break
        band = bands[i]
        cols = np.nonzero((a[band[0]:band[1]] > c['alpha_threshold']).any(axis=0))[0] if band else []
        offsets.append(None if not len(cols) else ((int(cols[0]) + int(cols[-1]) + 1) / 2 - ow / 2) * k)
    shown = [o for o in offsets if o is not None]
    if not shown:
        return [Finding(NAME, 'INFO', 'no centred caption is drawn in the overlay, so there is nothing to centre', data={'empty_set': True})]
    off = [o is not None and abs(o) > c['tolerance_px'] for o in offsets]
    out = []
    for i, j in _runs(off):
        got = [o for o in offsets[i:j] if o is not None and abs(o) > c['tolerance_px']]
        lo, hi = min(got), max(got)
        out.append(Finding(NAME, 'FAIL', f"the centred caption sits off the middle of the {ctx.info['width']}px frame for {j - i} frame(s) ({(j - i) / ofps:.2f}s): "
                                         f"its middle is {lo:.1f} to {hi:.1f}px from the frame's middle (negative is left); more than {c['tolerance_px']:g}px is a fail",
                           ctx.overlay_t0 + i / ofps, ctx.overlay_t0 + j / ofps, {'frames': j - i, 'offset_px_min': round(lo, 2), 'offset_px_max': round(hi, 2)}))
    if not out:
        worst = max(shown, key=abs)
        out.append(Finding(NAME, 'INFO', f"every centred caption frame ({len(shown)} measured) has its middle within {c['tolerance_px']:g}px of the frame's middle (largest {worst:+.2f}px)",
                           data={'frames': len(shown), 'worst_offset_px': round(worst, 2)}))
    else:
        out.append(Finding(NAME, 'INFO', f"{len(shown)} centred caption frames measured, {sum(off)} off the middle (largest {max(shown, key=abs):+.2f}px)",
                           data={'frames': len(shown), 'off': sum(off)}))
    return out
