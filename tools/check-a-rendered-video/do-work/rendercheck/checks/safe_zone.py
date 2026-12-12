"""safe-zone: every text, label and graphic laid over a vertical picture stays inside the platforms' safe zone; the picture itself is
never measured, so a picture that fills the whole frame never fails (the person's correction, Dec 9 2026: the platforms' interface covers the top, bottom
and sides of a short, so "graphics text etc" under it are hard to see; "it doesnt mean shrink the video to fit within that").

The zone is the limits' safe_zone.zone {covered: [{name, x0, y0, x1, y1, from}], x0, x1, y0, y1, frame: {width, height}, rows}: what
the platforms draw over, copied from a safe_zone row (things, kind safe_zone; all-vertical-platforms holds every platform's covered
rectangles), in the pixels of its frame and scaled to the video. x0..y1 is the one rectangle clear of all of them, where text, labels and
graphics stay (the row's own rule: "Text, labels and graphics stay inside safe.rect_px"). A box fails when it leaves that rectangle; the
finding names the covered rectangles it reaches into, if any (Dec 9 2026: a caption at x 229..850, y 406..510 reached into none of them
and passed, while it sat past x 780 under the platforms' buttons on a phone of another shape).
What is measured:
  - the drawn overlay (overlay.mov, its alpha over alpha_threshold): opaque content outside the zone on at least min_px analysis pixels
    for at least min_run_s. A connected shape covering bleed_area_frac of the frame or more is a full-frame sheet or picture laid
    over the cut on purpose, not a label, and is left out.
  - the edit the cut was rendered from (media-composition's edit.json, --edit or beside the video): each image overlay is found in
    the cut's own frame at the middle of its window by matching the image (its alpha as the mask; squared difference per pixel at
    most match_rms_max), and its opaque box there is the box measured. An image not found in the frame (a preview drawn without its
    image layers) is judged where the renderer puts it: the box the edit asks for, held inside the edit's own safe_zone as video-compose
    holds it (clip(x, x0, x1 - w)), said so. Text overlays cannot be found without a clean picture: they are judged by the edit's own safe_zone (the
    renderer holds them inside it), and named not measured when it has none.
Why (Dec 9 2026): a short's cross mark was laid top-left at x 40, y 40 of 1080x1920, under the platforms' top interface, and no
check looked at where a graphic sits against what the platforms cover."""
import math

import cv2
import numpy as np

from .. import media
from ..report import Finding

NAME = 'safe-zone'
OVERLAY_ONLY = True      # on a plain video (nothing laid over it) there is nothing of this kind to measure: an empty set, reported as a pass


def _laid(ctx):
    comp = ctx.composition or {}
    images = [(i, o) for i, o in enumerate(comp.get('image_overlays') or []) if isinstance(o, dict) and isinstance(o.get('image_path'), str)]
    texts = [(i, o) for i, o in enumerate(comp.get('text_overlays') or []) if isinstance(o, dict) and str(o.get('text') or '').strip()]
    return images, texts


EMPTY_SET = 'not the shape of picture the zone is for'      # a landscape cut is not on a vertical platform: nothing of this kind to judge, a pass


def needs(ctx):
    frame = ctx.cfg['safe_zone']['zone']['frame']
    if (ctx.info['height'] > ctx.info['width']) != (frame['height'] > frame['width']):
        return f"{EMPTY_SET}: the zone is for a {frame['width']}x{frame['height']} picture and this one is {ctx.info['width']}x{ctx.info['height']}"
    images, texts = _laid(ctx)
    return None if ctx.overlay or images or texts else 'no overlay.mov and no image or text overlay in the edit'


def covered_in(zone, width, height):
    """What the platforms draw over, each rectangle in a picture of width x height."""
    fw, fh = zone['frame']['width'], zone['frame']['height']
    return [dict(c, x0=c['x0'] * width / fw, x1=c['x1'] * width / fw, y0=c['y0'] * height / fh, y1=c['y1'] * height / fh) for c in zone['covered']]


def rect_in(zone, width, height):
    """The rectangle text, labels and graphics stay inside, in a picture of width x height."""
    fw, fh = zone['frame']['width'], zone['frame']['height']
    return zone['x0'] * width / fw, zone['y0'] * height / fh, zone['x1'] * width / fw, zone['y1'] * height / fh


def leaves(box, rect):
    """True when a box (x0, y0, x1, y1) reaches past the rectangle (x0, y0, x1, y1)."""
    return box[0] < rect[0] or box[1] < rect[1] or box[2] > rect[2] or box[3] > rect[3]


def held(x, y, w, h, zone, width, height):
    """The top-left of a w x h box asked at (x, y), held inside the edit's own safe_zone as video-compose holds an image (clip(x, x0, x1 - w))."""
    x0, y0, x1, y1 = rect_in(zone, width, height)
    return min(max(x, math.ceil(x0)), math.floor(x1) - w), min(max(y, math.ceil(y0)), math.floor(y1) - h)


def reached(box, covered):
    """The covered rectangles a box (x0, y0, x1, y1) reaches into, by name and the rows they come from."""
    x0, y0, x1, y1 = box
    return [f"{c['name']} ({', '.join(c.get('from') or [])})" for c in covered if x0 < c['x1'] and c['x0'] < x1 and y0 < c['y1'] and c['y0'] < y1]


def _zone_words(zone):
    rows = ', '.join(r.rsplit(':', 1)[-1] for r in zone.get('rows') or []) or 'none named'
    return f"rows {rows}; the safe rectangle, clear of every covered area, is x {zone['x0']:g}..{zone['x1']:g}, y {zone['y0']:g}..{zone['y1']:g} of {zone['frame']['width']}x{zone['frame']['height']}"


def _in_frame(box, scale):
    return [round(v / scale) for v in box]


def _template(o):
    """The image as the renderer lays it: scaled to width (or by scale), turned by rotate (radians, clockwise), as BGR and alpha."""
    img = cv2.imread(o['image_path'], cv2.IMREAD_UNCHANGED)
    if img is None:
        return None
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGRA)
    elif img.shape[2] == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
    h, w = img.shape[:2]
    if isinstance(o.get('width'), (int, float)):
        k = o['width'] / w
    elif isinstance(o.get('scale'), (int, float)) and o['scale'] > 0:
        k = o['scale']
    else:
        k = 1.0
    img = cv2.resize(img, (max(1, round(w * k)), max(1, round(h * k))), interpolation=cv2.INTER_AREA)
    turn = o.get('rotate')
    if isinstance(turn, (int, float)) and turn:
        h, w = img.shape[:2]
        c, s = abs(math.cos(turn)), abs(math.sin(turn))
        ow, oh = int(math.ceil(w * c + h * s)), int(math.ceil(w * s + h * c))
        m = cv2.getRotationMatrix2D((w / 2, h / 2), -math.degrees(turn), 1.0)
        m[0, 2] += ow / 2 - w / 2
        m[1, 2] += oh / 2 - h / 2
        img = cv2.warpAffine(img, m, (ow, oh), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
    return img


def _opaque_box(alpha, x, y, threshold):
    ys, xs = np.nonzero(alpha > threshold)
    if not len(xs):
        return None
    return x + int(xs.min()), y + int(ys.min()), x + int(xs.max()) + 1, y + int(ys.max()) + 1


def image_findings(ctx, c, zone):
    images, texts = _laid(ctx)
    comp = ctx.composition or {}
    enc = comp.get('encode') or {}
    vw, vh = ctx.info['width'], ctx.info['height']
    scale = vw / (enc.get('width') or vw)      # a preview of the cut is the same picture smaller
    covered = covered_in(zone, vw, vh)
    rect = rect_in(zone, vw, vh)
    own = comp.get('safe_zone') if isinstance(comp.get('safe_zone'), dict) and all(k in comp['safe_zone'] for k in ('x0', 'x1', 'y0', 'y1')) else None
    out = []
    for i, o in images:
        start = float(o.get('start') or 0.0)
        end = float(o['end']) if isinstance(o.get('end'), (int, float)) else ctx.info['duration']
        t = min((start + end) / 2, ctx.info['duration'] - 1 / ctx.fps)
        name = f"image_overlays[{i}] ({o['image_path'].rsplit('/', 1)[-1]})"
        tpl = _template(o)
        if tpl is None:
            out.append(Finding(NAME, 'WARN', f'{name}: the image cannot be read, so where it sits is not measured', start, end, {'not_measured': True}))
            continue
        if scale != 1:
            tpl = cv2.resize(tpl, (max(1, round(tpl.shape[1] * scale)), max(1, round(tpl.shape[0] * scale))), interpolation=cv2.INTER_AREA)
        frame = media.frames(ctx.preview, vw, vh, 'rgb24', ss=t, t=0.05)[0][:, :, ::-1]
        alpha = tpl[:, :, 3]
        mask = (alpha > c['alpha_threshold']).astype(np.uint8)
        box, how = None, 'asked for in the edit'
        if mask.sum() and tpl.shape[0] <= vh and tpl.shape[1] <= vw:
            diff = cv2.matchTemplate(frame.astype(np.float32), tpl[:, :, :3].astype(np.float32), cv2.TM_SQDIFF, mask=np.dstack([mask] * 3).astype(np.float32))
            best, _, at, _ = cv2.minMaxLoc(diff)
            rms = math.sqrt(max(best, 0.0) / (3 * mask.sum()))
            if rms <= c['match_rms_max']:
                box, how = _opaque_box(alpha, at[0], at[1], c['alpha_threshold']), f'found in the frame at {t:.2f}s'
        if box is None:
            if not all(isinstance(o.get(k), (int, float)) for k in ('x', 'y')):
                out.append(Finding(NAME, 'WARN', f'{name}: not found in the frame and placed by an expression, so where it sits is not measured',
                                   start, end, {'not_measured': True}))
                continue
            x, y = round(o['x'] * scale), round(o['y'] * scale)
            if own:
                x, y = held(x, y, tpl.shape[1], tpl.shape[0], {**own, 'frame': own.get('frame') or {'width': vw / scale, 'height': vh / scale}}, vw, vh)
                how = "asked for in the edit, held inside the edit's own safe_zone as the renderer holds it"
            box = _opaque_box(alpha, x, y, c['alpha_threshold'])
        under = reached(box, covered)
        where = f'{name} at {_in_frame(box, vw / zone["frame"]["width"])} ({how})'
        data = {'item': name, 'box_frame_px': _in_frame(box, vw / zone['frame']['width']), 'under': under, 'how': how}
        if leaves(box, rect):
            reach = f", reaching under {'; '.join(under)}" if under else ''
            out.append(Finding(NAME, 'FAIL', f"{where} leaves the safe rectangle{reach}: text, labels and graphics stay inside it ({_zone_words(zone)})", start, end, data))
        else:
            out.append(Finding(NAME, 'INFO', f'{where} is inside the safe rectangle ({_zone_words(zone)})', start, end, data))
    if texts:
        frame = (own or {}).get('frame') or zone['frame']
        inside = own and not leaves((own['x0'], own['y0'], own['x1'], own['y1']), rect_in(zone, frame['width'], frame['height']))
        names = ', '.join(f'text_overlays[{i}]' for i, _ in texts)
        if inside:
            out.append(Finding(NAME, 'INFO', f"{names}: held by the renderer inside the edit's own safe_zone, which is inside the safe rectangle ({_zone_words(zone)})"))
        else:
            out.append(Finding(NAME, 'WARN', f"{names}: text cannot be found in the frame without a clean picture and the edit names no safe_zone inside the safe rectangle ({_zone_words(zone)}), so where it sits is not measured",
                               data={'not_measured': True}))
    return out


def _drop_bleed(mask, area_frac):
    n, lab, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=8)
    big = [i for i in range(1, n) if stats[i, cv2.CC_STAT_AREA] >= area_frac * mask.size]
    return mask & ~np.isin(lab, big) if big else mask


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


def overlay_findings(ctx, c, zone):
    a = ctx.overlay_alpha()
    n, h, w = a.shape
    covered = covered_in(zone, w, h)
    x0, y0, x1, y1 = rect_in(zone, w, h)
    under = np.ones((h, w), bool)      # every pixel outside the safe rectangle
    under[math.ceil(y0):math.floor(y1), math.ceil(x0):math.floor(x1)] = False
    ofps = ctx.overlay_fps()
    counts = np.zeros(n, int)
    boxes = [None] * n
    for i in range(n):
        outside = _drop_bleed(a[i] > c['alpha_threshold'], c['bleed_area_frac']) & under
        counts[i] = int(outside.sum())
        if counts[i]:
            ys, xs = np.nonzero(outside)
            boxes[i] = (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)
    out = []
    to_x, to_y = zone['frame']['width'] / w, zone['frame']['height'] / h      # the analysis size need not keep the frame's shape (480x270 for a 1080x1920 overlay)
    for i, j in _runs(counts >= c['min_px']):
        if (j - i) / ofps < c['min_run_s']:
            continue
        got = [b for b in boxes[i:j] if b]
        box = (min(b[0] for b in got), min(b[1] for b in got), max(b[2] for b in got), max(b[3] for b in got))
        frame_box = [round(box[0] * to_x), round(box[1] * to_y), round(box[2] * to_x), round(box[3] * to_y)]
        names = reached(box, covered)
        reach = f", reaching under {'; '.join(names)}" if names else ''
        out.append(Finding(NAME, 'FAIL', f"drawn overlay content at {frame_box} (frame px) leaves the safe rectangle for {(j - i) / ofps:.1f}s{reach}: "
                                         f"text, labels and graphics stay inside it ({_zone_words(zone)})",
                           ctx.overlay_t0 + i / ofps, ctx.overlay_t0 + j / ofps, {'box_frame_px': frame_box, 'under': names, 'max_px': int(counts[i:j].max())}))
    if not out:
        out.append(Finding(NAME, 'INFO', f'every drawn overlay element is inside the safe rectangle ({_zone_words(zone)})'))
    return out


def run(ctx):
    c = ctx.cfg['safe_zone']
    zone = c['zone']
    out = image_findings(ctx, c, zone)
    if ctx.overlay:
        out += overlay_findings(ctx, c, zone)
    return sorted(out, key=lambda f: (f.t is None, f.t or 0.0))
