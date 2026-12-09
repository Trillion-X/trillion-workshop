"""The cutter's timeline of a cut, read one way for every checker of this tool: the segments the cut is made of, in the cut's own seconds.

A cut made from pieces (tools/assemble-a-plan-into-a-cut, and an edit continued from it) comes with its timeline.json: the list
[{seg?, kind, text?, start, dur}] or the object {segments: [...], audio_segments?, length_s?} of a continued cut. That list is the one
place that says where the cut's picture changes from one piece to the next: a join is the start of every segment after the first.
measure_a_cut reads its joins here (room_join, breath_s) and so does the render check (rendercheck ctx.picture_joins, the joins check).
Why (Dec 9 2026): the render check read joins only from its spec's edit.cuts, which no assembled cut has, so the 15 joins of a 16-segment
cut went unchecked and the joins check still passed.
"""
from __future__ import annotations

import json
from pathlib import Path


class NotATimeline(ValueError):
    """A value that is not the cutter's timeline, named with what it holds."""


def segments(value, what: str = 'timeline') -> list[dict]:
    """The segments of a cutter's timeline given as the list, the object {segments: [...]}, or a path to either; each segment needs a
    numeric start (seconds in the cut). Any other shape raises NotATimeline naming what it holds."""
    if isinstance(value, (str, Path)):
        path = Path(value)
        if not path.is_file():
            raise NotATimeline(f'{what} {str(value)!r} is neither the JSON nor a file')
        value = json.loads(path.read_text())
    if isinstance(value, dict):
        if not isinstance(value.get('segments'), list):
            raise NotATimeline(f'a {what} given as an object needs segments: [{{seg, kind, text, start, dur}}]; this one holds {sorted(value)[:8]}')
        value = value['segments']
    if not isinstance(value, list):
        raise NotATimeline(f'{what} is the list [{{seg, kind, text, start, dur}}] or {{segments: [...]}}, not a {type(value).__name__}')
    for k, s in enumerate(value):
        if not isinstance(s, dict) or isinstance(s.get('start'), bool) or not isinstance(s.get('start'), (int, float)):
            raise NotATimeline(f'{what} segment {k} has no numeric start (seconds in the cut): {json.dumps(s)[:120]}')
    return value


def joins(segs: list[dict]) -> list[dict]:
    """[{seg, t}] for every segment after the first: the cut's picture changes from one piece to the next at its start (seconds in the cut).
    seg is the segment's own seg, else its place in the list."""
    return [{'seg': s.get('seg', i), 't': float(s['start'])} for i, s in enumerate(segs[1:], 1)]
