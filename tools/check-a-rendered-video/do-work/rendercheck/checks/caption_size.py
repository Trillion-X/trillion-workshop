"""caption-size: a caption is drawn at the caption style's kept size for the canvas, in a preview as in the render (the person's correction,
Dec 9 2026, about the forehand short's preview: "captions massively larger than the style"; rule grade_rule:captions-stay-at-their-kept-size).

What is measured: the drawn overlay (overlay.mov), at its own full size so one pixel is one pixel, frame by frame. In each frame the opaque pixels
(alpha over alpha_threshold) of the rows the caption occupies give a top and a bottom edge; the box height, in the video's pixels, is compared with the
style's kept height scaled to the frame: style_box_height_px x (frame height / reference_height). A frame fails when the box is more than tolerance_frac
off that. A 540p preview is judged against the same style at 540 rows, so a caption that did not scale with the canvas fails there. Adjacent failing
frames are one finding, with its times and its measured height.

Which graphics are judged: events whose type is one of the limits' types (any alignment). When the spec holds other events too, the rows each judged
caption occupies come from the overlay's timeline.json (its boxes, ids `<event id>-...`); with none the check says it did not measure. A spec with no
events says nothing of intent, so the check is skipped. One caption box is one group of words drawn as one box: the kept height is that box's."""
import numpy as np

from .. import media
from ..report import Finding
from .caption_centering import _bands, _events, _runs

NAME = 'caption-size'
OVERLAY_ONLY = True      # on a plain video (nothing laid over it) there is nothing of this kind to measure: an empty set, reported as a pass


def _judged(ctx):
    types = ctx.cfg['caption_size']['types']
    return [e for e in _events(ctx) if e.get('type') in types]


def needs(ctx):
    if not ctx.overlay:
        return 'no overlay.mov'
    if not _events(ctx):
        return 'the spec names no events, so which graphics are captions is not known'
    if not _judged(ctx):
        return f"no event in the spec is a caption (types {', '.join(ctx.cfg['caption_size']['types'])})"
    return None


def run(ctx):
    c = ctx.cfg['caption_size']
    judged = _judged(ctx)
    rest = [e for e in _events(ctx) if e not in judged]
    info = media.probe(ctx.overlay)
    ow, oh = info['width'], info['height']
    ofps = ctx.overlay_fps()
    n = max(1, round(info['duration'] * ofps))
    bands = _bands(ctx, judged, rest, c['row_pad_px'], oh, ofps, n)
    if bands is None:
        return [Finding(NAME, 'WARN', f"{len(rest)} other graphic(s) are laid over the cut and the overlay has no timeline.json saying which rows the captions occupy, so their size is not measured",
                        data={'not_measured': True})]
    k = ctx.info['width'] / ow      # the overlay's pixels in the video's pixels
    kept = c['style_box_height_px'] * ctx.info['height'] / c['reference_height']
    heights = []      # per overlay frame: the caption box's height in video pixels, None where no caption is shown
    for i, a in enumerate(media.alpha_stream(ctx.overlay, ow, oh)):
        if i >= len(bands):
            break
        band = bands[i]
        rows = np.nonzero((a[band[0]:band[1]] > c['alpha_threshold']).any(axis=1))[0] if band else []
        heights.append(None if not len(rows) else (int(rows[-1]) - int(rows[0]) + 1) * k)
    shown = [h for h in heights if h is not None]
    if not shown:
        return [Finding(NAME, 'INFO', 'no caption is drawn in the overlay, so there is no size to hold', data={'empty_set': True})]
    off = [h is not None and abs(h - kept) > c['tolerance_frac'] * kept for h in heights]
    out = []
    for i, j in _runs(off):
        got = [h for h in heights[i:j] if h is not None and abs(h - kept) > c['tolerance_frac'] * kept]
        lo, hi = min(got), max(got)
        out.append(Finding(NAME, 'FAIL', f"the caption box is {lo:.1f} to {hi:.1f}px tall for {j - i} frame(s) ({(j - i) / ofps:.2f}s); the style's kept height for this "
                                         f"{ctx.info['height']}px frame is {kept:.1f}px, and more than {c['tolerance_frac'] * 100:g}% off is a fail",
                           ctx.overlay_t0 + i / ofps, ctx.overlay_t0 + j / ofps, {'frames': j - i, 'height_px_min': round(lo, 2), 'height_px_max': round(hi, 2), 'kept_px': round(kept, 2)}))
    if not out:
        worst = max(shown, key=lambda h: abs(h - kept))
        out.append(Finding(NAME, 'INFO', f"every caption frame ({len(shown)} measured) is within {c['tolerance_frac'] * 100:g}% of the kept {kept:.1f}px (largest {worst:.1f}px)",
                           data={'frames': len(shown), 'worst_height_px': round(worst, 2), 'kept_px': round(kept, 2)}))
    return out
