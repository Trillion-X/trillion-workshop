"""comparison-sync: two movements shown at once to be compared reach their contact on the same output frame.
Every split of two or more cells in the cut's composition edit (the spec's composition_edit, else the edit.json the cutter wrote beside the video)
is read where the renderer drew it: its place on the spine from the edit's frames (assemble-a-plan-into-a-cut clip_geometry.spine_places) and
each cell's rectangle from the compositor's own layout (media-composition split-cells.mjs). Each cell is measured by track-and-compare-movement
swing_contact.py (the frame its person's hands are fastest) in the cell's own source window, the reading the stack operation of
continue-an-existing-cut lines a comparison up by: the cell's source file (where the version's recipe read it, from the player's
<video>.files.json beside <video>.edit.json; else absolute, else under the spec's source_root, the edit's folder or the folder above it), from its in to its out, inside its crop, and the contact is placed on the output by the split's speed
((contact - in) / speed seconds into the split). A cell whose source is not on this computer, or whose time is its own (a still, a speed
ramp), is read from the delivered video over the split's seconds at the rectangle the compositor drew it in; data.cells[].read_from says which.
Why the source window (Dec 11 2026): on the forehand short's 540p preview each cell is 304x270, and the pose reader put the bottom cell's
contact at frame 61 (the follow-through, where the arm whips fastest) while its source window, and the eye on a frame sheet, put the ball on the
racket at frame 48 to 51, beside the top cell's 48 to 50; the cells were in step and the check said 13 frames apart.
The cells' contact frames, in output frames, may differ by at most max_frames;
more is a FAIL naming the split, each cell's contact frame and second, and the difference. A cell with no swing in it (still, or a person
too small or too blurred to read), or one the pose reader could not read, leaves its split not measured (a WARN with data.not_measured, which a gate counts as unanswered), unless no
cell of the split holds a swing (then the split shows no movement and is not a movement comparison). A cut whose edit has no split of two or
more cells is an empty set.
Limits (comparison_sync): max_frames, python (the interpreter with numpy and ultralytics that runs the pose reader), checkpoint (the pose
model: a path or its kept row {"row", "owner"}), shell (the installed command that fetches a kept checkpoint, or null), device, height
(the pose decode height), min_speed and min_arc (swing_contact.py's swing rules, in body heights).
Why (the owner's correction, Dec 9 2026, about a short-form cut's stacked opening): "the initial clip they are not synced up ... the bottom swing (the good
one) is way ahead the contact is way earlier like it doesnt make sense." Measured there: bottom cell contact at frame 36, top at frame 56."""
import importlib.util
import json
import os
import subprocess

from .. import media
from ..report import Finding

NAME = 'comparison-sync'
EMPTY_SET = 'no split of two or more cells in the composition edit'
TOOLS = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))))
SPLIT_CELLS = os.path.join(TOOLS, 'media-composition/do-work/split-cells.mjs')
SWING_CONTACT = os.path.join(TOOLS, 'track-and-compare-movement/do-work/swing_contact.py')
CLIP_GEOMETRY = os.path.join(TOOLS, 'assemble-a-plan-into-a-cut/do-work/clip_geometry.py')
FILES_ROAD = os.path.join(TOOLS, 'track-and-compare-movement/do-work/files_road.py')


def files_road():
    """The movement tools' one road to a file Files holds: a local copy kept once by identity (the road the pose model is read by)."""
    spec = importlib.util.spec_from_file_location('files_road_for_comparison_sync', FILES_ROAD)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def clip_geometry():
    """The cutter's one reading of a segment's place on the spine (spine_places), loaded from its file."""
    spec = importlib.util.spec_from_file_location('clip_geometry_for_comparison_sync', CLIP_GEOMETRY)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def edit_path(ctx):
    """The composition edit the video was rendered from: the spec's composition_edit (beside the spec when relative), else edit.json beside the video."""
    given = ctx.spec.get('composition_edit')
    if given:
        return given if os.path.isabs(given) else os.path.join(os.path.dirname(os.path.abspath(ctx.preview)), given)
    # the edit the context found the way every check finds it (the --edit given, else <video name>.edit.json beside the video)
    if getattr(ctx, 'composition_path', None):
        return ctx.composition_path
    return os.path.join(os.path.dirname(os.path.abspath(ctx.preview)), 'edit.json')


def comparisons(edit_file):
    """[(split id, start s, seconds, [cells])] of every split of two or more cells, with its place on the spine."""
    ran = subprocess.run(['node', SPLIT_CELLS, edit_file], capture_output=True, text=True, check=False)
    answer = json.loads((ran.stdout or '{}').strip().splitlines()[-1] or '{}')
    if ran.returncode != 0 or 'result' not in answer:
        raise ValueError(f'split-cells.mjs could not read the edit: {answer.get("error") or ran.stderr[-200:]}')
    with open(edit_file, encoding='utf-8') as f:
        edit = json.load(f)
    geometry = clip_geometry()
    places = geometry.spine_places(edit)
    out = []
    for split in answer['result']['splits']:
        if split['sources'] < 2:
            continue
        _, at, secs = places[split['index']]
        out.append((split['id'] or f'segment {split["index"]}', at, secs, split['cells']))
    return out, geometry.fps_of(edit)


def needs(ctx):
    if not os.path.isfile(edit_path(ctx)):
        return f'no composition edit: {edit_path(ctx)} is not a file (give spec.composition_edit, or keep edit.json beside the video)'
    found, _ = comparisons(edit_path(ctx))
    if not found:
        return EMPTY_SET
    if any(at is None for _, at, _, _ in found):
        return 'the edit gives no frames for a segment before a comparison, so its place in the cut is unknown'
    return None


def read_rect(cell, scale):
    """The cell's rectangle (in the edit's frame) in the pixels of the video it is read from: a 540p preview is the edit's frame scaled down, so a
    cell cut out at the edit's own pixels would lie outside it (ffmpeg: invalid argument) and the comparison would never be measured at the stage
    people look at the cut. Whole, even numbers, as the crop filter takes them."""
    if abs(scale - 1) < 0.001:
        return cell['w'], cell['h'], cell['x'], cell['y']
    even = lambda value: max(2, 2 * round(value * scale / 2))
    return even(cell['w']), even(cell['h']), max(0, round(cell['x'] * scale)), max(0, round(cell['y'] * scale))


def read_scale(ctx, edit_file):
    """The video's height over the edit's encoded height (1 when the edit names no size)."""
    with open(edit_file, encoding='utf-8') as f:
        encoded = (json.load(f).get('encode') or {}).get('height')
    return media.probe(ctx.preview)['height'] / encoded if isinstance(encoded, (int, float)) and encoded > 0 else 1.0


def files_beside(edit_file):
    """{name: path or stream address} the player wrote beside the preview (<video>.files.json beside <video>.edit.json): where the recipe
    read each file the edit names. {} when there is none."""
    if not edit_file.endswith('.edit.json'):
        return {}
    try:
        with open(edit_file[:-len('.edit.json')] + '.files.json', encoding='utf-8') as f:
            held = json.load(f)
    except (OSError, ValueError):
        return {}
    return held if isinstance(held, dict) else {}


def readable(path):
    """A file on this computer, or a Files stream address ffmpeg reads by range."""
    return path.startswith(('http://', 'https://')) or os.path.isfile(path)


def resolve(path, ctx, edit_file, shell=None):
    """A source path as the compositor reads it: where the version's recipe read it (the player's files map beside the edit: a path, or
    {identity} for a file Files holds, read as the local copy kept once by that identity, fetched through `shell` when none is here), else
    absolute, else under the spec's source_root, the edit's folder or the folder above it. A held file that cannot be copied resolves to its
    own name, which no reader finds, so the cell is read from the delivered video."""
    held = files_beside(edit_file).get(path)
    if isinstance(held, str) and held:
        return held
    if isinstance(held, dict) and str(held.get('identity') or '').startswith('1f:'):
        try:
            return files_road().local_copy({'identity': held['identity'], 'name': os.path.basename(path)}, shell=shell)[0]
        except Exception:  # noqa: BLE001  the road's own refusal (no shell, a failed fetch): the cell falls back, read_from says so
            return path
    if os.path.isabs(path) or path.startswith(('http://', 'https://')):
        return path
    roots = [ctx.spec.get('source_root'), os.path.dirname(edit_file), os.path.dirname(os.path.dirname(edit_file))]
    for root in roots:
        if root and os.path.isfile(os.path.join(root, path)):
            return os.path.join(root, path)
    return os.path.join(roots[0] or roots[1], path)


def source_window(ctx, edit_file, segment, index, secs, shell=None):
    """(file, in, out, crop or None, speed) of cell `index` of a split as the compositor plays it, or None when it cannot be read there: its
    source is not on this computer, or its time is its own (a still or a speed ramp)."""
    sources = segment.get('sources') or []
    s = sources[index] if index < len(sources) else None
    s = {'source': s} if isinstance(s, str) else s
    if not isinstance(s, dict) or not isinstance(s.get('source'), str) or segment.get('still') or s.get('speed_ramp'):
        return None
    path = resolve(s['source'], ctx, edit_file, shell)
    if not readable(path):
        return None
    speed = segment.get('speed') if isinstance(segment.get('speed'), (int, float)) and segment['speed'] > 0 else 1.0
    start = float(s.get('in') or 0)
    end = float(s['out']) if isinstance(s.get('out'), (int, float)) else start + secs * speed
    return path, start, end, s.get('crop'), speed


def swing(c, video, start, end, crop):
    """swing_contact.py over [start, end] s of a video inside a crop 'w:h:x:y': (result, None, None) for a swing, (None, why, 'no_swing') for
    none, (None, why, 'unread') when the reader failed."""
    argv = [c['python'], SWING_CONTACT, '--video', video, '--from', f'{start:.4f}', '--to', f'{end:.4f}',
            *(['--crop', crop] if crop else []), '--checkpoint', json.dumps(c['checkpoint']) if isinstance(c['checkpoint'], dict) else c['checkpoint'],
            '--device', c['device'], '--height', str(c['height']), '--min-speed', str(c['min_speed']), '--min-arc', str(c['min_arc'])]
    if c.get('shell'):
        argv += ['--shell', c['shell']]
    ran = subprocess.run(argv, capture_output=True, text=True, check=False)
    last = (ran.stdout or '').strip().splitlines()[-1:] or ['']
    try:
        answer = json.loads(last[0])
    except ValueError:
        answer = {}
    if 'result' in answer:
        return answer['result'], None, None
    if answer.get('no_swing'):
        return None, answer['error'], 'no_swing'
    return None, f'swing_contact.py could not read the cell: {answer.get("error") or (ran.stderr or "")[-300:]}', 'unread'


def cell_contact(ctx, c, at, secs, cell, scale=1.0):
    """A cell read from the delivered video over the split's seconds, at the rectangle the compositor drew it in."""
    w, h, x, y = read_rect(cell, scale)
    return swing(c, ctx.preview, at, at + secs, f'{w}:{h}:{x}:{y}')


def source_contact(c, window, at, fps):
    """A cell read in its own source window (file, in, out, crop, speed), its contact placed on the output by the split's speed: contact_frame
    in output frames of the split, contact_s in seconds of the cut."""
    path, start, end, crop, speed = window
    r, why, kind = swing(c, path, start, end, f'{crop["w"]}:{crop["h"]}:{crop["x"]}:{crop["y"]}' if isinstance(crop, dict) else None)
    if r is None:
        return r, why, kind
    into = (r['contact_s'] - start) / speed
    return {**r, 'contact_frame': round(into * fps), 'contact_s': at + into, 'source_contact_s': r['contact_s']}, None, None


def run(ctx):
    c = ctx.cfg['comparison_sync']
    found, fps = comparisons(edit_path(ctx))
    scale = read_scale(ctx, edit_path(ctx))
    with open(edit_path(ctx), encoding='utf-8') as f:
        splits = {s.get('id'): s for s in (json.load(f).get('spine') or {}).get('segments', []) if s.get('kind') == 'split'}
    out = []
    for sid, at, secs, cells in found:
        windows = [source_window(ctx, edit_path(ctx), splits.get(sid) or {}, i, secs, c.get('shell')) for i in range(len(cells))]
        read = [source_contact(c, w, at, fps or 30.0) if w else cell_contact(ctx, c, at, secs, cell, scale) for w, cell in zip(windows, cells)]
        cells_read = [{'cell': i, 'rect': cells[i], 'read_from': 'source window' if windows[i] else 'delivered video',
                       **({'source': windows[i][0], 'in': windows[i][1], 'out': windows[i][2], 'speed': windows[i][4]} if windows[i] else {}),
                       **({'contact_frame': r['contact_frame'], 'contact_s': round(r['contact_s'], 3)} if r else {kind: why})}
                      for i, (r, why, kind) in enumerate(read)]
        if all(kind == 'no_swing' for _, _, kind in read):
            out.append(Finding(NAME, 'INFO', f'{sid}: no cell shows a swing ({read[0][1]}), so it is not a movement comparison', at, at + secs,
                               {'split': sid, 'cells': cells_read, 'empty_set': True}))
            continue
        if any(r is None for r, _, _ in read):
            out.append(Finding(NAME, 'WARN', f'{sid}: a cell has no readable swing, so the comparison is not measured: '
                               + '; '.join(f'cell {i}: {why}' for i, (r, why, _) in enumerate(read) if r is None), at, at + secs,
                               {'split': sid, 'cells': cells_read, 'not_measured': True}))
            continue
        frames = [r['contact_frame'] for r, _, _ in read]
        apart = max(frames) - min(frames)
        said = ', '.join(f'cell {x["cell"]} at frame {x["contact_frame"]} of the split ({x["contact_s"]:.2f}s in the cut)' for x in cells_read)
        data = {'split': sid, 'cells': cells_read, 'frames_apart': apart, 'seconds_apart': round(apart / (fps or read[0][0]['fps']), 3), 'max_frames': c['max_frames']}
        if apart > c['max_frames']:
            out.append(Finding(NAME, 'FAIL', f'{sid}: the movements reach contact {apart} frames apart ({data["seconds_apart"]:.2f}s), over {c["max_frames"]}: {said}',
                               at, at + secs, data))
        else:
            out.append(Finding(NAME, 'INFO', f'{sid}: contact {apart} frames apart (at most {c["max_frames"]}): {said}', at, at + secs, data))
    return out
