"""The picture geometry of every clip of an edit: what each source is, which part of it is shown, where it lands in the frame, and how
far it is scaled, so a check can hold the cut to a scale cap and a source bitrate floor with numbers (piece_required_checks
no-upscaled-low-quality-sources: at most 1.25x, a source of at least 4 Mbps per 1080p of picture).

The cutter writes it beside the edit as geometry.json ({frame, clips: [row]}) and names it in its result (`geometry`). A row, per spine
segment of the edit.json:
  id, source (the Files identity, else the path), still (a held frame of the source), speed
  source_width, source_height, source_mbps (the video stream's bit rate, else the file's size over its length; None when neither is known)
  crop        {x, y, w, h}  the part of the source shown, in source pixels (all of it unless the segment crops)
  output      {x, y, w, h}  where it lands in the frame: contain-fit leaves bars (the box is smaller than the frame), cover-crop and a
              plain scale fill the frame
  scale       the output box's width over the crop's, and the taller of the two ratios when a plain scale stretches the picture
  zoom        the segment's ken_burns zoom (the larger of zoom_from and zoom_to), else 1
  effective_scale  scale x zoom: how many output pixels one source pixel is spread over (above 1 the picture is enlarged: soft)
  at, secs    where the clip sits on the spine, in seconds, from the frames of every spine segment before it (when every one gives frames)
The geometry follows the renderer's own order (media-composition video-compose.mjs): crop, crop_rect, reframe (a colour or blur fill_mode
contains; any other, or none, covers the frame at the given aspect), then the frame's scale; ken_burns zooms into the result. A split of
one source is drawn full frame: its row is that cell's under the split's id, and a cell's fit puts the picture in fit.inner.

usage as a program: python3 -I clip_geometry.py EDIT.json [--rebase OLD_BASE NEW_BASE] > geometry.json
  reads the sources' pictures through the URLs (or paths) the edit names; --rebase swaps the address of a Files stream that has ended
  for a running one.
"""
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

CONTAIN_NOT = ('crop', '')   # a reframe fill_mode that covers; any other value (a colour, 'blur') contains the whole picture


def picture_facts(source):
    """{width, height, mbps} of a source's first video stream, read with ffprobe; mbps from the stream's bit rate, else the file's"""
    r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                        'stream=width,height,bit_rate,duration:format=size,duration,bit_rate', '-of', 'json', str(source)],
                       capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(f'ffprobe could not read the picture of {source}: {r.stderr.strip()[-300:]}')
    d = json.loads(r.stdout or '{}')
    stream, fmt = (d.get('streams') or [{}])[0], d.get('format') or {}
    if not stream.get('width'):
        raise RuntimeError(f'{source} has no picture')
    rate = stream.get('bit_rate')
    if not rate and fmt.get('size') and fmt.get('duration'):
        rate = float(fmt['size']) * 8 / float(fmt['duration'])
    return {'width': int(stream['width']), 'height': int(stream['height']), 'mbps': round(float(rate) / 1e6, 3) if rate else None}


def identity_of(source):
    tail = str(source).rsplit('/', 1)[-1]
    return tail if tail.startswith(('1f:', '12:')) else str(source)


def row(segment, facts, frame):
    sw, sh, W, H = facts['width'], facts['height'], frame['width'], frame['height']
    x, y, cw, ch = 0.0, 0.0, float(sw), float(sh)
    if segment.get('crop'):
        c = segment['crop']
        x, y, cw, ch = float(c['x']), float(c['y']), float(c['w']), float(c['h'])
    r = segment.get('crop_rect')
    if isinstance(r, dict) and (r.get('w') or 0) > 0 and (r.get('h') or 0) > 0:
        rx, ry = min(1.0, max(0.0, float(r.get('x') or 0))), min(1.0, max(0.0, float(r.get('y') or 0)))
        x, y = x + cw * rx, y + ch * ry
        cw, ch = cw * min(1 - rx, float(r['w'])), ch * min(1 - ry, float(r['h']))
    re, fit = segment.get('reframe'), segment.get('fit')
    if isinstance(fit, dict) and isinstance(fit.get('inner'), dict):   # a fitted cell: the shown part scaled into its inner box, the rest its fill
        i = fit['inner']
        scale = max(float(i['w']) / cw, float(i['h']) / ch)
        out = {k: float(i[k]) for k in 'xywh'}
    elif re:
        aw, ah = float(re.get('aspect_w') or 9), float(re.get('aspect_h') or 16)
        fill = str(re.get('fill_mode') or '').strip()
        if fill in CONTAIN_NOT:       # cover: the largest window of the aspect inside the shown part, scaled to the frame
            wc, hc = min(cw, ch * aw / ah), min(ch, cw * ah / aw)
            x, y, cw, ch = x + (cw - wc) / 2, y + (ch - hc) / 2, wc, hc
            scale = max(W / cw, H / ch)
            out = {'x': 0.0, 'y': 0.0, 'w': float(W), 'h': float(H)}
        else:                         # contain: the whole shown part fitted inside the frame, the rest filled
            scale = min(W / cw, H / ch)
            out = {'x': (W - cw * scale) / 2, 'y': (H - ch * scale) / 2, 'w': cw * scale, 'h': ch * scale}
    else:                             # the frame's plain scale: the picture is stretched to the frame
        scale = max(W / cw, H / ch)
        out = {'x': 0.0, 'y': 0.0, 'w': float(W), 'h': float(H)}
    kb = segment.get('ken_burns') or {}
    zoom = max(float(kb.get('zoom_from') or 1), float(kb.get('zoom_to') or 1))
    rd = lambda v: round(v, 4)
    return {'id': segment.get('id'), 'source': identity_of(segment['source']), 'still': bool(segment.get('still')),
            'speed': segment.get('speed') or 1, 'source_width': sw, 'source_height': sh, 'source_mbps': facts['mbps'],
            'crop': {k: rd(v) for k, v in zip('xywh', (x, y, cw, ch))}, 'output': {k: rd(v) for k, v in out.items()},
            'scale': rd(scale), 'zoom': rd(zoom), 'effective_scale': rd(scale * zoom)}


def geometry(edit, frame, probe=picture_facts, rebase=None):
    """{frame, clips: [row]} for an edit's spine segments, each distinct source probed once (at most 8 at a time)"""
    # A split of one source is that source drawn full frame (a fitted cell when it has a fit): its row is the cell's, under the split's
    # id, so a check knows its picture box (Dec 9 2026: a cut-away showing one panel of a comparison over a blur fill was measured
    # with its fill, median L* 39.5 and chroma 3.9). A split of several cells fills the frame and has no row.
    shown = [(s, s) if s.get('source') else (s, {**s['sources'][0], 'id': s.get('id')}) for s in edit['spine']['segments']
             if s.get('source') or (s.get('kind') == 'split' and len(s.get('sources') or []) == 1 and isinstance(s['sources'][0], dict))]
    def address(s):
        return s['source'].replace(rebase[0], rebase[1], 1) if rebase else s['source']
    sources = sorted({address(s) for _, s in shown})
    with ThreadPoolExecutor(max_workers=8) as pool:
        facts = dict(zip(sources, pool.map(probe, sources)))
    placed = {id(s): (at, secs) for s, at, secs in spine_places(edit)}
    rows = []
    for segment, s in shown:
        r = row(s, facts[address(s)], frame)
        start, secs = placed[id(segment)]
        if start is not None and start == start:
            r['at'], r['secs'] = start, secs
        rows.append(r)
    return {'frame': {'width': frame['width'], 'height': frame['height']}, 'clips': rows}


def spine_places(edit):
    """[(segment, at, secs)] for every spine segment in order: its place on the spine in seconds, from the frames the edit gives every
    segment before it, so a check reading the cut at a time knows which picture box it is looking at (Dec 3 2026: the piece measure
    read a dimmed blur fill as picture, median L* 29 against the picture's 57); (None, None) from the first segment without frames on.
    The one reading of a clip's place: the geometry writes it and the cut's measures read it for an edit whose geometry has none."""
    fps = fps_of(edit)
    out, at = [], 0.0
    for s in edit['spine']['segments']:
        secs = float(s['frames']) / fps if fps and isinstance(s.get('frames'), (int, float)) else None
        out.append((s, round(at, 4), round(secs, 4)) if secs is not None and at == at else (s, None, None))
        at = at + secs if secs is not None else float('nan')
    return out


def fps_of(edit):
    """the edit's frame rate as a number ('30/1', '30000/1001' or 30), else None"""
    v = (edit.get('encode') or {}).get('fps')
    try:
        if isinstance(v, str) and '/' in v:
            a, b = v.split('/', 1)
            return float(a) / float(b)
        return float(v) if v else None
    except (TypeError, ValueError, ZeroDivisionError):
        return None


def main(argv):
    edit = json.load(open(argv[0]))
    rebase = tuple(argv[argv.index('--rebase') + 1:argv.index('--rebase') + 3]) if '--rebase' in argv else None
    frame = {'width': edit['encode']['width'], 'height': edit['encode']['height']}
    print(json.dumps(geometry(edit, frame, rebase=rebase), indent=1))


if __name__ == '__main__':
    main(sys.argv[1:])
