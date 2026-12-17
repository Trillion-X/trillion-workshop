#!/usr/bin/env python3
"""frame-the-whole-movement-in-view: keeps the whole movement inside the picture on every frame of a shot.

The law (video_style_laws the-whole-movement-stays-in-view): the number of frames where the subject's box or its
implement's box crosses the picture edge is 0. The layouts are the request's rows, tried in the request's order:

  measure  (request command) detects the subject and its implement on every sampled frame of each shot and writes the boxes
                     (out/boxes.json). A subject is the largest box of the subject class; an implement box counts when it
                     is near the subject box.
  gate     (request command) reads framing.json; exits 1 unless the gate passes, so the workflow goes back to the choice.
  choose   (request command) for each shot, every layout's window and the frames whose boxes cross that window's edge. The layout
                     picked is the first in the request's order with 0 such frames and no missing subject measurements.
                     Writes out/framing.json with separate out_of_view_frames and undetected_frames counts; both must be 0.
                     A shot with no passing layout is named and fails, without changing another shot's passing layout.

A layout is {name, aspect, sizing}: sizing 'full-height' is the whole source height at that aspect (its zoom is
out_h / window_h and must not exceed max_zoom); sizing 'at-zoom' is the part of the source the output shows at the layout's
zoom (output width and height over zoom, each cut to the source), fitted inside the output: it fills the output when the
source is big enough, else leaves the least bars that zoom allows ('at-max-zoom' is at-zoom at max_zoom); sizing 'around-movement' is the smallest window at that aspect that holds
the shot's whole extent plus margin, capped at the source; sizing 'follow' is a window at that aspect per frame, holding
the boxes of the frames within follow_window_frames of it, so it moves and widens with the movement.
A static layout may give pan_max_per_s (a share of the source width per second): when its window, placed once, does not hold
every box, the same window slides sideways along the least path that holds every box and moves no faster than that, and the
candidate carries the path (pan: [[t, x], ...], t in seconds from the shot's start). The request's edge_margin (default 0) is
the share of a window's width and height each box keeps clear of its edges.

The request's command is measure or choose. Run it under taskpolicy, one at a time. measure waits while the 1-minute load is
LOAD_CEILING or more, checking every LOAD_CHECK_S, and refuses only after LOAD_WAIT_S.
"""
import argparse
import json
import os
import subprocess
import sys

import numpy as np
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

LOAD_CEILING = 120.0
LOAD_WAIT_S = 1800.0  # a busy Mac is a wait, not a failure: refusing at once failed 26 of 30 clips of one batch
LOAD_CHECK_S = 15.0   # (Nov 29 2026) while another batch was measuring; the 1-minute load passes 120 in short spikes
DETECT_SCALE = 0.5


def _guard_load(loadavg=os.getloadavg, sleep=None, clock=None):
    import time
    sleep, clock = sleep or time.sleep, clock or time.monotonic
    until = clock() + LOAD_WAIT_S
    load = loadavg()[0]
    while load >= LOAD_CEILING:
        if clock() >= until:
            raise SystemExit(f'load {load:.0f} stayed at or above {LOAD_CEILING:.0f} for {LOAD_WAIT_S / 60:.0f} minutes; '
                             'run again when the Mac is quieter')
        sleep(LOAD_CHECK_S)
        load = loadavg()[0]


def _read(path):
    with open(path) as f:
        return json.load(f)


def _write(path, data):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, 'w') as f:
        json.dump(data, f, indent=1)


def source_size(video):
    out = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
                          '-of', 'csv=p=0', video], capture_output=True, text=True, check=True).stdout.strip()
    w, h = out.split(',')[:2]
    return int(w), int(h)


def _frames(video, start, duration, sample_fps, width, height):
    size = width * height * 3
    proc = subprocess.Popen([FFMPEG, '-v', 'error', '-ss', str(start), '-t', str(duration), '-i', video,
                             '-vf', f'fps={sample_fps},scale={width}:{height}', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-'],
                            stdout=subprocess.PIPE)
    try:
        while True:
            raw = proc.stdout.read(size)
            if len(raw) < size:
                break
            yield np.frombuffer(raw, np.uint8).reshape(height, width, 3).copy()
    finally:
        proc.stdout.close()
        if proc.wait() != 0:
            raise RuntimeError(f'ffmpeg could not decode {video} from {start}s')


def frame_boxes(result, subject_class, implement_class, conf, scale, near):
    """Subject box (largest subject-class box) and the union with implement-class boxes near it, in source pixels, or None."""
    if result.boxes is None or not len(result.boxes):
        return None
    cls = result.boxes.cls.cpu().numpy()
    xy = result.boxes.xyxy.cpu().numpy() / scale
    people = xy[(cls == subject_class)]
    if not len(people):
        return None
    subject = people[np.argmax((people[:, 2] - people[:, 0]) * (people[:, 3] - people[:, 1]))]
    parts = [subject]
    for box in xy[cls == implement_class]:
        if box[0] < subject[2] + near and box[2] > subject[0] - near:
            parts.append(box)
    stacked = np.array(parts)
    return {'subject': [float(v) for v in subject],
            'extent': [float(stacked[:, 0].min()), float(stacked[:, 1].min()), float(stacked[:, 2].max()), float(stacked[:, 3].max())]}


def reading(request, src_w, src_h):
    """What to decode and at what size. request['read'] (optional) is a smaller copy of the same recording on the same times;
    the detector sees at most imgsz pixels, so a copy no larger than DETECT_SCALE of the source is read at its own size and the
    boxes are put back in the source's pixels. Every frame of the original was decoded to sample 6 a second: 190 of a short's
    200 s movement measure was outside any program (Dec 3 2026). With no copy, a copy of another shape, or a larger one,
    nothing changes."""
    w, h = int(src_w * DETECT_SCALE), int(src_h * DETECT_SCALE)
    if request.get('read') and request['read'] != request['video']:
        read_w, read_h = source_size(request['read'])
        if read_w <= w and abs(read_w / read_h - src_w / src_h) < 0.01:
            return request['read'], read_w, read_h, read_w / src_w
    return request['video'], w, h, DETECT_SCALE


def device_of(request):
    """the device the detector runs on: the request's device, else this computer's GPU through Metal (mps) when torch has it,
    else the CPU. Why (Dec 3 2026): on a short's 231 frames the CPU took 26.5 s and mps 9.2 s, and every box was the same to
    0.1 px, so every pick was the same."""
    if request.get('device'):
        return request['device']
    try:
        import torch
        return 'mps' if torch.backends.mps.is_available() else 'cpu'
    except (ImportError, AttributeError):
        return 'cpu'


def measure(request):
    import time
    from ultralytics import YOLO
    began = time.monotonic()
    _guard_load()
    waited = time.monotonic() - began
    src_w, src_h = source_size(request['video'])
    model = YOLO(request['model'])
    device = device_of(request)
    video, w, h, scale = reading(request, src_w, src_h)
    detecting, looped = 0.0, time.monotonic()
    shots = []
    for shot in request['shots']:
        duration = (shot['end'] - shot['start']) / shot.get('slow', 1)
        frames = []
        for index, frame in enumerate(_frames(video, shot['start'], duration, request['sample_fps'], w, h)):
            t = time.monotonic()
            r = model.predict(frame, classes=[request['subject_class'], request['implement_class']], verbose=False,
                              imgsz=request['imgsz'], conf=request['conf'], device=device)[0]
            detecting += time.monotonic() - t
            found = frame_boxes(r, request['subject_class'], request['implement_class'], request['conf'], scale,
                                request['near_px'])
            frames.append({'t': round(index / request['sample_fps'], 3), 'box': found and found['extent'],
                           'subject': found and found['subject']})
        shots.append({'id': shot['id'], 'start': shot['start'], 'end': shot['end'], 'slow': shot.get('slow', 1), 'frames': frames})
    # where the seconds went: waiting for a quieter Mac, reading pictures (the decode, between detections) and the detector
    seconds = {'waited_for_load': round(waited, 2), 'reading': round(time.monotonic() - looped - detecting, 2),
               'detecting': round(detecting, 2)}
    out = {'video': request['video'], 'source': [src_w, src_h], 'sample_fps': request['sample_fps'], 'read': video,
           'device': device, 'seconds': seconds, 'shots': shots}
    _write(os.path.join(request['out'], 'boxes.json'), out)
    return out


def _inside(box, window, edge=0.0):
    dx, dy = edge * window[2], edge * window[3]
    return (box[0] >= window[0] + dx and box[1] >= window[1] + dy and box[2] <= window[0] + window[2] - dx
            and box[3] <= window[1] + window[3] - dy)


def _clamp_origin(centre, size, limit):
    return min(max(centre - size / 2, 0.0), limit - size)


def _static_window(layout, extent, src_w, src_h, margin, out=None, max_zoom=None):
    aspect = layout.get('aspect')
    if layout['sizing'] in ('at-zoom', 'at-max-zoom'):
        z = float(layout.get('zoom') or max_zoom) if layout['sizing'] == 'at-zoom' else max_zoom
        win_w, win_h = min(float(src_w), out[0] / z), min(float(src_h), out[1] / z)
    elif layout['sizing'] == 'full-height':
        win_h = float(src_h)
        win_w = win_h * aspect
        if win_w > src_w:
            return None
    elif layout['sizing'] == 'movement-shape':
        x0, y0, x1, y1 = extent
        ext_w, ext_h = (x1 - x0) * (1 + 2 * margin), (y1 - y0) * (1 + 2 * margin)
        if ext_w > src_w or ext_h > src_h:
            return None
        aspect = ext_w / ext_h
        win_h = min(float(src_h), src_w / aspect)
        win_w = win_h * aspect
    else:
        x0, y0, x1, y1 = extent
        ext_w, ext_h = (x1 - x0) * (1 + 2 * margin), (y1 - y0) * (1 + 2 * margin)
        win_h = max(ext_h, ext_w / aspect)
        win_w = win_h * aspect
        if win_w > src_w:
            win_w = float(src_w)
            win_h = win_w / aspect
        if win_h > src_h:
            return None
    cx, cy = (extent[0] + extent[2]) / 2, (extent[1] + extent[3]) / 2
    return [_clamp_origin(cx, win_w, src_w), _clamp_origin(cy, win_h, src_h), win_w, win_h]


def _follow_windows(layout, boxes, src_w, src_h, margin, reach):
    """One window per frame: the smallest at the aspect holding the boxes of the frames within reach of it."""
    n = len(boxes)
    windows = []
    for i in range(n):
        near = [b for b in boxes[max(0, i - reach):i + reach + 1] if b is not None]
        if not near:
            windows.append(None)
            continue
        x0, y0 = min(b[0] for b in near), min(b[1] for b in near)
        x1, y1 = max(b[2] for b in near), max(b[3] for b in near)
        ext_w, ext_h = (x1 - x0) * (1 + 2 * margin), (y1 - y0) * (1 + 2 * margin)
        win_h = max(ext_h, ext_w / layout['aspect'])
        win_w = win_h * layout['aspect']
        if win_h > src_h or win_w > src_w:
            windows.append(None)
            continue
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        windows.append([_clamp_origin(cx, win_w, src_w), _clamp_origin(cy, win_h, src_h), win_w, win_h])
    return windows


def _out_of_view(boxes, windows, edge=0.0):
    """Measured boxes outside their windows (including no window). Unknown boxes are counted separately, not as clipping."""
    count = 0
    for box, window in zip(boxes, windows):
        if box is None:
            continue
        if window is None or not _inside(box, window, edge):
            count += 1
    return count


def _pan(window, boxes, times, src_w, max_per_s, edge=0.0):
    """The window's left edge at each frame along the least sideways path that holds every box (edge kept clear) and moves at
    most max_per_s of the source width per second, or None when no such path exists. Each frame allows an interval of left
    edges; a forward pass keeps what is reachable from the frames before, a backward pass settles each frame as near its
    successor as it may be, so the window moves only as far and as late as the boxes make it."""
    w = window[2]
    inner = w * (1 - 2 * edge)
    allowed = []
    for box in boxes:
        lo, hi = 0.0, src_w - w
        if box is not None:
            if box[2] - box[0] > inner:
                return None
            lo, hi = max(lo, box[2] - w + edge * w), min(hi, box[0] - edge * w)
        if lo > hi:
            return None
        allowed.append((lo, hi))
    reach = [allowed[0]]
    for k in range(1, len(allowed)):
        step = max_per_s * src_w * (times[k] - times[k - 1])
        lo, hi = max(allowed[k][0], reach[-1][0] - step), min(allowed[k][1], reach[-1][1] + step)
        if lo > hi:
            return None
        reach.append((lo, hi))
    x = [min(max(window[0], reach[-1][0]), reach[-1][1])]
    for k in range(len(reach) - 2, -1, -1):
        step = max_per_s * src_w * (times[k + 1] - times[k])
        lo, hi = max(reach[k][0], x[0] - step), min(reach[k][1], x[0] + step)
        x.insert(0, min(max(x[0], lo), hi))
    return x


def _inside_zone(area, zone):
    """The part of a graphic area inside the platform safe zone [x0, y0, x1, y1], as [x, y, w, h]."""
    x, y, w, h = area
    x0, y0 = max(x, zone[0]), max(y, zone[1])
    x1, y1 = min(x + w, zone[2]), min(y + h, zone[3])
    return [x0, y0, x1 - x0, y1 - y0]


def _text_room_fits(layout, window, out_w, out_h, safe, room, band_top=None, zone=None):
    """A layout keeps text room when one of its graphic areas, inside the platform safe zone, holds the room's width and
    height (output pixels). The areas are the bars where the renderer puts the window (band_top), not the centred ones."""
    if room is None:
        return True
    areas = graphic_areas(layout['name'], window, out_w, out_h, safe, band_top)
    if zone is not None:
        areas = [_inside_zone(area, zone) for area in areas]
    return any(aw >= room[0] and ah >= room[1] for _, _, aw, ah in areas)


def _candidate(layout, shot, src_w, src_h, out_w, out_h, margin, reach, max_zoom, reference=None, text_room=None, safe=60,
               band_top=None, zone=None, edge=0.0):
    boxes = [f['box'] for f in shot['frames']]
    known = [b for b in boxes if b is not None]
    measurement = {'undetected_frames': len(boxes) - len(known)}
    if not known:
        return {'layout': layout['name'], 'fits': False, 'out_of_view_frames': 0, 'why': 'no subject found', **measurement}
    extent = [min(b[0] for b in known), min(b[1] for b in known), max(b[2] for b in known), max(b[3] for b in known)]
    if layout.get('needs_reference') and not reference:
        return {'layout': layout['name'], 'fits': False, 'out_of_view_frames': len(known), 'window': None, **measurement,
                'why': 'this layout compares with a reference clip, and the request names none'}
    if layout['sizing'] == 'follow':
        windows = _follow_windows(layout, boxes, src_w, src_h, margin, reach)
        zoom = [out_h / win[3] for win in windows if win is not None]
        window = None
    else:
        window = _static_window(layout, extent, src_w, src_h, margin, (out_w, out_h), max_zoom)
        windows = [window] * len(boxes)
        if window and layout['sizing'] == 'full-height':
            zoom = [out_h / window[3]]
        elif window and layout['sizing'] in ('at-zoom', 'at-max-zoom'):
            zoom = [min(out_w / window[2], out_h / window[3])]
        else:
            zoom = [out_w / window[2]] if window else []
    if window is None and layout['sizing'] != 'follow':
        return {'layout': layout['name'], 'fits': False, 'out_of_view_frames': len(known), 'window': None, **measurement,
                'why': 'the window at this aspect does not fit the source'}
    pan = None
    if window is not None and layout.get('pan_max_per_s') and _out_of_view(boxes, windows, edge):
        xs = _pan(window, boxes, [f['t'] for f in shot['frames']], src_w, layout['pan_max_per_s'], edge)
        if xs is not None:
            windows = [[x, window[1], window[2], window[3]] for x in xs]
            pan = [[f['t'], round(x, 1)] for f, x in zip(shot['frames'], xs)]
    if zoom and max(zoom) > max_zoom + 1e-9:
        return {'layout': layout['name'], 'fits': False, 'out_of_view_frames': _out_of_view(boxes, windows, edge),
                'window': window, 'zoom': round(max(zoom), 3), 'why': f'zoom above {max_zoom}', **measurement,
                **({'pan': pan} if pan else {})}
    count = _out_of_view(boxes, windows, edge)
    if not _text_room_fits(layout, window, out_w, out_h, safe, text_room, band_top, zone):
        return {'layout': layout['name'], 'fits': False, 'out_of_view_frames': count, 'window': window, **measurement,
                'why': f'no graphic area holds the text room {text_room[0]} by {text_room[1]} px'}
    return {'layout': layout['name'], 'fits': count == 0 and measurement['undetected_frames'] == 0,
            'out_of_view_frames': count, 'window': window,
            'zoom': round(max(zoom), 3) if zoom else None, 'extent': [int(v) for v in extent],
            **measurement, **({'pan': pan} if pan else {}),
            **({'why': 'subject measurement is missing on some sampled frames'} if measurement['undetected_frames'] else {})}


def graphic_areas(layout, window, out_w, out_h, safe, band_top=None):
    """Output-pixel rectangles [x, y, w, h] where graphics, captions and the chip may go without touching the picture.
    A layout that fills the frame gives none. The wide layout shows the window at full width in the middle, so the bars
    above and below it are the areas (inside the safe margin); the picture itself is never a graphic area. band_top is the
    output y where the window starts (the request's band_top); without it the window is centred."""
    if layout == 'full-bleed-9x16' or window is None:
        return []
    if layout == 'follow-and-widen':
        return []
    if layout == 'wide-with-blurred-bars':
        shown_h = out_w * window[3] / window[2]
        top = (out_h - shown_h) / 2 if band_top is None else band_top
        bottom = top + shown_h
        areas = []
        if top - safe > 0:
            areas.append([0, safe, out_w, int(top - 2 * safe)])
        if out_h - bottom - safe > 0:
            areas.append([0, int(bottom + safe), out_w, int(out_h - bottom - 2 * safe)])
        return [[int(v) for v in area] for area in areas if area[3] > 0]
    if layout == 'stacked-synced-comparison':
        return []
    raise SystemExit(f'no graphic areas rule for layout {layout!r}')


def pick(shot, source, request):
    """(picked candidate or None, every candidate) of one measured shot: each layout of the request in order, the first with 0
    frames out of view and no missing subject measurements picked"""
    src_w, src_h = source
    out_w, out_h = request['output']
    room = request.get('text_room', {}).get(shot['id'])
    candidates = [_candidate(layout, shot, src_w, src_h, out_w, out_h, request['margin'], request['follow_window_frames'],
                             request['max_zoom'], request.get('reference'), room, request.get('safe_margin_px', 60),
                             request.get('band_top'), request.get('safe_zone'), request.get('edge_margin', 0.0))
                  for layout in request['layouts']]
    return next((c for c in candidates if c['fits']), None), candidates


def choose(request):
    boxes = _read(os.path.join(request['out'], 'boxes.json'))
    src_w, src_h = boxes['source']
    out_w, out_h = request['output']
    results = []
    for shot in boxes['shots']:
        picked, candidates = pick(shot, (src_w, src_h), request)
        results.append({'id': shot['id'], 'picked': picked and picked['layout'], 'window': picked and picked['window'],
                        'out_of_view_frames': picked['out_of_view_frames'] if picked else None,
                        'undetected_frames': sum(f['box'] is None for f in shot['frames']),
                        'graphic_areas': picked and graphic_areas(picked['layout'], picked['window'], out_w, out_h, request['safe_margin_px'], request.get('band_top')),
                        'candidates': candidates, 'frames': len(shot['frames'])})
    gate = {'out_of_view_frames': sum(r['out_of_view_frames'] or 0 for r in results),
            'undetected_frames': sum(r['undetected_frames'] for r in results),
            'unpicked_shots': [r['id'] for r in results if r['picked'] is None]}
    gate['passes'] = bool(results) and gate['out_of_view_frames'] == 0 and gate['undetected_frames'] == 0 and not gate['unpicked_shots']
    out = {'source': [src_w, src_h], 'output': [out_w, out_h], 'shots': results, 'gate': gate}
    _write(os.path.join(request['out'], 'framing.json'), out)
    return out


def _count(value):
    """A recorded frame count: a whole number 0 or more, else None (absent or not a count)."""
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _shot_facts(shot):
    """What one retained shot of framing.json says about itself, recomputed from its own facts and never from the summary:
    (out_of_view_frames observed in the picked framing, undetected_frames, unmeasured, why it cannot pass or None).
    Only the picked candidate's clipping counts; a rejected alternative's clipping is not the chosen framing's."""
    candidates = shot.get('candidates') or []
    picked = shot.get('picked')
    chosen = next((c for c in candidates if c.get('layout') == picked), None) if picked else None
    undetected = max([_count(shot.get('undetected_frames')) or 0] + [_count(c.get('undetected_frames')) or 0 for c in candidates])
    frames = _count(shot.get('frames'))
    out_of_view = max(_count(shot.get('out_of_view_frames')) or 0, _count((chosen or {}).get('out_of_view_frames')) or 0)
    unmeasured = frames == 0 or ('frames' in shot and frames is None)
    if not picked:
        why = 'no layout was picked'
    elif candidates and chosen is None:
        why = f'the picked layout {picked!r} is not among its candidates'
    elif chosen is not None and chosen.get('fits') is not True:
        why = f'the picked layout {picked!r} does not fit'
    elif unmeasured:
        why = 'no frame of the shot was measured'
    elif undetected:
        why = f'{undetected} sampled frames have no subject measurement'
    elif out_of_view:
        why = f'{out_of_view} frames are out of view'
    else:
        why = None
    return out_of_view, undetected, unmeasured, why


def gate(request):
    """Reads out/framing.json from choose and recomputes the verdict from each shot's own facts, so a stale or edited summary
    can never pass a shot that says it is clipped, unpicked, unmeasured, not fitting or missing measurements. Missing
    measurements (undetected_frames, unmeasured_shots) are counted apart from observed clipping (out_of_view_frames). A record
    with no shots list (a summary-only record from before shots were kept) is judged by its summary."""
    framing = _read(os.path.join(request['out'], 'framing.json'))
    summary = framing['gate']
    if 'shots' in framing:
        shots = framing['shots'] if isinstance(framing['shots'], list) else []
        facts = [(shot.get('id'),) + _shot_facts(shot) for shot in shots]
        out_of_view = max(_count(summary.get('out_of_view_frames')) or 0, sum(f[1] for f in facts))
        undetected = max(_count(summary.get('undetected_frames')) or 0, sum(f[2] for f in facts))
        unmeasured = [f[0] for f in facts if f[3]]
        refused = {f[0]: f[4] for f in facts if f[4]}
        unpicked = sorted(set(summary.get('unpicked_shots') or []) | {shot.get('id') for shot in shots if not shot.get('picked')},
                          key=str)
        result = {'out_of_view_frames': out_of_view, 'unpicked_shots': unpicked, 'undetected_frames': undetected,
                  'unmeasured_shots': unmeasured, 'refused_shots': refused,
                  'passes': summary.get('passes') is True and bool(shots) and not refused and not unpicked
                            and out_of_view == 0 and undetected == 0 and not unmeasured}
    else:
        result = {'out_of_view_frames': summary['out_of_view_frames'], 'unpicked_shots': summary['unpicked_shots'],
                  'undetected_frames': summary.get('undetected_frames', 0),
                  'passes': summary['passes'] is True and summary['out_of_view_frames'] == 0 and not summary['unpicked_shots']
                            and summary.get('undetected_frames', 0) == 0}
    print(json.dumps(result))
    if not result['passes']:
        raise SystemExit(1)
    return result


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--request', required=True, help='request JSON file; its command is measure or choose')
    args = parser.parse_args(argv)
    request = _read(args.request)
    if request['command'] == 'measure':
        result = measure(request)
        print(json.dumps({'shots': len(result['shots']), 'out': request['out']}))
    elif request['command'] == 'choose':
        print(json.dumps(choose(request)))
    elif request['command'] == 'gate':
        gate(request)
    else:
        raise SystemExit(f"unknown command {request['command']!r}: measure, choose or gate")
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
