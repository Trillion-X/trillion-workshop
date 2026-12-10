"""serves-about: every timed edit operation on a part of a cut serves what that part is about.
A part is one entry of the spec's `clarity` list (the per-part answer of the step that planned the cut): its `about` (what the part is
about, read from the piece itself), the spine `segments` it covers, and the `techniques` chosen for it (each may carry its row's
`fits_when`). The operations are read from the composition edit the video was rendered from (the spec's composition_edit, else edit.json
beside the video; comparison-sync's one reading of it):
  - a slowed stretch: where a cell plays at or under serves_about.slow_at_most of real speed (the segment's speed times the source's
    speed_ramp, the compositor's piecewise speed over source seconds from the cell's in);
  - a freeze: a clip's `freeze` or a split's `still` (one instant held);
  - a laid-over picture: an `image_overlays` entry (an arrow, a mark, a circle), on screen from its start to its end.
Each cell's movement is measured on its own source: the frame-to-frame change inside the cell's crop over the seconds it plays; the
movement is the run of frames around the fastest change whose change stays over movement_frac of the way from the cell's median change to
that peak, and its instant is the fastest frame.

One question goes to a local language model (ollama, as bridge asks; the model, the question and the answer shape are in the limits), per
part and kind of operation, and only the question a number cannot settle: given what the part is about (and the techniques' fits_when),
must this kind of operation span the whole movement, sit on one instant, or does its timing not matter, and does it serve the part at all.
Answers are cached by (model, prompt, part, kind), so a rerun is identical. Every verdict is made here from the answer and the measures:
  - serves (judges 'serves'): an operation the model says does not serve the part FAILS; under scope whole_movement a slowed stretch must
    cover at least cover_at_least of the movement's source seconds, a laid-over picture must be up for that share of the movement's output
    seconds, and a freeze (one instant) cannot show a whole movement; under scope instant the operation must hold the movement's fastest
    instant. A FAIL names the measured correction (the source seconds to slow, the seconds to show the picture over).
  - techniques (judges 'techniques'): a part's clarity answer names 1 to 10 techniques.
  - told apart (judges 'told-apart', measured, no model): where a part shows several things at once (a split of two or more cells, its
    rectangles from media-composition split-cells.mjs), a viewer with the sound off must be able to tell them apart: one cell drained to
    gray (its mean saturation in the rendered video at most gray_at_most while another's is above it, sampled at sample_fps) or a different
    mark laid over each cell (an image_overlays entry whose centre falls in that cell while the split plays). Two clips that only differ in
    natural colour are not told apart. A video made by a renderer that writes no composition edit (an animated explainer kit) gives a
    part `span` [start s, end s] and `cells` [{x, y, w, h}] in the rendered video's pixels instead of segments, and `marks`, the pictures
    its renderer laid over the video in image_overlays' shape ({image_path, x, y, width, start, end}); such a part is judged told apart
    the same way, and its slowed stretches and freezes, which only an edit names, are reported not measured.
How long each operation stays on screen against the format's `seen` minimums is the dwell check's (rendercheck/shown.py), not this one's.
A part the model cannot be asked about, or whose cell has no readable source, is not measured (a WARN with data.not_measured, which a gate
counts as unanswered). A cut whose spec has no clarity parts with segments, or with span and cells, is an empty set.
Limits (serves_about): model, endpoint, prompt (fields {about}, {operation}, {fits_when}), attempts, backoff_s, timeout_s, keep_alive,
slow_at_most, cover_at_least, gray_at_most, sample_fps, instant_slack_s (how far from the measured instant an operation may sit and still hold it), movement_frac,
motion_width.
Why (the owner's correction, Dec 9 2026, about a short-form cut's stacked opening): "the entire swing should've been slow motion for both not
just the contact point. the video wasnt about a contact point so that is a contextual error ... of course if the part of the video were about
the contact point then freezing or slowing at contact would be justified"."""
import hashlib
import json
import os
import subprocess
import tempfile
import time
import urllib.request

import numpy as np

from ..report import Finding
from .comparison_sync import clip_geometry, comparisons, edit_path
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[4] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

NAME = 'serves-about'
EMPTY_SET = 'no clarity part with segments in the spec'
KINDS = {
    'slow': 'slow motion: the picture plays slower than real speed for a stretch',
    'freeze': 'a freeze: one instant of the picture is held still',
    'graphic': 'a picture laid over the footage (an arrow, a mark or a circle pointing at something) for a stretch',
}
SCOPES = ('whole_movement', 'instant', 'none')


def spanned(part):
    """A part placed by its span and cells in the rendered video (a renderer with no composition edit), not by spine segments."""
    span, cells_ = part.get('span'), part.get('cells')
    return (isinstance(span, list) and len(span) == 2 and all(isinstance(t, (int, float)) for t in span) and span[1] > span[0]
            and isinstance(cells_, list) and len(cells_) >= 2 and all(isinstance(c, dict) and {'x', 'y', 'w', 'h'} <= set(c) for c in cells_))


def parts(ctx):
    return [p for p in ctx.spec.get('clarity') or [] if isinstance(p, dict) and p.get('about') and (p.get('segments') or spanned(p))]


def part_name(part):
    return part.get('part') or ', '.join(part.get('segments') or []) or f'{part["span"][0]:.2f}-{part["span"][1]:.2f} s'


def needs(ctx):
    found = parts(ctx)
    if not found:
        return EMPTY_SET
    if any(p.get('segments') for p in found) and not os.path.isfile(edit_path(ctx)):
        return f'no composition edit: {edit_path(ctx)} is not a file (give spec.composition_edit, or keep edit.json beside the video)'
    return None


def pieces(ramp, length, uniform):
    """[(source a, source b, speed)] over [0, length] source seconds from a cell's in: the compositor's piecewise speed (each ramp point's
    speed holds from its t to the next; before the first point its speed; after the last, to the end), times the segment's uniform speed."""
    pts = sorted(((max(0.0, float(p['t'])), float(p['speed'])) for p in (ramp or []) if float(p.get('speed') or 0) > 0), key=lambda p: p[0])
    if not pts:
        return [(0.0, length, uniform)]
    if pts[0][0] > 0:
        pts.insert(0, (0.0, pts[0][1]))
    out = []
    for i, (t, s) in enumerate(pts):
        end = pts[i + 1][0] if i + 1 < len(pts) else max(length, t)
        out.append((t, end, s * uniform))
    return [p for p in out if p[1] > p[0]]


def to_output(pieces_, src):
    """The output seconds (from the cell's first frame) at which source second `src` (from the cell's in) is shown."""
    out = 0.0
    for a, b, s in pieces_:
        if src <= b:
            return out + (max(src, a) - a) / s
        out += (b - a) / s
    return out


def resolve(path, ctx, edit_file):
    """A source path as the compositor reads it: absolute, else under the spec's source_root, the edit's folder or the folder above it."""
    if os.path.isabs(path):
        return path
    roots = [ctx.spec.get('source_root'), os.path.dirname(edit_file), os.path.dirname(os.path.dirname(edit_file))]
    for root in roots:
        if root and os.path.isfile(os.path.join(root, path)):
            return os.path.join(root, path)
    return os.path.join(roots[0] or roots[1], path)


def cells(segment):
    """[(source, in, out or None, crop or None, speed_ramp)] of a clip (one cell) or a split (one per source)."""
    if segment.get('kind') == 'split':
        return [(s['source'], float(s.get('in') or 0), s.get('out'), s.get('crop'), s.get('speed_ramp')) for s in segment.get('sources', [])]
    return [(segment['source'], float(segment.get('in') or 0), segment.get('out'), segment.get('crop'), segment.get('speed_ramp'))]


def frame_rate(path):
    ran = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate', '-of', 'json', path],
                         capture_output=True, text=True, check=False)
    if ran.returncode != 0:
        raise ValueError(f'ffprobe could not read {path}')
    num, den = json.loads(ran.stdout)['streams'][0]['r_frame_rate'].split('/')
    return float(num) / float(den)


def motion(path, start, end, crop, width, frac):
    """(movement start, movement end, fastest instant) in source seconds, measured from the frame-to-frame change inside the crop."""
    fps = frame_rate(path)
    cw, ch = (int(crop['w']), int(crop['h'])) if crop else (None, None)
    if cw is None:
        dims = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', path],
                              capture_output=True, text=True, check=False)
        stream = json.loads(dims.stdout or '{}').get('streams', [{}])[0]
        cw, ch = int(stream['width']), int(stream['height'])
    w = int(width)
    h = int(round(ch * w / cw / 2)) * 2
    vf = (f'crop={crop["w"]}:{crop["h"]}:{crop["x"]}:{crop["y"]},' if crop else '') + f'scale={w}:{h},format=gray'
    ran = subprocess.run([FFMPEG, '-v', 'error', '-ss', f'{start:.4f}', '-to', f'{end:.4f}', '-i', path, '-vf', vf, '-f', 'rawvideo', '-'],
                         capture_output=True, check=False)
    if ran.returncode != 0:
        raise ValueError(f'ffmpeg could not read {path} {start:.2f}-{end:.2f} s')
    frames = np.frombuffer(ran.stdout, np.uint8)
    frames = frames[: frames.size // (w * h) * (w * h)].reshape(-1, h, w).astype(np.float32)
    if len(frames) < 4:
        raise ValueError(f'{path} {start:.2f}-{end:.2f} s holds fewer than 4 frames')
    change = np.convolve(np.abs(np.diff(frames, axis=0)).mean(axis=(1, 2)), np.ones(3) / 3, mode='same')
    peak = int(np.argmax(change))
    floor = float(np.median(change))
    level = floor + frac * (float(change[peak]) - floor)
    a = peak
    while a > 0 and change[a - 1] >= level:
        a -= 1
    b = peak
    while b + 1 < len(change) and change[b + 1] >= level:
        b += 1
    # change[i] is between frames i and i + 1: the movement runs from frame a to frame b + 1, its fastest step between peak and peak + 1
    return start + a / fps, start + (b + 1) / fps, start + (peak + 0.5) / fps


def ask(cfg, about, kind, fits_when):
    """The model's {scope, serves, why, corrected_to} for one part and kind of operation, from the cache or from ollama; None when no answer came."""
    prompt = cfg['prompt'].format(about=about, operation=KINDS[kind], fits_when=fits_when or 'none given')
    key = hashlib.blake2b(json.dumps([cfg['model'], cfg['prompt'], about, kind, fits_when]).encode(), digest_size=10).hexdigest()
    cache = cfg.get('cache_dir') or os.path.join(tempfile.gettempdir(), 'check-a-rendered-video-cache')
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(cache, f'serves-about-{key}.json')
    if os.path.exists(path):
        with open(path) as f:
            return json.load(f)
    body = json.dumps({'model': cfg['model'], 'prompt': prompt, 'stream': False, 'format': 'json', 'keep_alive': cfg['keep_alive'],
                       'options': {'temperature': 0, 'num_predict': 300}}).encode()
    for attempt in range(cfg['attempts']):
        if attempt:
            time.sleep(cfg['backoff_s'] * 2 ** (attempt - 1))
        try:
            req = urllib.request.Request(cfg['endpoint'], body, {'Content-Type': 'application/json'})
            answer = json.loads(json.loads(urllib.request.urlopen(req, timeout=cfg['timeout_s']).read())['response'])
        except (OSError, ValueError, KeyError):
            continue
        if isinstance(answer, dict) and answer.get('scope') in SCOPES and isinstance(answer.get('serves'), bool):
            with open(path, 'w') as f:
                json.dump(answer, f)
            return answer
    return None


def overlap(a0, a1, b0, b1):
    return max(0.0, min(a1, b1) - max(a0, b0))


def operations(segment, at, secs, cfg, ctx, edit_file):
    """Each cell's measured movement and its timed operations, in output seconds of the whole cut and source seconds."""
    uniform = float(segment.get('speed') or 1)
    hold = segment.get('still') if segment.get('kind') == 'split' else segment.get('freeze')
    held = float(hold.get('duration') or 0) if isinstance(hold, dict) else 0.0
    head = segment.get('kind') == 'split' or (isinstance(hold, dict) and hold.get('mode') == 'head')
    play = at + held if held and head else at      # a head freeze plays the footage after the held frame
    out = []
    for source, cin, cout, crop, ramp in cells(segment):
        length = (float(cout) - cin) if cout is not None else (secs - held) * uniform
        ps = pieces(ramp, length, uniform)
        try:
            m0, m1, peak = motion(resolve(source, ctx, edit_file), cin, cin + length, crop, cfg['motion_width'], cfg['movement_frac'])
            movement = {'source': (m0, m1), 'instant': peak,
                        'output': (play + to_output(ps, m0 - cin), play + to_output(ps, m1 - cin)), 'instant_output': play + to_output(ps, peak - cin)}
        except (ValueError, OSError, KeyError) as exc:
            movement = {'unread': str(exc)}
        ops = []
        for a, b, s in ps:
            if s <= cfg['slow_at_most']:
                ops.append({'kind': 'slow', 'source': (cin + a, cin + b), 'output': (play + to_output(ps, a), play + to_output(ps, b)), 'speed': s})
        if held:
            instant = cin if head else cin + length - 1 / frame_rate(resolve(source, ctx, edit_file))      # the held frame: the first, or the last one played
            o0 = at if head else at + secs - held
            ops.append({'kind': 'freeze', 'source': (instant, instant), 'output': (o0, o0 + held)})
        out.append({'source': source, 'movement': movement, 'ops': ops})
    return out


def judge(op, movement, answer, cover, slack):
    """(status, words, correction) of one operation against the model's scope and the measured movement."""
    if not answer['serves']:
        return 'FAIL', f'does not serve what the part is about ({answer.get("why", "")})', answer.get('corrected_to')
    scope = answer['scope']
    if scope == 'none':
        return 'INFO', 'its timing does not matter for this part', None
    if 'unread' in movement:
        return 'WARN', f'the movement could not be measured ({movement["unread"]})', None
    m0, m1 = movement['source']
    o0, o1 = movement['output']
    if scope == 'whole_movement':
        if op['kind'] == 'freeze':
            return 'FAIL', 'a freeze holds one instant, and the part is about the whole movement', f'slow the whole movement, source {m0:.2f}-{m1:.2f} s, instead of holding one frame'
        span, whole = (op['source'], (m0, m1)) if op['kind'] == 'slow' else (op['output'], (o0, o1))
        share = overlap(*span, *whole) / max(whole[1] - whole[0], 1e-6)
        if share + 1e-6 < cover:
            fix = (f'slow source {m0:.2f}-{m1:.2f} s (the whole movement)' if op['kind'] == 'slow'
                   else f'keep it up over {o0:.2f}-{o1:.2f} s (the whole movement)')
            return 'FAIL', f'covers {share:.0%} of the whole movement (at least {cover:.0%})', fix
        return 'INFO', f'covers {share:.0%} of the whole movement', None
    instant, span = (movement['instant'], op['source']) if op['kind'] in ('slow', 'freeze') else (movement['instant_output'], op['output'])
    if not span[0] - slack <= instant <= span[1] + slack:
        return 'FAIL', f'does not hold the instant the part is about (measured at {instant:.2f} s)', f'put it on {instant:.2f} s'
    return 'INFO', f'holds the instant at {instant:.2f} s', None


def saturation(video, start, secs, rect, scale, sample_fps):
    """Mean colour saturation ((max - min) / max of each pixel's R, G, B, 0 for gray) of one rectangle of the rendered video over a span."""
    x, y, w, h = (int(round(v * scale)) for v in (rect['x'], rect['y'], rect['w'], rect['h']))
    ran = subprocess.run([FFMPEG, '-v', 'error', '-ss', f'{start:.3f}', '-t', f'{secs:.3f}', '-i', video, '-vf',
                          f'fps={sample_fps},crop={w}:{h}:{x}:{y},scale=64:-2,format=rgb24', '-f', 'rawvideo', '-'], capture_output=True, check=False)
    if ran.returncode != 0 or not ran.stdout:
        raise ValueError(f'ffmpeg could not read the cell: {ran.stderr.decode(errors="replace")[-200:]}')
    px = np.frombuffer(ran.stdout, np.uint8).reshape(-1, 3).astype(np.float32)
    hi, lo = px.max(axis=1), px.min(axis=1)
    return float(np.mean(np.where(hi > 0, (hi - lo) / np.maximum(hi, 1), 0)))


def told_apart(ctx, edit, edit_file, part, cfg):
    """For each split of two or more cells in the part (several things shown at once): is each cell told apart from the others, by a
    measured grade (one side drained to gray: its mean saturation at most gray_at_most while another's is above it; two clips that merely
    differ in natural colour are not told apart) or by a different mark laid over each cell? [(split id, at, secs, cells)]."""
    if part.get('segments'):
        found = [(sid, at, secs, rects) for sid, at, secs, rects in comparisons(edit_file)[0] if sid in part['segments'] and at is not None]
        overlays = edit.get('image_overlays') or []
        width = float((edit.get('encode') or {}).get('width') or 0)
        probe = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width', '-of', 'csv=p=0', ctx.preview],
                               capture_output=True, text=True, check=False)
        scale = float(probe.stdout.strip() or 0) / width if width else 1.0
    else:      # placed by span and cells in the rendered video's own pixels
        span = [float(t) for t in part['span']]
        found = [('span', span[0], span[1] - span[0], part['cells'])]
        overlays, scale = part.get('marks') or [], 1.0
    out = []
    for sid, at, secs, rects in found:
        read = []
        for rect in rects:
            marks = sorted({os.path.basename(g.get('image_path', '')) for g in overlays
                            if g.get('start') is not None and overlap(float(g['start']), float(g['end']), at, at + secs) > 0
                            and rect['x'] <= float(g.get('x', -1)) + float(g.get('width', 0)) / 2 < rect['x'] + rect['w']
                            and rect['y'] <= float(g.get('y', -1)) + float(g.get('width', 0)) / 2 < rect['y'] + rect['h']})
            read.append({'rect': rect, 'marks': marks, 'saturation': round(saturation(ctx.preview, at, secs, rect, scale, cfg['sample_fps']), 3)})
        out.append((sid, at, secs, read))
    return out


def part_operations(part, places, graphics, cfg, ctx, edit_file, out):
    """[(op, movement)] of one part, after a WARN for each named segment with no place on the spine."""
    name = part_name(part)
    found = []
    for sid in part.get('segments') or []:
        if sid not in places or places[sid][1] is None:
            out.append(Finding(NAME, 'WARN', f'part {name}: segment {sid} has no place on the spine, so it is not measured', data={'not_measured': True, 'part': name}))
            continue
        segment, at, secs = places[sid]
        found.extend((at, secs, cell) for cell in operations(segment, at, secs, cfg, ctx, edit_file))
    if not found:
        return [], None
    p0, p1 = min(at for at, _, _ in found), max(at + secs for at, secs, _ in found)
    timed = [(op, cell['movement']) for _, _, cell in found for op in cell['ops']]
    read = [cell['movement'] for _, _, cell in found if 'unread' not in cell['movement']]
    for g in graphics:
        g0, g1 = float(g['start']), float(g['end'])
        if overlap(g0, g1, p0, p1) > 0:
            near = [m for m in read if overlap(*m['output'], g0, g1) > 0] or read
            op = {'kind': 'graphic', 'output': (g0, g1), 'label': os.path.splitext(os.path.basename(g.get('image_path', '')))[0]}
            timed.append((op, near[0] if near else {'unread': 'no cell of the part has a readable movement'}))
    return timed, (p0, p1)


def run(ctx):
    cfg = dict(ctx.cfg['serves_about'], cache_dir=ctx.cfg['serves_about'].get('cache_dir') or ctx.cache_dir)
    edit_file = edit_path(ctx)
    edit = {}
    if os.path.isfile(edit_file):
        with open(edit_file, encoding='utf-8') as f:
            edit = json.load(f)
    places = {s.get('id'): (s, at, secs) for s, at, secs in clip_geometry().spine_places(edit)} if edit else {}
    graphics = [g for g in edit.get('image_overlays') or [] if g.get('start') is not None and g.get('end') is not None]
    out = []
    for part in parts(ctx):
        name = part_name(part)
        if not part.get('segments'):
            out.append(Finding(NAME, 'INFO', f'part {name}: placed by its span and cells, with no composition edit, so its slowed stretches and freezes are not read',
                               *[float(t) for t in part['span']], {'part': name, 'judges': 'serves', 'no_edit': True}))
        techniques = part.get('techniques') or []
        if not 1 <= len(techniques) <= 10:
            out.append(Finding(NAME, 'FAIL', f'part {name}: names {len(techniques)} techniques (1 to 10)', data={'judges': 'techniques', 'part': name}))
        fits = '; '.join(t['fits_when'] for t in techniques if isinstance(t, dict) and t.get('fits_when')) or None
        try:
            splits = told_apart(ctx, edit, edit_file, part, cfg)
        except ValueError as exc:
            splits = []
            out.append(Finding(NAME, 'WARN', f'part {name}: its cells could not be read ({exc}), so whether they are told apart is not measured',
                               data={'not_measured': True, 'judges': 'told-apart', 'part': name}))
        for sid, at, secs, read in splits:
            sats = [c['saturation'] for c in read]
            graded = min(sats) <= cfg['gray_at_most'] < max(sats)      # one side drained to gray, another in colour
            marked = all(c['marks'] for c in read) and len({tuple(c['marks']) for c in read}) == len(read)
            data = {'judges': 'told-apart', 'part': name, 'split': sid, 'cells': read, 'graded': graded, 'marked': marked}
            if graded or marked:
                by = ' and '.join(w for w, ok in (('one side drained to gray', graded), ('a different mark on each', marked)) if ok)
                out.append(Finding(NAME, 'INFO', f'part {name}: the {len(read)} things shown at once in {sid} are told apart by {by}', at, at + secs, data))
            else:
                data['corrected_to'] = 'tell each side apart: drain the wrong side to gray, or lay a different mark (a cross, a check) over each cell'
                out.append(Finding(NAME, 'FAIL', f'part {name}: the {len(read)} things shown at once in {sid} are not told apart (saturation '
                                   + ', '.join(f'{s:.2f}' for s in sats) + f', none at most {cfg["gray_at_most"]} beside one in colour; marks '
                                   + ', '.join('+'.join(c['marks']) or 'none' for c in read) + f'); corrected: {data["corrected_to"]}', at, at + secs, data))
        timed, window = part_operations(part, places, graphics, cfg, ctx, edit_file, out)
        if window and not timed:
            out.append(Finding(NAME, 'INFO', f'part {name}: no timed operation (slowed stretch, freeze or laid-over picture)', *window, {'part': name}))
        answers = {}
        for op, movement in timed:
            kind = op['kind']
            label = f'part {name}: {kind}' + (f' {op["label"]}' if op.get('label') else '') + f' at {op["output"][0]:.2f}-{op["output"][1]:.2f} s'
            if kind not in answers:
                answers[kind] = ask(cfg, part['about'], kind, fits)
            answer = answers[kind]
            if answer is None:
                out.append(Finding(NAME, 'WARN', f'{label}: the model could not be asked ({cfg["model"]} at {cfg["endpoint"]}), so whether it serves the part is not measured (blocking, not a pass)',
                                   op['output'][0], op['output'][1], {'not_measured': True, 'judges': 'serves', 'part': name}))
                continue
            status, words, fix = judge(op, movement, answer, cfg['cover_at_least'], cfg['instant_slack_s'])
            data = {'judges': 'serves', 'part': name, 'kind': kind, 'about': part['about'], 'scope': answer['scope'], 'answer': answer}
            if 'unread' in movement:
                data.update(not_measured=True, movement_unread=movement['unread'])
            else:
                data['movement_source'] = [round(x, 3) for x in movement['source']]
            if fix:
                data['corrected_to'] = fix
            out.append(Finding(NAME, status, f'{label}: {words}' + (f'; corrected: {fix}' if fix else ''), op['output'][0], op['output'][1], data))
    return out or [Finding(NAME, 'INFO', EMPTY_SET, data={'empty_set': True})]
