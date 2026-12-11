"""comparison-sync: two movements shown at once to be compared reach their contact on the same output frame.
Every split of two or more cells in the cut's composition edit (the spec's composition_edit, else the edit.json the cutter wrote beside the video)
is read where the renderer drew it: its place on the spine from the edit's frames (assemble-a-plan-into-a-cut clip_geometry.spine_places) and
each cell's rectangle from the compositor's own layout (media-composition split-cells.mjs). Each cell of the delivered video, over the split's
seconds, is measured by track-and-compare-movement swing_contact.py: the frame its person's hands are fastest (the same reading the stack
operation of continue-an-existing-cut times a comparison by). The cells' contact frames, in output frames, may differ by at most max_frames;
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


def cell_contact(ctx, c, at, secs, cell, scale=1.0):
    """(result, None, None) for a cell with a swing, (None, why, 'no_swing') for a cell with none, (None, why, 'unread') when the reader failed."""
    w, h, x, y = read_rect(cell, scale)
    argv = [c['python'], SWING_CONTACT, '--video', ctx.preview, '--from', f'{at:.4f}', '--to', f'{at + secs:.4f}',
            '--crop', f'{w}:{h}:{x}:{y}', '--checkpoint', json.dumps(c['checkpoint']) if isinstance(c['checkpoint'], dict) else c['checkpoint'],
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


def run(ctx):
    c = ctx.cfg['comparison_sync']
    found, fps = comparisons(edit_path(ctx))
    scale = read_scale(ctx, edit_path(ctx))
    out = []
    for sid, at, secs, cells in found:
        read = [cell_contact(ctx, c, at, secs, cell, scale) for cell in cells]
        cells_read = [{'cell': i, 'rect': cells[i], **({'contact_frame': r['contact_frame'], 'contact_s': round(r['contact_s'], 3)} if r else {kind: why})}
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
