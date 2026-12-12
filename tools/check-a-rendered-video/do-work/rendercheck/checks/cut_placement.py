"""cut-placement: a cut in the wrong place, in any video (a correction, Dec 9 2026, about a short-form cut: "there are several frames in here
that are blips from another frame that shouldnt have been there" and "this is not just an issue for tennis but for anything"). Four cases,
each a FAIL unless the cut's edit marks the clip "flash": true:
  1. shown too briefly: a picture on screen for less than seen.shot, in the edit's clip list or by the pixels of any panel;
  2. an insert too short to read: a picture of another shot between two stretches of one shot (A, B, A) on screen for less than
     seen.insert, in the edit (A's two clips share a recording) or by the pixels of any panel (the frames either side of the run match);
  3. a replay: a clip that shows again seconds of its recording the clip before it already showed;
  4. a cut mid-movement: a cut into another moment (another recording, or its own at a second that is not the next frame) while the
     outgoing picture still moves faster than its recording usually does in the cut, so a movement stops part-way, or two movements are
     spliced into what reads as one; the incoming clip may name what such a join shows ("shows_between": "...").
The minimums are the person's one table of how long a thing must be on screen to be seen (limits section `seen`: shot, insert); this
check's own numbers are in its section `cut_placement`.

The edit: media-composition spine.segments from --edit, or found beside the video by cut_placement.edit_globs. A clip's recording is its
framing.recording identity, else its source. Two trims of the same media file are compared on that file's clock. Across files,
the recording second is framing.source_in (else its in, or its still's at). No edit found:
cases 1 to 4 by the edit are not measured, and say so; the pixel measures of 1 and 2 still run.

The pixels: the video is sampled at sample_long_px on its long side and cut into panels (shares of the frame: the whole frame and each
panel of a split layout). In each panel a frame is a cut when at least cut_share of its tiles (tile_px) change by tile_diff or more and
its mean change is cut_ratio times the largest of the window_frames frames on each side (a pan or a swing changes every frame, a cut
one). Overlay pixels (overlay.mov alpha) are left out. Movement at a cut is the mean change of the moving_tiles most changed tiles over
the outgoing clip's last rest_frames frames, against the median of every frame of its recording's clips in the cut: moving_ratio times it
or more is mid-movement."""
import glob
import os

import numpy as np
from scipy.ndimage import maximum_filter1d

from .. import jsonio, media
from ..report import Finding

NAME = 'cut-placement'


def needs(ctx):
    return None


def read_edit(ctx, c):
    """Read the exact edit when named, otherwise use the first match of edit_globs beside the video."""
    if ctx.requested_composition:
        if os.path.isfile(ctx.requested_composition):
            return ctx.requested_composition, ctx.composition
        return None, {}
    base = os.path.dirname(ctx.preview)
    vid = os.path.splitext(os.path.basename(ctx.preview))[0]
    for pattern in c['edit_globs']:
        hits = [h for h in sorted(glob.glob(os.path.join(base, pattern.format(id=glob.escape(vid))))) if os.path.isfile(h)]
        if hits:
            return hits[0], jsonio.read(hits[0])
    return None, {}


def edit_clips(edit, fps):
    """The edit's shown clips laid end to end as the renderer lays the spine: dicts of id, start and seconds in the cut, flash, and
    recording and from (its recording second, None when the clip names none)."""
    out, at = [], 0.0
    for s in (edit.get('spine') or {}).get('segments') or []:
        if s.get('hidden') is True:
            continue
        if isinstance(s.get('frames'), int):
            secs = s['frames'] / fps
        elif isinstance(s.get('duration'), (int, float)):
            secs = float(s['duration'])
        elif isinstance(s.get('out'), (int, float)):
            secs = s['out'] - (s.get('in') or 0.0)
        else:
            raise ValueError(f'edit clip {s.get("id")} has no frames, duration or out: its length on screen is unknown')
        framing = s.get('framing') if isinstance(s.get('framing'), dict) else {}
        still = s.get('still') if isinstance(s.get('still'), dict) else {}
        start = framing.get('source_in', s.get('in', still.get('at')))
        out.append({'id': str(s.get('id')), 'start': at, 'secs': secs, 'flash': s.get('flash') is True,
                    'source': s.get('source'), 'source_identity': s.get('source_identity'), 'file_in': s.get('in'),
                    'recording': framing.get('recording') or s.get('source'), 'from': start if isinstance(start, (int, float)) else None,
                    'moves': not still, 'between': s.get('shows_between') if isinstance(s.get('shows_between'), str) and s.get('shows_between').strip() else None})
        at += secs
    return out


def same_recording_starts(before, after):
    """Two trims of one file use its actual in-points, even when they inherited the same framing anchor."""
    before_id, after_id = before['source_identity'], after['source_identity']
    if before_id and after_id:
        same_file = before_id == after_id
    else:
        same_file = bool(before['source']) and before['source'] == after['source']
    if same_file and all(isinstance(clip['file_in'], (int, float)) for clip in (before, after)):
        return before['file_in'], after['file_in']
    return before['from'], after['from']


def hidden_by_overlay(ctx, c, n, w, h):
    """(n, h, w) bool: pixels an overlay (overlay.mov alpha) covers, a few frames either side so a graphic's entrance is not a cut."""
    hidden = np.zeros((n, h, w), bool)
    if not ctx.overlay:
        return hidden
    al = media.alpha_frames(ctx.overlay, w, h)
    off = round(ctx.overlay_t0 * ctx.fps)
    lo, hi = max(off, 0), min(off + len(al), n)
    if hi > lo:
        hidden[lo:hi] = al[lo - off:hi - off] >= c['alpha_threshold']
    return maximum_filter1d(hidden, size=2 * c['alpha_dilate_frames'] + 1, axis=0)


def tile_change(f, seen, c):
    """(n-1, tiles) mean change of each judged tile between frame k and k+1 (nan where too little of a tile is seen)."""
    n, h, w = f.shape
    tx, ty = c['tile_px']
    cols, rows = max(1, w // tx), max(1, h // ty)
    f, seen = f[:, :rows * ty, :cols * tx], seen[:, :rows * ty, :cols * tx]
    both = seen[1:] & seen[:-1]
    total = (np.abs(np.diff(f, axis=0)) * both).reshape(n - 1, rows, ty, cols, tx).sum(axis=(2, 4)).reshape(n - 1, -1)
    count = both.reshape(n - 1, rows, ty, cols, tx).sum(axis=(2, 4)).reshape(n - 1, -1)
    return np.where(count >= 0.5 * tx * ty, total / np.maximum(count, 1), np.nan)


def panel_cuts(change, c):
    """Frame indices k (1..n-1) where the panel's picture cuts between frame k-1 and k (see the module's pixels)."""
    judged = ~np.isnan(change)
    counted = judged.sum(axis=1)
    share = np.where(counted > 0, (np.nan_to_num(change) >= c['tile_diff']).sum(axis=1) / np.maximum(counted, 1), 0.0)
    mean = np.where(counted > 0, np.nan_to_num(change).sum(axis=1) / np.maximum(counted, 1), 0.0)
    k = c['window_frames']
    cuts = []
    for i in range(len(mean)):
        around = np.concatenate([mean[max(0, i - k):i], mean[i + 1:i + 1 + k]])
        floor = max(float(around.max()) if len(around) else 0.0, c['still_floor'])
        if share[i] >= c['cut_share'] and mean[i] >= c['cut_ratio'] * floor:
            cuts.append(i + 1)
    return cuts, mean


def inside_flash(t0, t1, flashes, fps):
    return any(fa - 1 / fps <= t0 and t1 <= fb + 1 / fps for fa, fb in flashes)


def frames_of(start, secs, fps):
    return round(start * fps), round((start + secs) * fps)


def by_edit(clips, seen, fps, path):
    """Cases 1 to 3 from the edit's clip list."""
    out = []
    for k, x in enumerate(clips):
        a, b = frames_of(x['start'], x['secs'], fps)
        where = {'clip': x['id'], 'frames': [a, b - 1], 'seconds': round(x['secs'], 4), 'edit': path, 'by': 'edit'}
        if x['flash']:
            continue
        if x['secs'] < seen['shot'] - 0.5 / fps:
            out.append(Finding(NAME, 'FAIL', f'edit clip {x["id"]} is shown for {b - a} frames ({x["secs"]:.3f} s, frames {a}-{b - 1}), under '
                               f'seen.shot {seen["shot"]} s, and its edit entry does not mark it "flash": true', x['start'], x['start'] + x['secs'],
                               {**where, 'case': 'shown too briefly'}))
        elif 0 < k < len(clips) - 1 and x['secs'] < seen['insert'] - 0.5 / fps:
            before, after = clips[k - 1], clips[k + 1]
            if before['recording'] and before['recording'] == after['recording'] != x['recording']:
                out.append(Finding(NAME, 'FAIL', f'edit clip {x["id"]} is an insert of another shot for {b - a} frames ({x["secs"]:.3f} s, frames {a}-{b - 1}) '
                                   f'between {before["id"]} and {after["id"]} of one recording, under seen.insert {seen["insert"]} s',
                                   x['start'], x['start'] + x['secs'], {**where, 'case': 'insert too short to read'}))
        # a replay is moving picture shown twice: a held still shows one frame, so the span it holds a frame of is no replay of it
        if k and x['recording'] and clips[k - 1]['recording'] == x['recording'] and clips[k - 1]['moves'] and x['moves']:
            p = clips[k - 1]
            before, after = same_recording_starts(p, x)
            if before is None or after is None:
                continue
            repeated_from = max(before, after)
            repeated_to = min(before + p['secs'], after + x['secs'])
            if repeated_to - repeated_from > 0.5 / fps:
                out.append(Finding(NAME, 'FAIL', f'edit clip {x["id"]} shows again {repeated_from:.3f}-{repeated_to:.3f} s of the same footage, '
                                   f'which {p["id"]} showed just before it', x['start'], x['start'] + x['secs'], {**where, 'case': 'a replay'}))
    return out


def mid_movement(clips, whole, c, fps, n):
    """Case 4: each join into another moment (another recording, or its own recording at a second that is not the next frame) where the
    outgoing picture is still moving: its last rest_frames frames move moving_ratio times the usual movement of its recording in this cut
    (the median over every frame of that recording's clips) or more. A movement then runs on across the cut into a different moment: it
    stops part-way, or two movements read as one. The incoming clip's edit entry may name what the join shows ("shows_between")."""
    out = []
    top = np.sort(np.nan_to_num(whole), axis=1)[:, -c['moving_tiles']:].mean(axis=1)
    usual_of = {}
    for x in clips:
        if x['recording'] and x['moves']:
            a, b = frames_of(x['start'], x['secs'], fps)
            usual_of.setdefault(x['recording'], []).append(top[a:max(a, min(b, n) - 1)])
    usual_of = {r: float(np.median(np.concatenate(v))) for r, v in usual_of.items() if sum(len(p) for p in v)}
    for p, x in zip(clips, clips[1:]):
        if x['flash'] or x['between'] or not (p['recording'] and p['moves'] and x['moves']):
            continue
        same = p['recording'] == x['recording']
        if same:
            before, after = same_recording_starts(p, x)
            if before is None or after is None or abs(after - (before + p['secs'])) <= 1.5 / fps:
                continue
        a, b = frames_of(p['start'], p['secs'], fps)
        if b - a < 2 * c['rest_frames'] or b > n:
            continue
        ending = float(top[b - 1 - c['rest_frames']:b - 1].mean())
        usual = max(usual_of.get(p['recording'], 0.0), c['still_floor'])
        if ending >= c['moving_ratio'] * usual:
            where = (f'jumps within one recording ({before + p["secs"]:.3f} s to {after:.3f} s)' if same
                     else 'joins another recording')
            out.append(Finding(NAME, 'FAIL', f'the cut from {p["id"]} to {x["id"]} at {b / fps:.3f} s (frame {b}) {where} while the picture is still '
                               f'moving, {ending / usual:.1f} times its recording\'s usual movement: a movement cut part-way or spliced into another. '
                               'Shorten the line so the cut lands after the movement ends, or continue from the frame it stopped; never pad the '
                               'footage. A join meant to show something between names it in the edit ("shows_between")',
                               b / fps, b / fps, {'case': 'a cut mid-movement', 'clips': [p['id'], x['id']], 'frame': b, 'same_recording': same,
                                                  'moving': round(ending, 2), 'usual': round(usual, 2), 'by': 'edit and pixels'}))
    return out


def by_pixels(f, seen_px, c, seen, fps, flashes):
    """Cases 1 and 2 from the pixels of each panel."""
    n, h, w = f.shape
    runs = {}
    for p in c['panels']:
        x0, y0 = round(p['x'] * w), round(p['y'] * h)
        x1, y1 = round((p['x'] + p['w']) * w), round((p['y'] + p['h']) * h)
        pf = f[:, y0:y1, x0:x1]
        cuts, mean = panel_cuts(tile_change(pf, seen_px[:, y0:y1, x0:x1], c), c)
        edges = [0] + cuts + [n]
        for a, b in zip(edges, edges[1:]):
            if b - a < seen['shot'] * fps - 0.5:
                runs.setdefault((a, b, 'shown too briefly'), []).append(p['name'])
            elif b - a < seen['insert'] * fps - 0.5 and a > 0 and b < n:
                # A, B, A: the frame before the run and the frame after it are one shot
                across = float(np.abs(pf[b] - pf[a - 1]).mean())
                if across < c['insert_match'] * min(mean[a - 1], mean[b - 1]):
                    runs.setdefault((a, b, 'insert too short to read'), []).append(p['name'])
    out = []
    for (a, b, case), panels in sorted(runs.items()):
        t0, t1 = a / fps, b / fps
        least = seen['shot'] if case == 'shown too briefly' else seen['insert']
        marked = inside_flash(t0, t1, flashes, fps)
        words = f'{" and ".join(panels)}: frames {a}-{b - 1} ({t0:.3f}-{t1:.3f} s) show a picture for {b - a} frames between two cuts'
        words += ', inside a flash the edit marks' if marked else (f', under seen.shot {least} s' if case == 'shown too briefly'
                                                                   else f', of another shot between two stretches of one shot, under seen.insert {least} s')
        out.append(Finding(NAME, 'INFO' if marked else 'FAIL', words, t0, t1, {'panels': panels, 'frames': [a, b - 1], 'case': case, 'by': 'pixels'}))
    return out


def edit_rate(edit):
    """The frame rate the edit is rendered at (encode.fps, "30/1" or a number), or None: its clips' frames count at this rate, and a
    proxy of the cut whose container names another rate (a variable-rate preview reads 240/1) is still one frame per edit frame."""
    rate = (edit.get('encode') or {}).get('fps')
    if isinstance(rate, (int, float)) and rate > 0:
        return float(rate)
    if isinstance(rate, str) and '/' in rate:
        num, den = rate.split('/', 1)
        return float(num) / float(den) if float(den) else None
    return None


def run(ctx):
    c = ctx.cfg['cut_placement']
    seen = ctx.cfg['seen']
    out = []
    path, edit = read_edit(ctx, c)
    fps = edit_rate(edit) or ctx.fps
    clips = edit_clips(edit, fps) if path else []
    if path is None:
        expected = ctx.requested_composition or f'cut_placement.edit_globs: {", ".join(c["edit_globs"])}'
        out.append(Finding(NAME, 'WARN', f'the cut\'s edit was not found ({expected}): its clip list is not read, '
                           'so a brief clip, a replay and a cut mid-movement the pixels cannot tell apart are not measured', data={'not_measured': True}))
    out += by_edit(clips, seen, fps, path)
    w, h = media.detect_size(ctx.info, c['sample_long_px'], c['sample_long_px'])
    f = media.frames(ctx.preview, w, h).astype(np.float32)
    n = len(f)
    seen_px = ~hidden_by_overlay(ctx, c, n, w, h)
    out += by_pixels(f, seen_px, c, seen, fps, [(x['start'], x['start'] + x['secs']) for x in clips if x['flash']])
    out += mid_movement(clips, tile_change(f, seen_px, c), c, fps, n)
    if not any(x.status == 'FAIL' for x in out):
        tail = '' if path is None else f'; {os.path.basename(path)} has no replay and no cut mid-movement'
        out.append(Finding(NAME, 'INFO', f'every picture is on screen for at least seen.shot {seen["shot"]} s and every insert for seen.insert {seen["insert"]} s '
                           f'in {", ".join(p["name"] for p in c["panels"])}' + tail))
    return sorted(out, key=lambda x: (x.t is None, x.t or 0.0))
