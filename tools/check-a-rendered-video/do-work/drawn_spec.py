"""The spec a cut's overlay was drawn with, read one way for every checker of this tool.

A cut's overlay reaches a checker in one of two shapes: the overlay spec itself ({id, duration_s, events: [{type, at, ...}], ...}) or the
request of tool:render-a-motion-graphics-overlay that drew it ({spec: the spec or its path, out: the folder it drew into, settings, ...}).
That renderer's card names what it draws into out: overlay.mov (with timeline.json beside it). Both shapes give the same spec here, and a
request's drawn overlay becomes the spec's overlay_file when the spec names none, so measure_a_cut and the render check (rendercheck)
never read one cut's overlay two ways. Why (Dec 9 2026): the checklist's render check refused a cut as "previews_without_a_spec" because
its edit handed the renderer request, which measure_a_cut already read as the cut's spec.
"""
from __future__ import annotations

import json
from pathlib import Path

# What the overlay renderer (tools/render-a-motion-graphics-overlay, overlay/render.py and its card's answer) draws into its request's out folder:
# facts of the renderer, read here once for every checker, never a person's limit.
DRAWN_OVERLAY = 'overlay.mov'
DRAWN_TIMELINE = 'timeline.json'      # every element, box and placed sound, in seconds from the overlay's first frame
DRAWN_EFFECTS = ('sfx-only.wav', 'sound.wav')      # the effect stem: the effects alone (drawn when the spec mixes a voice), else the whole stem, which is then the effects


class NotASpec(ValueError):
    """A value that is neither an overlay spec nor the overlay renderer's request, named with what it holds."""


def _json(value, what: str) -> tuple[dict, Path | None]:
    """The JSON object a value holds, given as the object or as a path to it, with the folder a path names relative paths from."""
    if isinstance(value, dict):
        return value, None
    path = Path(value) if isinstance(value, (str, Path)) else None
    if path is None or not path.is_file():
        raise NotASpec(f'{what} {value!r} is neither the JSON nor a file')
    found = json.loads(path.read_text())
    if not isinstance(found, dict):
        raise NotASpec(f'{what} {str(path)!r} holds a {type(found).__name__}, not an overlay spec or its renderer request')
    return found, path.parent


def drawn_spec(value, what: str = 'spec') -> dict:
    """The overlay spec {events: [...], ...} of an overlay spec or of the overlay renderer's request that drew it (each given as the object or a
    path). A request's out folder that holds the drawn overlay gives the spec its overlay_file when the spec names none (an out given as a
    relative path is read from the request file's folder). Any other shape raises NotASpec naming the keys it holds."""
    spec, base = _json(value, what)
    if 'events' not in spec and 'spec' in spec:
        request = spec
        spec, _ = _json(request['spec'], f'{what}.spec')
        spec = dict(spec)
        out = request.get('out')
        if isinstance(out, str) and 'overlay_file' not in spec:
            folder = Path(out) if Path(out).is_absolute() or base is None else base / out
            if (folder / DRAWN_OVERLAY).is_file():
                spec['overlay_file'] = str(folder / DRAWN_OVERLAY)
    if not isinstance(spec.get('events'), list) or not all(isinstance(e, dict) for e in spec['events']):
        raise NotASpec(f"{what} is the overlay spec {{events: [{{type, at, ...}}]}} or the overlay renderer's request that drew it {{spec: ..., out: ...}}; "
                       f'this one holds {sorted(spec)[:8]}')
    return spec


def follows_speech(event: dict) -> tuple[bool, bool]:
    """(True|False, marked): whether an overlay event follows the spoken words, for every checker of this tool. An event that carries word
    times is a caption, by what it is, whatever its mark says (Dec 2 2026: 45 word captions of one cut, 0.32-0.97 s each, were counted as
    cards and failed the reading minimum); else the cutter's follows_speech mark; an unmarked event without word times is read text (a
    card, a pill). A caption is read as it is spoken, so no reading time is owed to it (Dec 9 2026: the render check's dwell counted a
    cut's spoken captions, and the maker's note on them, as a card of 35 to 54 words to read)."""
    if event.get('times'):
        return True, isinstance(event.get('follows_speech'), bool)
    if isinstance(event.get('follows_speech'), bool):
        return event['follows_speech'], True
    return False, False
