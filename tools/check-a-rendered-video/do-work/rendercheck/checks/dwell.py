"""dwell: every thing the cut shows a viewer stays on screen long enough to be seen and understood, against the limits' one
table of minimums, `seen` (seconds by kind: freeze, slow, graphic, text; shot and insert are the cut-placement check's).

Three measures, each reported on its own:
  1. graphics laid over the cut (overlay.mov alpha with the spec's events or the drawn timeline): a graphic's hold is the time
     from its last element landing to the end of its stretch. A graphic with words needs max(seen.text, unnarrated words x
     s_per_word + items x s_per_item), at least dense_min_s when dense; an element on screen long enough to read its own words by
     the end of the stretch is already read; a word spoken aloud as it lands counts as read; a caption that follows the speech
     (drawn_spec.follows_speech) owes no hold. A graphic with no words (an arrow, a circle, a picture: picture_types, or a spec with
     no string anywhere) is still something to see: it needs seen.graphic.
  2. the edit (media-composition spine and image_overlays, found by the cut-placement check's edit reader): every freeze, held
     frame, slowed stretch and laid-over picture (rendercheck/shown.py, the reader the cut's makers refuse with) against seen.
     No edit found: this measure is not measured, and says so.
  3. the pixels: a freeze the edit does not name (a held frame made any other way) is a run of at least freeze_min_frames + 1
     frames whose picture, outside the overlay, changes by less than same_diff, with moving picture on both sides (mean change at
     least move_diff within window_frames) that is not a cut (the change into the next picture is under cut_ratio times the change
     of the moving picture before it). Its length is
     judged against seen.freeze.
Why (Dec 9 2026): this check measured only words on overlay graphics; a picture-only graphic was "n/a for reading time" and a
freeze or slow-down in the picture was never measured, so v26's 0.4 s slowed contact and its pointing marks passed unmeasured."""
import os
import re

import numpy as np

from drawn_spec import follows_speech      # beside the rendercheck package in do-work: one caption rule for every checker

from .. import jsonio, media, shown
from ..report import Finding
from .cut_placement import edit_clips, edit_path, edit_rate, hidden_by_overlay

NAME = 'dwell'


def needs(ctx):
    return None


def element_strings(value, ignore, key=None):
    """Every string on an element and its children, whatever the element type, except values under the ignored keys."""
    if isinstance(value, str):
        return [] if key in ignore else [value]
    if isinstance(value, dict):
        return [s for k, v in value.items() for s in element_strings(v, ignore, k)]
    if isinstance(value, list):
        return [s for v in value for s in element_strings(v, ignore, key)]
    return []


def tokens(text):
    return [w for w in re.findall(r"[a-z0-9']+", text.lower()) if w]


def narrated_words(ctx, ev, text, spoken, c):
    """How many of the element's words are spoken aloud as it lands: the same word occurs in the preview's word timings within
    narrate_window_s after the element appears (and narrate_lead_s before it)."""
    start = ctx.element_start(ev)
    if start is None or not spoken:
        return 0
    lo = ctx.overlay_t0 + start - c['narrate_lead_s']
    hi = ctx.overlay_t0 + start + c['narrate_window_s']
    said = [tokens(w['w'])[0] for w in spoken if lo <= w['s'] <= hi and tokens(w['w'])]
    return sum(1 for w in tokens(text) if w in said)


def stretches(covered, ofps, gap_s):
    out, start, last = [], None, None
    for i, on in enumerate(covered):
        if on:
            if start is None:
                start = i
            last = i
        elif start is not None and (i - last) / ofps > gap_s:
            out.append((start, last + 1))
            start = None
    if start is not None:
        out.append((start, last + 1))
    return out


def graphics(ctx, c, seen):
    """Measure 1: each graphic laid over the cut against what it shows."""
    if not (ctx.overlay and (ctx.spec.get('events') or ctx.timeline)):
        return [Finding(NAME, 'INFO', 'no graphic is laid over the cut (no overlay.mov with spec events or a timeline)', data={'empty_set': True})]
    a = ctx.overlay_alpha()
    ofps = ctx.overlay_fps()
    t0 = ctx.overlay_t0
    covered = (a > ctx.cfg['in_frame']['alpha_threshold']).mean(axis=(1, 2)) > c['min_cover_frac']
    landings = [float(e['at']) for e in (ctx.timeline or {}).get('elements', []) if 'at' in e]
    events = [(ctx.element_start(ev), ev) for ev in ctx.spec.get('events', [])]
    spoken = ctx.words_if_present()
    skip_keys = set(c['non_text_keys'])
    wordless = not any(element_strings(ev, skip_keys) for ev in ctx.spec.get('events', []))      # a spec with no string anywhere lays only pictures
    out = []
    prev_end = float('-inf')
    for i, j in stretches(covered, ofps, c['gap_s']):
        s, e = i / ofps, j / ofps
        last = [t for t in landings if s - c["lead_s"] <= t <= e] or [t for t, ev in events if t is not None and s - c["lead_s"] <= t <= e]
        if not last:
            continue
        hold = e - max(last)
        # an event timed by its first child can start well before its graphic is opaque: it belongs to the first graphic that ends after it
        inside = [ev for t, ev in events if t is not None and prev_end - c["lead_s"] < t <= e]
        prev_end = e
        # a caption that follows the speech is read as it is spoken (drawn_spec.follows_speech, the measure's rule too): no reading time is owed to it
        content = [ev for ev in inside if ev['type'] not in c['non_content_types'] and not follows_speech(ev)[0]]
        if inside and not content:
            out.append(Finding(NAME, 'INFO', f'graphic at {t0 + s:.1f}-{t0 + e:.1f}s holds only spoken captions or non-content elements ({", ".join(ev["type"] for ev in inside)}); '
                               'nothing of its own to see', t0 + s, t0 + e))
            continue
        total_words = sum(len(x.split()) for ev in content for x in element_strings(ev, skip_keys))

        def own_need(ev):
            n = sum(len(x.split()) for x in element_strings(ev, skip_keys))
            return n * c['s_per_word'] + (len(ev['rows']) if isinstance(ev.get('rows'), list) else 1) * c['s_per_item']
        # an element that has been on screen long enough to read its own words by the end of the stretch is already read; only the rest count against the final hold
        pending = [ev for ev in content if (ctx.element_start(ev) is None) or (e - ctx.element_start(ev) < own_need(ev))]
        words = sum(len(x.split()) for ev in pending for x in element_strings(ev, skip_keys))
        items = sum(len(ev['rows']) if isinstance(ev.get('rows'), list) else 1 for ev in pending)
        if not total_words and content and (wordless or all(ev['type'] in c['picture_types'] for ev in content)):
            # an arrow, a circle, a picture: nothing to read, still something to see
            need = float(seen['graphic'])
            status = 'FAIL' if hold + c['tolerance_s'] < need else 'INFO'
            out.append(Finding(NAME, status, f'graphic at {t0 + s:.1f}-{t0 + e:.1f}s ({", ".join(ev["type"] for ev in content)}, no words on it) holds {hold:.1f}s after it lands; '
                               f'seeing it needs {need:.1f}s', t0 + s, t0 + e, {'kind': 'graphic', 'hold': hold, 'need': need}))
            continue
        if not total_words:
            out.append(Finding(NAME, 'WARN', f'graphic at {t0 + s:.1f}-{t0 + e:.1f}s: no on-screen text was found on its elements ({", ".join(ev["type"] for ev in content) or "no spec events resolve to it"}), '
                               'so what it shows is not measured', t0 + s, t0 + e, {'not_measured': True}))
            continue
        heard = sum(narrated_words(ctx, ev, ' '.join(element_strings(ev, skip_keys)), spoken, c) for ev in pending)
        heard = min(heard, words)
        need = max(float(seen['text']), (words - heard) * c['s_per_word'] + items * c['s_per_item'])
        if words >= c['dense_words'] or items >= c['dense_items']:
            need = max(need, c['dense_min_s'])
        status = 'FAIL' if hold + c['tolerance_s'] < need else 'INFO'
        out.append(Finding(NAME, status, f'graphic at {t0 + s:.1f}-{t0 + e:.1f}s holds {hold:.1f}s after its last element lands; reading {words} words ({heard} spoken as they land) and {items} items needs {need:.1f}s',
                           t0 + s, t0 + e, {'kind': 'text', 'hold': hold, 'need': need, 'words': words, 'narrated': heard, 'items': items}))
    return out or [Finding(NAME, 'INFO', 'no graphic with a resolvable last landing was found')]


def from_edit(ctx, c, seen, edit, path, fps):
    """Measure 2: every freeze, slowed stretch and laid-over picture the cut's edit makes (its clips counted at fps, the edit's own rate)."""
    found, read = [], []
    if ctx.edit.get('hold'):      # the spec's own edit (fc_preview's holds): each hold freezes the frame at its `at`
        found += [{'kind': 'freeze', 'id': f'hold at {at:g}s', 'at': start - ctx.p0, 'seconds': secs, 'what': f'the spec\'s edit holds the frame at {at:g}s'}
                  for start, secs, at in ctx.hold_spans()]
        read.append('the spec\'s edit')
    if path is not None:
        found += shown.in_edit(edit, edit_clips(edit, fps), c['slow_below'])
        read.append(os.path.basename(path))
    if not read and not ctx.edit:
        return [Finding(NAME, 'WARN', 'the cut\'s edit was not found (no spec edit, nothing beside the video matches cut_placement.edit_globs): its freezes, '
                        'slowed stretches and laid-over pictures are not read from it', data={'not_measured': True})], []
    things = shown.judged(found, seen, c['tolerance_s'])
    out = [Finding(NAME, 'FAIL' if t['short'] else 'INFO', f'{t["what"]} for {t["seconds"]:.2f}s; seeing a {t["kind"]} needs {t["need"]:.1f}s',
                   t['at'], t['at'] + t['seconds'], {'kind': t['kind'], 'id': t['id'], 'seconds': round(t['seconds'], 4), 'need': t['need'], 'by': 'edit'})
           for t in things]
    edits = ' and '.join(read) or "the spec's edit"
    return (out or [Finding(NAME, 'INFO', f'{edits} holds, slows and lays over nothing')],
            [(t['at'], t['at'] + t['seconds']) for t in things if t['kind'] == 'freeze'])


def freeze_runs(diff, c):
    """[(a, b)] frame runs [a, b) whose picture holds still between two moving stretches of the same shot (see measure 3)."""
    n = len(diff) + 1
    same = diff < c['same_diff']
    out, i = [], 0
    while i < len(diff):
        if not same[i]:
            i += 1
            continue
        j = i
        while j < len(diff) and same[j]:
            j += 1
        k = c['window_frames']
        before, after = diff[max(0, i - k):i], diff[j + 1:j + 1 + k]
        resumes = j < len(diff) and len(before) and diff[j] < c['cut_ratio'] * before.mean()
        if j - i >= c['freeze_min_frames'] and len(before) and len(after) and resumes and before.mean() >= c['move_diff'] and after.mean() >= c['move_diff']:
            out.append((i, min(j + 1, n)))
        i = j
    return out


def from_pixels(ctx, c, seen, named, fps):
    """Measure 3: freezes in the picture itself, its frames counted at fps (the edit's own rate when there is one: a variable-rate preview whose
    container names another rate is still one frame per edit frame)."""
    w, h = media.detect_size(ctx.info, c['sample_long_px'], c['sample_long_px'])
    f = media.frames(ctx.preview, w, h).astype(np.float32)
    if len(f) < 2:
        return [Finding(NAME, 'WARN', 'the video has fewer than two frames: its picture holds are not measured', data={'not_measured': True})]
    keep = ~hidden_by_overlay(ctx, ctx.cfg['cut_placement'], len(f), w, h)
    both = keep[1:] & keep[:-1]
    diff = (np.abs(np.diff(f, axis=0)) * both).sum(axis=(1, 2)) / np.maximum(both.sum(axis=(1, 2)), 1)
    out = []
    for a, b in freeze_runs(diff, c):
        t0, t1 = a / fps, b / fps
        if any(x - 1 / fps <= t0 and t1 <= y + 1 / fps for x, y in named):
            continue      # the edit names this freeze: judged in measure 2
        need = float(seen['freeze'])
        status = 'FAIL' if (b - a) / fps + c['tolerance_s'] < need else 'INFO'
        out.append(Finding(NAME, status, f'the picture freezes for {b - a} frames ({(b - a) / fps:.2f}s, frames {a}-{b - 1}) between moving picture; seeing a freeze needs {need:.1f}s',
                           t0, t1, {'kind': 'freeze', 'frames': [a, b - 1], 'seconds': round((b - a) / fps, 4), 'need': need, 'by': 'pixels'}))
    return out or [Finding(NAME, 'INFO', 'no freeze in the picture outside what the edit names')]


def run(ctx):
    c, seen = ctx.cfg['dwell'], ctx.cfg['seen']
    path = edit_path(ctx, ctx.cfg['cut_placement'])
    edit = jsonio.read(path) if path else {}
    fps = edit_rate(edit) or ctx.fps
    edit_findings, named = from_edit(ctx, c, seen, edit, path, fps)
    out = graphics(ctx, c, seen) + edit_findings + from_pixels(ctx, c, seen, named, fps)
    return sorted(out, key=lambda x: (x.t is None, x.t or 0.0))
