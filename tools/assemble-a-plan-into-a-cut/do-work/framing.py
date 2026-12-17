"""How each clip of a cut sits in the frame when its source's shape is not the frame's (a wide recording in a tall piece): the
whole movement (the person and what they hold, through the whole span) measured, and the first layout of the request's framing
rule that keeps all of it in view, within the scale cap, picked; when none does, the clip stays fitted with bars and the reason
is kept.

The rule is DATA (the request's rules.framing, given from the format's row: {"row": "format_references.<format>.reference.framing"}):
  layouts          the framing tool's layout rows, tried in order (tools/frame-the-whole-movement-in-view: sizing full-height,
                   at-max-zoom, around-movement; pan_max_per_s lets a window slide with the person)
  max_zoom         the most a source pixel may be enlarged (give it from the scale check's row, so the cut and its check hold one
                   number)
  margin, edge_margin, follow_window_frames   the framing tool's own numbers
  detail           optional {floor, band_from, blockiness_max, samples, sharpen}: a layout that keeps the movement in view is
                   taken only when it also LOOKS sharp: samples pictures of the candidate are drawn as the edit draws them (its
                   crop, the edit's scaler rules.encode.scaler, the clip's look) and the person's region is measured by
                   check-a-rendered-video's picture_detail (the share of detail energy above band_from of what the pixels can
                   hold, and blockiness); a candidate under the floor is tried again with the edit's sharpen (unsharp) when
                   sharpen is given, else the next layout is tried. The floor is set from footage the person already shows
                   native, so the made cut is never softer than that. max_zoom is then only an upper bound.
Without rules.framing every clip is fitted with bars, as before.

The movement is measured by the framing tool's measure (its detector: the rule's detector, e.g. the format row's framing.detector,
with the request's movement_reader over it: {model, subject_class, implement_class, imgsz, conf, near_px, sample_fps}) over each
moving clip's window. A model given as its kept row ({"row": "model_weight:<slug>", "owner": "<pursuit>"}) or {"identity", "name"}
is read from a local copy kept once by identity (track-and-compare-movement files_road.local_copy, fetched from Files through the
request's files_stream.shell only when no copy with those bytes is here), and the kept facts are keyed by that identity; a path
is used as given, read through the Files stream as byte ranges (from the recording's copy for the framing road when one is kept),
and kept as the fact movement_boxes by the recording's identity (kept_facts.py), so a window is measured once ever. A held frame
takes the framing of the span its shot is matched to (its shot_match like), else its own frame is measured.

What a picked layout becomes in the edit (media-composition video-compose):
  a window of the frame's own shape   crop_rect to the window, reframe cover at the frame's aspect (no bars); a sliding window is
                                      reframe cover with its track (the window's centre over the clip's seconds)
  any other window                    crop_rect to the window, fitted inside the frame with the clip's fit (fit_of: the row's
                                      framing.fill, e.g. a blurred copy of itself); it cannot slide
Each framed clip carries framing {layout, zoom, why} and work/framing.json keeps every clip's choice and every candidate.
"""
import copy
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import clip_geometry
from fill import Refused
from kept_facts import Kept, facts_of, part_of

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'frame-the-whole-movement-in-view' / 'do-work'))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'check-a-rendered-video' / 'do-work'))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'track-and-compare-movement' / 'do-work'))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'media-composition' / 'do-work'))
import files_road  # noqa: E402
import frame_the_movement as ftm  # noqa: E402
import picture_detail  # noqa: E402
import upscale_worker  # noqa: E402

# The fit every clip is laid out with before the rules are read: with_fit replaces it with the rules' fit (rules.framing.fill from the
# format's row, else cut-rules.json fit), so no colour of bars is chosen in code.
FIT = {'fill_mode': 'fit'}


def fit_of(rules):
    """the reframe a picture is fitted inside the frame with when it does not fill it: the format row's framing.fill, else the
    cutter's default fit (cut-rules.json), its why left out"""
    fit = (rules.get('framing') or {}).get('fill') or rules.get('fit')
    if not fit or not fit.get('fill_mode'):
        raise Refused('no fit for bars: give rules.framing.fill (the format row) or keep cut-rules.json fit')
    return {k: v for k, v in fit.items() if not k.startswith('why')}


def with_fit(clips, rules):
    """the clips with the placeholder fit replaced by the rules' fit"""
    fit = fit_of(rules)
    return [{**c, 'reframe': dict(fit)} if c.get('reframe') == FIT else c for c in clips]
READER_KEYS = ('model', 'subject_class', 'implement_class', 'imgsz', 'conf', 'near_px', 'sample_fps')
SAME_SHAPE = 0.01   # a window whose width over height is within 1 % of the frame's fills it
# The label the movement measure gives the Files stream (live-namespace proxies.json readers): the stream serves the recording's
# smallest kept copy that the reader's row allows, else the original, and a recording with no copy is queued for one (the row's
# read_again.queue_for names this road). Why (Dec 3 2026): a short's movement measure decoded every frame of its 120 fps
# 10-bit recording to sample 6 a second, 190 of its 200 s; the detector reads it at 960 x 540.
MOVEMENT_READER = 'framing'


def read_for(source, reader):
    """the address a reader is served through (the stream's ?for=), or None for a source the stream does not serve"""
    if not isinstance(source, str) or not source.startswith('http://127.0.0.1:'):
        return None
    return f"{source}{'&' if '?' in source else '?'}for={reader}"


def measure_windows(reader, source, windows, work):
    """{part: frames} of the framing tool's measure over each window (part: (start, end)) of one source, decoded from the
    recording's copy for the movement reader when the stream keeps one (the boxes are in the original's pixels either way)"""
    shots = [{'id': f'w{k:02d}', 'start': a, 'end': b} for k, (a, b) in enumerate(windows.values())]
    read = read_for(source, MOVEMENT_READER)
    out = ftm.measure({**{k: reader[k] for k in READER_KEYS}, 'video': source, **({'read': read} if read else {}),
                       **({'device': reader['device']} if reader.get('device') else {}), 'shots': shots, 'out': str(work)})
    return {part: shot['frames'] for part, shot in zip(windows, out['shots'])}


MEASURE = measure_windows
# moving clips whose crop is chosen at once (each choice draws its candidates from the recording and measures their detail)
CHOICES_AT_ONCE = 4


def code_of_choice():
    """the first 16 hex of the BLAKE3 identity of the programs a crop choice runs (this file, the framing tool's picker and the
    detail measure): in the key of a kept choice, so changed code never reuses an old choice"""
    return Kept.short([Path(__file__).read_text(), Path(ftm.__file__).read_text(), Path(picture_detail.__file__).read_text()])


def model_of(reader, req):
    """(the reader with its model as a local path, the model's identity or None for a path given as is)"""
    try:
        path, identity = files_road.local_copy(reader['model'], shell=(req.get('files_stream') or {}).get('shell'))
    except (ValueError, RuntimeError) as e:
        raise Refused(f'the detector model could not be read: {e}')
    return {**reader, 'model': path}, identity


def draw_detail(source, chain, times, boxes, frame, band_from, perceptual=False):
    """[picture_detail.measure] of source drawn through chain at each second of times, over each output box (with brisque when
    perceptual)"""
    try:
        grays = picture_detail.frames(source, times, chain, frame['width'], frame['height'], colour=perceptual)
    except (RuntimeError, ValueError, subprocess.CalledProcessError) as e:
        raise Refused(f'a candidate crop of {str(source)[-80:]} could not be drawn at {times} s to measure its detail: '
                      f'{(getattr(e, "stderr", b"") or b"").decode(errors="replace")[-300:] or e}')
    return [picture_detail.measure(g, b, band_from, perceptual) for g, b in zip(grays, boxes)]


DETAIL = draw_detail

# A fill that is softer than the floor when lanczos enlarges it may be drawn by an upscaling model instead (the rule's
# detail.upscale: the model's row and its settings). That runs off the cut's path (media-composition upscale-a-window.py): the cut
# uses a made clip only when its fact upscaled_window is kept and its measures pass, else it takes the next layout and lists the
# window in work/upscale-wanted.json, so no cut waits on the model.
UPSCALED = 'upscaled_window'
UPSCALER = Path(__file__).resolve().parents[2] / 'media-composition' / 'do-work' / 'upscale-a-window.py'


def stream_urls(req, identities):
    import streams
    return streams.urls_for(req, identities)


URLS = stream_urls


def upscaler_of(rule, req, rules):
    """{settings, limits, start, device} of the rule's detail.upscale, its model named by the identity its row holds now; None
    without it, or (said, never refused: the cut does not need it) when the row cannot be read"""
    up = (rule.get('detail') or {}).get('upscale')
    if not up:
        return None
    ref = files_road.as_reference(up.get('model'))
    try:
        if isinstance(ref, dict) and 'row' in ref:
            identity = files_road.row_file((req.get('files_stream') or {}).get('shell'), ref['row'], ref.get('owner'))['identity']
        elif isinstance(ref, dict) and str(ref.get('identity', '')).startswith('1f:'):
            identity = ref['identity']
        else:
            raise ValueError('detail.upscale.model must be a kept row {"row", "owner"} or {"identity", "name"}')
        if not isinstance(up.get('encode'), list) or '-c:v' not in up['encode']:
            raise ValueError('detail.upscale.encode must be a list of ffmpeg output words naming -c:v')
    except (ValueError, RuntimeError) as e:
        print(f'framing: no upscaled fills this build ({e})', file=sys.stderr)
        return None
    frame = rules['frame']
    settings = {'model': ref, 'model_identity': identity, 'scale': int(up.get('scale', 2)), 'dtype': up.get('dtype', 'float16'),
                'scaler': up.get('scaler') or (rules.get('encode') or {}).get('scaler') or 'lanczos', 'encode': up['encode'],
                'frame': [frame['width'], frame['height']]}
    return {'settings': settings, 'limits': {k: up[k] for k in ('invented_share_max', 'invented_tile_max_px') if k in up},
            'start': up.get('start'), 'device': up.get('device')}


def upscale_window(c, candidate, size, frame, rules, ident):
    """what upscale-a-window.py is asked for this clip drawn by this candidate: the window's crops at the recording's size (even
    sides), the rate the cut shows it at, the samples the candidate was judged on, and the part its fact is kept under"""
    parts, (w, h) = _window(placed(c, candidate, size, frame), size)
    w2, h2 = w // 2 * 2, h // 2 * 2
    if (w2, h2) != (w, h):
        parts.append(f'crop={w2}:{h2}:0:0')
    a, b = float(c['in']), float(c['out'])
    rate = rules['frame'].get('fps') or [30, 1]
    n, d = rate if isinstance(rate, (list, tuple)) else (float(rate), 1)
    fps = round(float(c['frames']) / (b - a), 4) if c.get('frames') and b > a else round(float(n) / float(d), 4)
    crop = ','.join(parts)
    samples = [{'t': s['at_in_clip'], 'box': s['box']} for s in (candidate.get('detail') or {}).get('samples') or []]
    return {'identity': ident.get(c['source']), 'part': f"{part_of(a, b - a)}/{Kept.short({'crop': crop, 'fps': fps})}", 'in': a, 'out': b,
            'fps': fps, 'crop': crop, 'size': [w2, h2], 'samples': samples, 'look': c.get('grade') or ''}


def placed_upscaled(c, candidate, value, frame, recording):
    """the clip read from its made upscaled clip (the window at the frame's size from second 0): no crop, a cover at the frame.
    The made clip is a new file, so the span names the recording it shows (framing.recording) and that recording's second it starts
    at (framing.source_in): every reader of the edit (the render check's cut placement and one-recording checks) then reads two
    windows of one recording as one recording. Why (Dec 17 2026): two upscaled windows of one recording, 23.023-25.323 s and
    25.317-27.784 s, were read as "joins another recording" at their join, which showed one continuous swing."""
    out = {k: v for k, v in c.items() if k not in ('crop_rect', 'reframe')}
    out.update({'source': f"upscaled:{value['identity']}", 'in': 0.0, 'out': round(float(value['seconds']), 4),
                'reframe': {'aspect_w': frame['width'], 'aspect_h': frame['height']}})
    out['framing'] = {'layout': candidate['layout'], 'zoom': candidate.get('zoom'), 'recording': recording,
                      **({'source_in': c['in']} if isinstance(c.get('in'), (int, float)) else {}),
                      'upscaled': {'identity': value['identity'], 'name': value.get('name'), 'from': [c.get('in'), c.get('out')]}}
    return out


def ask_upscales(wanted, up, rule, req, work):
    """write work/upscale-wanted.json (the request upscale-a-window.py reads) and start it apart from this build when the rule's
    upscale.start is 'background'; (path, process id or None)"""
    ask = {'windows': wanted, 'frame': dict(zip(('width', 'height'), up['settings']['frame'])), 'settings': up['settings'],
           'device': up.get('device'), 'detail': {k: v for k, v in {**rule['detail'], **up['limits']}.items() if k != 'upscale'},
           'facts': facts_of(req), 'files_stream': req.get('files_stream'), 'work': str(work / 'upscaled')}
    path = work / 'upscale-wanted.json'
    if up.get('start') != 'background':
        path.write_text(json.dumps(ask, indent=1))
        return path, None
    return path, upscale_worker.start_background(ask, path, work / 'upscale.log', UPSCALER)


def shown_box(box, window, frame):
    """a source box [x0, y0, x1, y1] where the frame shows it when window [x, y, w, h] is fitted inside the frame"""
    x, y, w, h = window
    s = min(frame['width'] / w, frame['height'] / h)
    ox, oy = (frame['width'] - w * s) / 2, (frame['height'] - h * s) / 2
    return [round((box[0] - x) * s + ox, 1), round((box[1] - y) * s + oy, 1), round((box[2] - x) * s + ox, 1), round((box[3] - y) * s + oy, 1)]


def judge_detail(c, candidate, shot_frames, size, frame, rules, detail, sharpen_only=None):
    """(passes, sharpen, record) of one candidate drawn as the edit would draw it: samples frames with a box, the window at each
    (a sliding one where it is then), measured on the person's region; tried again with detail.sharpen when it is under the floor"""
    known = [f for f in shot_frames if f.get('box')]
    n = int(detail.get('samples', 3))
    picks = [known[round(k * (len(known) - 1) / max(1, n - 1))] for k in range(min(n, len(known)))]
    scaler = (rules.get('encode') or {}).get('scaler')
    band = float(detail.get('band_from', 0.6))
    tries = ([float(sharpen_only)] if sharpen_only is not None else
             [0.0] + ([float(detail['sharpen'])] if detail.get('sharpen') else []))
    record = {'samples': [], 'tries': []}
    for sharpen in tries:
        values = []
        record['samples'] = []
        for f in picks:
            window = list(candidate['window'])
            if candidate.get('pan'):
                window[0] = min(candidate['pan'], key=lambda tx: abs(tx[0] - f['t']))[1]
            still = placed({**c, 'still': {'at': 0}}, {**candidate, 'window': window, 'pan': None}, size, frame)
            chain = analysis_chain(still, size, rules, c.get('grade'), scaler)
            if sharpen:
                chain += f',unsharp=5:5:{round(min(1.0, sharpen) * 2, 3)}'
            box = shown_box(f['box'], window, frame)
            values += DETAIL(c['source'], chain, [float(c['in']) + f['t']], [box], frame, band, detail.get('brisque_max') is not None)
            record['samples'].append({'at_in_clip': round(f['t'], 3), 'box': box})
        ok, why = picture_detail.judged(values, detail)
        record['tries'].append({'sharpen': sharpen, 'passes': ok, 'why': why,
                                'hf_share': [v['hf_share'] for v in values], 'blockiness': [v['blockiness'] for v in values],
                                **({'brisque': [v['brisque'] for v in values]} if all('brisque' in v for v in values) else {})})
        if ok:
            return True, sharpen, record
    return False, 0.0, record


def fills(window, frame):
    return abs((window[2] / window[3]) / (frame['width'] / frame['height']) - 1) <= SAME_SHAPE


def renderable(candidate, frame):
    """a passing candidate the edit can draw: a sliding window only when it fills the frame"""
    return candidate['fits'] and candidate.get('window') and (not candidate.get('pan') or fills(candidate['window'], frame))


def placed(clip, candidate, size, frame):
    """the clip with the candidate's window drawn by crop_rect and reframe"""
    sw, sh = size
    x, y, w, h = candidate['window']
    r4 = lambda v: round(v, 4)
    out = {k: v for k, v in clip.items() if k not in ('crop_rect', 'reframe')}
    aspect = {'aspect_w': frame['width'], 'aspect_h': frame['height']}
    if candidate.get('pan'):
        # the window slides: only its rows are cut first, the cover crop at the frame's shape follows the track across them
        if h < sh - 0.5:
            out['crop_rect'] = {'x': 0.0, 'y': r4(y / sh), 'w': 1.0, 'h': r4(h / sh)}
        out['reframe'] = {**aspect, 'track': [{'t': round(t, 3), 'cx': r4((px + w / 2) / sw)} for t, px in candidate['pan']]}
    elif fills(candidate['window'], frame):
        out['crop_rect'] = {'x': r4(x / sw), 'y': r4(y / sh), 'w': r4(w / sw), 'h': r4(h / sh)}
        out['reframe'] = dict(aspect)
    else:
        out['crop_rect'] = {'x': r4(x / sw), 'y': r4(y / sh), 'w': r4(w / sw), 'h': r4(h / sh)}
        out['reframe'] = dict(clip.get('reframe') or FIT)
    out['framing'] = {'layout': candidate['layout'], 'zoom': candidate.get('zoom')}
    return out


def why_not(candidates):
    return '; '.join(f"{c['layout']}: {c.get('why') or str(c.get('out_of_view_frames')) + ' frames out of view'}" for c in candidates)


def choose_recording(members, request, rule, rules, ident, up, made, limits):
    """One constant geometry and quality choice for every requested window of one recording.

    Movement is the union of the already measured windows. Detail is still
    checked on every window's own source times and grade. Baked upscales are
    adopted only as a complete set under that exact common crop/settings key;
    a late fact for one window cannot change only that window's composition.
    """
    started = time.monotonic()
    frame = rules['frame']
    size = members[0][1]
    if any(one[1] != size for one in members):
        raise Refused('One recording has inconsistent source dimensions; it cannot share a framing choice.')
    constant = {**request, 'layouts': [{key: value for key, value in layout.items() if key != 'pan_max_per_s'}
                                      for layout in request['layouts'] if layout.get('sizing') != 'follow']}
    shot = {'id': members[0][0]['id'], 'frames': [value for _, _, _, measured in members for value in measured['frames']]}
    _, candidates = ftm.pick(shot, size, constant)
    missing = [c['id'] for c, _, _, measured in members if not any(value.get('box') for value in measured['frames'])]
    for layout in request['layouts']:
        if layout.get('sizing') == 'follow':
            candidates.append({'layout': layout['name'], 'fits': False, 'why': 'recording scope requires one constant window'})
    if missing:
        for candidate in candidates:
            candidate.update(fits=False, why='no movement measured for recording spans: ' + ', '.join(missing))
    chosen, common_sharpen, asks = {}, 0.0, []
    for candidate in candidates:
        if not renderable(candidate, frame) or candidate.get('pan'):
            continue
        detail = rule.get('detail')
        records, passed = {}, True
        if detail:
            attempts = [0.0] + ([float(detail['sharpen'])] if detail.get('sharpen') else [])
            shared_trials = []
            for sharpen in attempts:
                records, passed = {}, True
                for c, _, window, measured in members:
                    # A standalone held frame has its own measured source window.
                    # Matched holds inherit the selected moving shot later.
                    moving = c if 'in' in c else {**c, 'in': window[0], 'out': window[1]}
                    ok, _, record = judge_detail(moving, candidate, measured['frames'], size, frame, rules, detail,
                                                 sharpen_only=sharpen)
                    records[c['id']] = record
                    passed &= ok
                shared_trials.append({'sharpen': sharpen, 'passes': passed,
                                      'failed_clips': [cid for cid, record in records.items() if not record['tries'][-1]['passes']]})
                if passed:
                    common_sharpen = sharpen
                    break
            candidate['detail'] = {'scope': 'recording', 'by_clip': copy.deepcopy(records), 'tries': shared_trials}
        if passed:
            chosen = {c['id']: {**copy.deepcopy(candidate), **({'detail': records[c['id']]} if detail else {})}
                      for c, _, _, _ in members}
            break
        failures = [cid for cid, record in records.items() if not record['tries'][-1]['passes']]
        candidate['why'] = 'the common crop is below the quality floor in: ' + ', '.join(failures)
        if not up or not fills(candidate['window'], frame) or any('in' not in c or not ident.get(c['source']) for c, _, _, _ in members):
            continue
        values, results, all_kept = {}, {}, True
        for c, _, _, _ in members:
            sample = {**candidate, 'detail': records[c['id']]}
            asked = upscale_window(c, sample, size, frame, rules, ident)
            value = made.get(asked['identity'], asked['part'])
            record = {'part': asked['part'], 'settings': up['settings'], 'state': 'asked: not made yet'}
            if value is None:
                asks.append(asked)
                all_kept = False
            else:
                ok, why = picture_detail.judged(value.get('samples') or [], limits)
                expected_frames = max(1, int(round((asked['out'] - asked['in']) * asked['fps'])))
                complete = (value.get('size') == [frame['width'], frame['height']]
                            and value.get('frames') == expected_frames
                            and abs(float(value.get('fps', 0)) - asked['fps']) <= .0001
                            and abs(float(value.get('seconds', 0)) - (asked['out'] - asked['in'])) <= 1 / asked['fps'])
                if not complete:
                    ok, why = False, 'the kept window does not prove the full expected size, rate and frame count'
                record.update(state='kept', identity=value.get('identity'), passes=ok, why=why, samples=value.get('samples'))
                values[c['id']] = value
                all_kept &= ok
            results[c['id']] = record
        candidate['upscale'] = {'scope': 'recording', 'all_windows_kept_and_passed': all_kept, 'by_clip': results}
        if all_kept:
            chosen = {c['id']: {**copy.deepcopy(candidate), 'detail': records[c['id']],
                                'upscale': results[c['id']], 'upscaled': values[c['id']]}
                      for c, _, _, _ in members}
            common_sharpen = 0.0
            break
        candidate['why'] += '; the exact common crop has no complete passing upscale set'
    seconds = round(time.monotonic() - started, 2)
    # The geometry and all candidate verdicts are shared, while each adopted
    # upscale and sampled-detail receipt still belongs to its actual window.
    return {c['id']: (chosen.get(c['id']), common_sharpen, copy.deepcopy(candidates), seconds if index == 0 else 0.0, [])
            for index, (c, _, _, _) in enumerate(members)}, asks


def frame_clips(p, clips, ident, req, rules, work, probe=clip_geometry.picture_facts):
    """(clips, decisions, sizes): each clip of a source whose shape is not the frame's placed by the request's framing rule; decisions
    (also work/framing.json) say for each what was picked and why. Without the rule: the clips as they are and no decisions."""
    rule = rules.get('framing')
    if not rule:
        return clips, None, {}
    scope = rule.get('scope', 'window')
    if scope not in ('window', 'recording'):
        raise Refused(f'{p.slug}: framing.scope must be window or recording')
    reader = {k: v for k, v in {**(rule.get('detector') or {}), **(req.get('movement_reader') or {})}.items()
              if not k.startswith('why')}
    missing = [k for k in READER_KEYS if k not in reader]
    if missing:
        raise Refused(f'{p.slug}: the framing rule needs the detector (the rule\'s detector or the request\'s movement_reader) with '
                      f'{", ".join(missing)} (the framing tool\'s detector settings and model)')
    reader, model_identity = model_of(reader, req)
    for k in ('layouts', 'max_zoom'):
        if k not in rule:
            raise Refused(f'{p.slug}: the framing rule names no {k}')
    frame = rules['frame']
    request = {'output': [frame['width'], frame['height']], 'layouts': rule['layouts'], 'margin': rule.get('margin', 0.0),
               'edge_margin': rule.get('edge_margin', 0.0), 'follow_window_frames': rule.get('follow_window_frames', 3),
               'max_zoom': float(rule['max_zoom'])}
    sizes = {s: probe(s) for s in sorted({c['source'] for c in clips if c.get('source')})}
    wide = lambda c: c.get('source') and abs((sizes[c['source']]['width'] / sizes[c['source']]['height'])
                                              / (frame['width'] / frame['height']) - 1) > SAME_SHAPE
    recording_of = lambda c: ident.get(c.get('source')) or c.get('source')
    if scope == 'recording':
        source_shapes = {}
        for c in clips:
            if not c.get('source'):
                continue
            shape = (sizes[c['source']]['width'], sizes[c['source']]['height'])
            previous = source_shapes.setdefault(recording_of(c), shape)
            if shape != previous:
                raise Refused('One recording has inconsistent source dimensions; it cannot share a framing choice.')
        # A fallback must be the same complete source picture too, never an old
        # crop or a per-window reframe that happened to enter this pass.
        fill = fit_of(rules)
        clips = [{**{key: value for key, value in c.items() if key not in ('crop_rect', 'reframe', 'sharpen')},
                  'reframe': dict(fill)} if wide(c) else c for c in clips]
    step = 1.0 / float(reader['sample_fps'])
    by_id = {c['id']: c for c in clips}

    def window_of(c):
        if 'in' in c:
            return (float(c['in']), float(c['out']))
        like = (c.get('shot_match') or {}).get('like')
        if (like and like in by_id and 'in' in by_id[like]
                and (scope != 'recording' or recording_of(c) == recording_of(by_id[like]))):
            return None
        at = float(c['still']['at'])
        return (at, at + step)
    jobs = {}
    for c in clips:
        if wide(c) and window_of(c):
            jobs.setdefault(c['source'], {})[part_of(window_of(c)[0], window_of(c)[1] - window_of(c)[0])] = window_of(c)
    kept = Kept(facts_of(req), 'movement_boxes', {**{k: reader[k] for k in READER_KEYS}, **({'model': model_identity} if model_identity else {}),
                                                  'read': MOVEMENT_READER},
                [ident.get(s) for s in jobs])
    frames, measured = {}, []
    for source, windows in jobs.items():
        for part in windows:
            frames[(source, part)] = kept.get(ident.get(source), part)
        todo = {part: w for part, w in windows.items() if frames[(source, part)] is None}
        if todo:
            folder = work / 'framing' / f'm{len(frames):02d}'
            started = time.monotonic()
            for part, found in MEASURE(reader, source, todo, folder).items():
                frames[(source, part)] = found
                kept.put(ident.get(source), part, found)
            measured.append({'source': ident.get(source) or source, 'windows': len(todo), 'seconds': round(time.monotonic() - started, 2)})
        if len(windows) > len(todo):
            measured.append({'source': ident.get(source) or source, 'kept_windows': len(windows) - len(todo)})
    kept.keep()
    up = upscaler_of(rule, req, rules)
    made = Kept(facts_of(req), UPSCALED, up['settings'], [ident.get(s) for s in jobs]) if up else None
    limits = {k: v for k, v in {**(rule.get('detail') or {}), **(up['limits'] if up else {})}.items() if k != 'upscale'}
    wanted = []

    def choose(c, size, w, shot):
        """(chosen, sharpen, candidates, seconds, asks): the first candidate in the rule's order that is renderable and, with the
        rule's detail, sharp enough on the person, or drawn sharp enough by the upscaler (asks: the windows it is asked for)"""
        started = time.monotonic()
        _, candidates = ftm.pick(shot, size, request)
        chosen, sharpen, asks = None, 0.0, []
        for x in candidates:
            if not renderable(x, frame):
                continue
            if rule.get('detail') and 'in' in c:
                ok, sharpen, x['detail'] = judge_detail(c, x, shot['frames'], size, frame, rules, rule['detail'])
                if not ok:
                    x['why'] = 'it would look softer than the floor: ' + x['detail']['tries'][-1]['why']
                    if up and fills(x['window'], frame) and ident.get(c['source']):
                        asked = upscale_window(c, x, size, frame, rules, ident)
                        value = made.get(asked['identity'], asked['part'])
                        if value is None:
                            asks.append(asked)
                            x['upscale'] = {'part': asked['part'], 'state': 'asked: not made yet'}
                        else:
                            passes, said = picture_detail.judged(value['samples'], limits) if value.get('samples') else (False, value.get('why'))
                            x['upscale'] = {'part': asked['part'], 'state': 'made', 'identity': value['identity'], 'passes': passes, 'why': said}
                            if passes:
                                x['upscaled'] = value
                                chosen, sharpen = x, 0.0
                                break
                            x['why'] += f'; drawn by the upscaler: {said}'
                    continue
            chosen = x
            break
        return chosen, sharpen, candidates, round(time.monotonic() - started, 2), asks

    # Each moving clip's choice depends only on its own window, so the choices are made CHOICES_AT_ONCE at once before the clips
    # are placed (one after another they took 203 s of a vertical short, Dec 3 2026), and each is kept as a fact under a key of
    # everything it depends on: the window and the clip's look in the part; the whole framing rule, the frame, the picker's
    # request, the movement reader and its model, the upscaler's settings, the build's rules and the code in the fingerprint.
    # A choice that asked the upscaler or took its picture is not kept: it changes when the upscaled window is made.
    moving = [c for c in clips if wide(c) and window_of(c) is not None]
    choice_of, kept_ids = {}, set()
    if scope == 'recording':
        choices = Kept(facts_of(req), 'framing_recording_choice',
                       {'rule': rule, 'frame': frame, 'request': request, 'reader': {k: reader[k] for k in READER_KEYS},
                        'model': model_identity, 'upscaler': up['settings'] if up else None, 'rules': rules, 'code': code_of_choice()},
                       [ident.get(c['source']) for c in moving])
        groups = {}
        for c in moving:
            size = (sizes[c['source']]['width'], sizes[c['source']]['height'])
            w = window_of(c)
            shot = {'id': c['id'], 'frames': frames.get((c['source'], part_of(w[0], w[1] - w[0]))) or []}
            groups.setdefault(recording_of(c), []).append((c, size, w, shot))
        for recording, members in groups.items():
            key = Kept.short([{'id': c['id'], 'window': w, 'grade': c.get('grade'), 'reframe': c.get('reframe'),
                               'in': c.get('in'), 'size': list(size)} for c, size, w, _ in members])
            identity = ident.get(members[0][0]['source'])
            got = choices.get(identity, key)
            if got is not None:
                for c, _, _, _ in members:
                    item = got[c['id']]
                    choice_of[c['id']] = (item['chosen'], item['sharpen'], item['candidates'], 0.0, [])
                    kept_ids.add(c['id'])
                continue
            selected, asks = choose_recording(members, request, rule, rules, ident, up, made, limits)
            choice_of.update(selected)
            seen_asks = {(one['identity'], one['part']) for one in wanted}
            for asked in asks:
                if (asked['identity'], asked['part']) not in seen_asks:
                    wanted.append(asked)
                    seen_asks.add((asked['identity'], asked['part']))
            if not any('upscale' in candidate for value in selected.values() for candidate in value[2]):
                choices.put(identity, key, {cid: {'chosen': value[0], 'sharpen': value[1], 'candidates': value[2]}
                                            for cid, value in selected.items()})
        choices.keep()
    else:
        choices = Kept(facts_of(req), 'framing_choice', {'rule': rule, 'frame': frame, 'request': request, 'reader': {k: reader[k] for k in READER_KEYS}, 'model': model_identity,
                                                         'upscaler': up['settings'] if up else None, 'rules': rules, 'code': code_of_choice()},
                       [ident.get(c['source']) for c in moving])
        choice_of, kept_ids = {}, set()

        def choice_part(c, size, w):
            return part_of(w[0], w[1] - w[0]) + '|' + Kept.short({'grade': c.get('grade'), 'reframe': c.get('reframe'), 'in': c.get('in'), 'size': list(size)})
        todo = []
        for c in moving:
            size = (sizes[c['source']]['width'], sizes[c['source']]['height'])
            w = window_of(c)
            got = choices.get(ident.get(c['source']), choice_part(c, size, w))
            if got is not None:
                choice_of[c['id']] = (got['chosen'], got['sharpen'], got['candidates'], 0.0, [])
                kept_ids.add(c['id'])
            else:
                todo.append((c, size, w, {'id': c['id'], 'frames': frames.get((c['source'], part_of(w[0], w[1] - w[0]))) or []}))
        with ThreadPoolExecutor(max_workers=CHOICES_AT_ONCE) as pool:
            for (c, size, w, _), done in zip(todo, pool.map(lambda job: choose(*job), todo)):
                choice_of[c['id']] = done
                chosen, sharpen, candidates, _, asks = done
                wanted.extend(asks)
                if not any('upscale' in x for x in candidates):
                    choices.put(ident.get(c['source']), choice_part(c, size, w), {'chosen': chosen, 'sharpen': sharpen, 'candidates': candidates})
        choices.keep()
    decisions, placed_of, picked_of = [], {}, {}
    # the moving clips first, so a held frame shown before its span finds that span's choice
    for c in sorted(clips, key=lambda c: window_of(c) is None if wide(c) else False):
        if not wide(c):
            continue
        size = (sizes[c['source']]['width'], sizes[c['source']]['height'])
        w = window_of(c)
        if w is None:
            # a held frame of a matched span: that span's window, at the place it holds at the frame's moment
            like = picked_of.get(c['shot_match']['like'])
            row = {'id': c['id'], 'start_s': c['still']['at'], 'end_s': c['still']['at'], 'like': c['shot_match']['like']}
            if like and like.get('pan'):
                t = float(c['still']['at']) - float(by_id[c['shot_match']['like']]['in'])
                x = min(like['pan'], key=lambda tx: abs(tx[0] - t))[1]
                like = {**like, 'window': [x, *like['window'][1:]], 'pan': None}
            if like and like.get('upscaled'):
                held = placed_upscaled(c, like, like['upscaled'], frame, recording_of(c))
                held['still'] = {**c['still'], 'at': round(float(c['still']['at']) - float(by_id[c['shot_match']['like']]['in']), 4)}
                placed_of[c['id']] = {k: v for k, v in held.items() if k not in ('in', 'out')}
            else:
                placed_of[c['id']] = placed(c, like, size, frame) if like else c
            if like and like.get('sharpen'):
                placed_of[c['id']]['sharpen'] = like['sharpen']
            decisions.append({**row, 'layout': like['layout'] if like else None, 'zoom': like.get('zoom') if like else None,
                              'why': 'the framing of the span it is matched to'})
            continue
        part = part_of(w[0], w[1] - w[0])
        shot = {'id': c['id'], 'frames': frames.get((c['source'], part)) or []}
        chosen, sharpen, candidates, seconds, _ = choice_of[c['id']]
        picked_of[c['id']] = chosen and {**chosen, 'sharpen': sharpen}
        row = {'id': c['id'], 'source': ident.get(c['source']) or c['source'], 'start_s': round(w[0], 3), 'end_s': round(w[1], 3),
               'source_size': list(size), 'frames_measured': len(shot['frames']), 'seconds': seconds,
               **({'kept': True} if c['id'] in kept_ids else {}),
               'candidates': [{k: x.get(k) for k in ('layout', 'fits', 'zoom', 'out_of_view_frames', 'window', 'why', 'pan', 'extent', 'detail', 'upscale')
                               if x.get(k) is not None} for x in candidates]}
        if chosen and chosen.get('upscaled'):
            placed_of[c['id']] = placed_upscaled(c, chosen, chosen['upscaled'], frame, recording_of(c))
            decisions.append({**row, 'layout': chosen['layout'], 'zoom': chosen.get('zoom'), 'upscaled': chosen['upscale'],
                              'why': f"the first layout in the rule's order with every measured frame in view at zoom {chosen.get('zoom')}, "
                                     f"drawn by the upscaler: {chosen['upscale']['why']}"})
        elif chosen:
            placed_of[c['id']] = placed(c, chosen, size, frame)
            if sharpen:
                placed_of[c['id']]['sharpen'] = sharpen
            if chosen.get('detail'):
                row['samples'] = chosen['detail']['samples']
            decisions.append({**row, 'layout': chosen['layout'], 'zoom': chosen.get('zoom'),
                              'why': f"the first layout in the rule's order with every measured frame in view at zoom {chosen.get('zoom')}"})
        else:
            reason = 'no movement measured' if not shot['frames'] else why_not([x for x in candidates])
            placed_of[c['id']] = {**c, 'framing': {'layout': None, 'why': reason}}
            decisions.append({**row, 'layout': None, 'zoom': None, 'why': f'fitted with bars: {reason}'})
    if scope == 'recording':
        for c in clips:
            if not wide(c):
                continue
            placed_clip = placed_of[c['id']]
            placed_clip['framing'] = {**(placed_clip.get('framing') or {}), 'scope': 'recording', 'recording': recording_of(c)}
        for decision in decisions:
            decision.update(scope='recording', recording=recording_of(by_id[decision['id']]))
    out = [placed_of.get(c['id'], c) for c in clips]
    made_ids = sorted({c['source'].split(':', 1)[1] for c in out if str(c.get('source', '')).startswith('upscaled:')})
    if made_ids:
        urls = URLS(req, made_ids)
        for identity in made_ids:
            ident[urls[identity]] = identity
            sizes[urls[identity]] = {'width': frame['width'], 'height': frame['height']}
        out = [{**c, 'source': urls[c['source'].split(':', 1)[1]]} if str(c.get('source', '')).startswith('upscaled:') else c for c in out]
    asked = None
    if wanted:
        path, pid = ask_upscales(wanted, up, rule, req, work)
        asked = {'windows': len(wanted), 'request': str(path), 'started': pid}
    order = {c['id']: k for k, c in enumerate(clips)}
    decisions.sort(key=lambda d: order[d['id']])
    # where framing's seconds went: each source's movement measure (or how many windows were kept) and each clip's choice
    (work / 'framing.json').write_text(json.dumps({'rule': rule, 'frame': frame, 'clips': decisions, 'measured': measured, 'upscale_asked': asked}, indent=1))
    return out, decisions, {s: (v['width'], v['height']) for s, v in sizes.items()}


def segment_chains(clips, sizes, rules, lay, look, seg_id):
    """{segment: analysis chain} of every segment whose first clip is framed by a crop: a recorded span (its clip) or a voiced
    line over a moving span (the span's clip)"""
    at = {c['id']: c for c in clips}
    out = {}
    for i, s in enumerate(lay['segs']):
        c = at.get(seg_id(i))
        if not c or not c.get('crop_rect') or c.get('source') not in sizes:
            continue
        name = lay['over'][i]['clip'] if i in lay['over'] else s.get('clip')
        out[i] = analysis_chain(c, sizes[c['source']], rules, look(name))
    return out


def analysis_chain(clip, size, rules, look, scaler=None):
    """the chain a frame of this clip is read through for analysis (faces, heads, calm sides), drawn as the edit draws it: its
    crop_rect and cover window first, then fitted inside the frame, then its look"""
    W, H = rules['frame']['width'], rules['frame']['height']
    parts = window_parts(clip, size)
    flags = f':flags={scaler}' if scaler else ''
    parts += [f'scale={W}:{H}:force_original_aspect_ratio=decrease{flags}', f'pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black', 'setsar=1',
              'format=yuv420p']
    return ','.join(parts + ([look] if look else []))


def window_parts(clip, size):
    """the ffmpeg crops that cut the clip's window out of its recording at the recording's own size: its crop_rect, then its cover
    window (a sliding one follows its track in the clip's own seconds)"""
    return _window(clip, size)[0]


def _window(clip, size):
    """(window_parts, the window's size in the recording's pixels)"""
    sw, sh = size
    parts = []
    r = clip.get('crop_rect')
    x, y, w, h = 0.0, 0.0, float(sw), float(sh)
    if r:
        x, y, w, h = r['x'] * sw, r['y'] * sh, r['w'] * sw, r['h'] * sh
        parts.append(f'crop={int(w)}:{int(h)}:{int(x)}:{int(y)}')
    re = clip.get('reframe') or {}
    if 'aspect_w' in re and str(re.get('fill_mode') or '') in ('', 'crop'):
        cw = min(w, h * re['aspect_w'] / re['aspect_h'])
        ch = min(h, w * re['aspect_h'] / re['aspect_w'])
        track = re.get('track') or [{'t': 0, 'cx': 0.5}]
        # a sliding window: the crop's left edge follows the track, piecewise linear in the clip's own seconds
        xe = _piecewise([(k['t'], k['cx'] * w - cw / 2) for k in track])
        parts.append(f"crop={int(cw)}:{int(ch)}:'clip({xe},0,{int(w - cw)})':{int((h - ch) / 2)}")
        w, h = cw, ch
    return parts, (int(w), int(h))


def _piecewise(knots):
    knots = sorted(knots)
    expr = f'{knots[-1][1]:.1f}'
    for (t0, v0), (t1, v1) in reversed(list(zip(knots, knots[1:]))):
        expr = f'if(lt(t,{t1:.3f}),{v0:.1f}+({v1 - v0:.1f})*(t-{t0:.3f})/{max(t1 - t0, 1e-3):.3f},{expr})'
    return f'if(lt(t,{knots[0][0]:.3f}),{knots[0][1]:.1f},{expr})' if len(knots) > 1 else expr
