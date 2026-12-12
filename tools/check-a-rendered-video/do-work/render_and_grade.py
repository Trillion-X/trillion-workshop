"""Two measures of measure_a_cut that read what a run and an edit kept, not the picture: how long the render took against the piece, and whether
every colour-grade file an edit opens is held by its Files identity.

render_seconds_per_second(c, rows, seconds)  value: the render's seconds for each second of the piece.
    rows are the run's timings.jsonl (the list, or the path of the file): a row {kind: "phase", what, ms} is one step of work the engine timed.
    The check's `phase` is a regular expression (case-insensitive search) over `what`; every phase it matches is the render, and their ms are
    added. A run whose timings hold no matching phase has not shown its render time: the measure is refused by name, never read as zero.
    Why (Dec 9 2026, grade_rule:a-short-renders-in-minutes): a 32 s 4k short took far over three minutes to render; the limit is seconds
    of render for each second of piece (6 gives 3 minutes for 32 s), one number in the format's row.

grade_files(c, edit, files=None)  value: how many grade files the edit opens that it does not hold by Files identity.
    The version holds a file by its file map (the player's <video>.files.json, the request's `files`): a `lut3d=file=NAME` whose NAME the map holds
    is held, as the owner holds every file a version names (continue-an-existing-cut filesNamedByLocation: a name the file map does not hold is
    named by where it lives). Why (Dec 12 2026): the accepted Part 3 head grades by eight relative cube names and its file map holds each by identity.
    A grade is read where the compositor reads it (media-composition video-compose.mjs): a `grade` filter chain, whose `lut3d=file=` must be
    the `${LUT}` placeholder with a `grade_lut_ref` beside it, or a grade operation `{lut, intensity?, spans?}`. Either way the file is named
    by an identity matching the check's `identity` (a regular expression, full match). A chain naming a path, a name or a placeholder with
    no reference opens a file the recipe does not hold: when that file is not on the computer that renders, the render stops.
    Why (Dec 9 2026, grade_rule:the-grade-is-an-operation-of-the-recipe): the forehand short's export stopped: "could not find the colour-grade file".
"""
import json
import re
from pathlib import Path

PLACEHOLDER = '${LUT}'
LUT_FILE = re.compile(r'lut3d=(?:file=)?(?P<file>\'[^\']*\'|"[^"]*"|[^:,\s]+)')


class Unmeasurable(Exception):
    pass


def timing_rows(value):
    """the run's timings as a list of rows, from the list or the path of its timings.jsonl"""
    if isinstance(value, list):
        return value
    path = Path(str(value))
    if not path.is_file():
        raise Unmeasurable(f'timings {value!r} is neither a list of rows nor a timings.jsonl file')
    rows = []
    for number, line in enumerate(path.read_text().splitlines(), 1):
        if line.strip():
            try:
                rows.append(json.loads(line))
            except ValueError as err:
                raise Unmeasurable(f'{path.name} line {number} is not JSON: {err}')
    return rows


def render_seconds_per_second(c, rows, seconds):
    if not isinstance(seconds, (int, float)) or seconds <= 0:
        raise Unmeasurable('the piece has no length, so seconds of render for each second of piece cannot be read')
    if ('phase' in c) == ('step' in c):
        raise Unmeasurable('name the render by exactly one of phase (a regular expression over the engine phases) or step (a step id a program writes its own timing under)')
    if 'step' in c:
        # a program step that keeps its own timing writes {kind: "program", step, timing_ms} to the run's timings (checks#version-preview does); the engine's
        # own phase line for the same step carries no step id, so it is never read for a step
        found = [r for r in rows if isinstance(r, dict) and r.get('kind') == 'program' and r.get('step') == c['step'] and isinstance(r.get('timing_ms'), (int, float))]
        if not found:
            raise Unmeasurable(f"the run's timings hold no program line for step {c['step']!r}, so its render time was not recorded (a step that failed writes none)")
        spent = sum(r['timing_ms'] for r in found) / 1000
        return round(spent / seconds, 3), {'render_s': round(spent, 3), 'piece_s': round(seconds, 3), 'step': c['step'], 'lines': len(found)}
    pattern = re.compile(c['phase'], re.I)
    phases = [r for r in rows if isinstance(r, dict) and r.get('kind') == 'phase' and isinstance(r.get('ms'), (int, float))
              and pattern.search(str(r.get('what', '')))]
    if not phases:
        raise Unmeasurable(f"the run's timings hold no phase matching {c['phase']!r}, so its render time was not recorded")
    spent = sum(r['ms'] for r in phases) / 1000
    return round(spent / seconds, 3), {'render_s': round(spent, 3), 'piece_s': round(seconds, 3), 'phases': [{'what': r['what'], 'ms': r['ms']} for r in phases],
                                       'phase': c['phase']}


def _walk(value, path=''):
    """every dict of the edit with where it sits"""
    if isinstance(value, dict):
        yield path, value
        for key, child in value.items():
            yield from _walk(child, f'{path}.{key}' if path else str(key))
    elif isinstance(value, list):
        for index, child in enumerate(value):
            yield from _walk(child, f'{path}[{index}]')


def grade_files(c, edit, files=None):
    held = re.compile(c['identity'])
    mapped = files if isinstance(files, dict) else {}
    opened, loose = 0, []
    for path, node in _walk(edit):
        grade = node.get('grade')
        if isinstance(grade, dict):
            lut = grade.get('lut')
            if lut is not None:
                opened += 1
                if not (isinstance(lut, str) and held.fullmatch(lut)):
                    loose.append({'at': f'{path}.grade.lut', 'opens': lut})
        elif isinstance(grade, str):
            for found in LUT_FILE.finditer(grade):
                opened += 1
                named = found.group('file').strip('\'"')
                ref = node.get('grade_lut_ref')
                if named in mapped:
                    continue
                if not (named == PLACEHOLDER and isinstance(ref, str) and held.fullmatch(ref)):
                    loose.append({'at': f'{path}.grade', 'opens': named, **({'grade_lut_ref': ref} if ref is not None else {})})
    return len(loose), {'grade_files': opened, 'not_held_by_identity': loose[:40], 'identity': c['identity']}
