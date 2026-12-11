"""One video's context: spec, discovered overlay + timeline, time maps and lazily loaded frames, audio and words."""
import glob
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

from drawn_spec import DRAWN_TIMELINE      # beside this package in do-work: what the overlay renderer draws
import cut_timeline as cut_timeline_reader      # beside this package in do-work: the cutter's timeline of the cut and its joins, measure_a_cut's reader too

from . import jsonio, media

AUDIO_TRANSCRIPTION = Path(__file__).resolve().parents[3] / 'audio-transcription' / 'do-work'
sys.path.insert(0, str(AUDIO_TRANSCRIPTION))
from tool_python import ENVIRONMENT, road_model, tool_python  # noqa: E402  (the hearing road's own Python)


def timed_words(data):
    """A word list as {w, s, e}: read from {w,s,e} (whisper, this tool's cache) or {text,start,end} (the word timer
    tool:time-words-in-a-recording, Parakeet, with blank tokens for gaps), bare or under `words`."""
    data = data['words'] if isinstance(data, dict) else data
    return [{'w': (x.get('w') or x.get('text')).strip(), 's': x.get('s', x.get('start')), 'e': x.get('e', x.get('end')),
             **({'type': x['type']} if x.get('type') else {})}
            for x in data if (x.get('w') or x.get('text') or '').strip()]


def read_script(value):
    """The script the video must say, as its lines in order. value: the lines themselves, or a path: a JSON file of them, or a text file of
    one line per line. Lines are texts or beats ({text, spoken?}: a beat with "spoken": false is left out, never a plan's on-screen words),
    bare or under `lines`."""
    if isinstance(value, str) and not value.endswith('.json'):
        with open(value) as f:
            data = f.read().splitlines()
    else:
        data = jsonio.read(value) if isinstance(value, str) else value
        data = data['lines'] if isinstance(data, dict) else data
    if not isinstance(data, list):
        raise ValueError(f'the script is not a list of lines: {type(data).__name__}')
    lines = [x if isinstance(x, str) else x.get('text') for x in data if isinstance(x, str) or x.get('spoken', True)]
    return [x.strip() for x in lines if x and x.strip()]


def dotted(d, path):
    """Values at a dotted path; 'rows.text' walks a list and yields every item's text."""
    cur = [d]
    for part in path.split('.'):
        nxt = []
        for c in cur:
            if isinstance(c, list):
                nxt += [x.get(part) for x in c if isinstance(x, dict) and part in x]
            elif isinstance(c, dict) and part in c:
                nxt.append(c[part])
        cur = nxt
    return [x for x in cur if x is not None]


def as_list(v):
    """An edit entry that is one dict or a list of them (hold, hold_picture), as a list (fc_preview_r3 takes either)."""
    return [] if not v else v if isinstance(v, list) else [v]


def _nested_at(value):
    """Every numeric `at` / `draw_at` inside an event's child elements (branch_map root and leaves, callout labels, axis_reframe ends):
    an event timed only by its children appears when its first child does."""
    out = []
    if isinstance(value, dict):
        for k, v in value.items():
            if k in ('at', 'draw_at') and isinstance(v, (int, float)) and not isinstance(v, bool):
                out.append(float(v))
            else:
                out += _nested_at(v)
    elif isinstance(value, list):
        for v in value:
            out += _nested_at(v)
    return out


class Context:
    def __init__(self, preview, spec, cfg, overlay=None, timeline=None, words=None, source_words=None, recipe=None, cache_dir=None, cut_timeline=None, composition=None,
                 script=None):
        self.preview = os.path.abspath(preview)
        self.spec = spec or {}
        self.cfg = cfg
        self.info = media.probe(self.preview)
        self.fps = self.info['fps']
        self.edit = self.spec.get('edit', {})
        self.p0 = (self.edit.get('preview') or [0.0, self.info['duration']])[0]
        self.overlay = overlay or self._find_overlay()
        self.timeline = self._load_timeline(timeline)
        self.cut_segments = cut_timeline_reader.segments(cut_timeline, 'cut timeline') if cut_timeline is not None else None      # the cutter's segments, None when not handed
        self.plain = not self.overlay and not self.spec.get('events')      # nothing laid over the footage: the joins and word clips still apply; overlay-only checks are an empty set
        self.cache_dir = cache_dir or os.path.join(tempfile.gettempdir(), 'check-a-rendered-video-cache')
        self.words_path = words
        self.source_words = self._load_source_words(source_words)
        script = script or self.spec.get('script')      # the accepted script's lines: --script, else the spec's script (a path)
        self.script = read_script(script) if script else None
        self.recipe = recipe
        self.requested_composition = composition
        self.composition = self._load_composition(composition)
        self._cache = {}

    # ---- discovery
    def _find_overlay(self):
        """The spec's overlay_file (absolute or beside the video), else the first match of the limits' analysis.overlay_globs (patterns relative to the video's
        folder, {id} the spec id or the video's file name without its extension, e.g. ../out*/{id}/overlay.mov), else None."""
        given = self.spec.get('overlay_file')
        base = os.path.dirname(self.preview)
        if given:
            path = given if os.path.isabs(given) else os.path.join(base, given)
            return path if os.path.exists(path) else None
        sid = self.spec.get('id') or os.path.splitext(os.path.basename(self.preview))[0]
        for pat in self.cfg.get('analysis', {}).get('overlay_globs', []):
            hits = [h for h in sorted(glob.glob(os.path.join(base, pat.format(id=glob.escape(sid))))) if os.path.isfile(h)]
            if hits:
                return os.path.normpath(hits[0])
        return None

    def _load_timeline(self, path):
        path = path or (os.path.join(os.path.dirname(self.overlay), DRAWN_TIMELINE) if self.overlay else None)
        return jsonio.read(path) if path and os.path.exists(path) else None

    def _load_composition(self, path):
        """The edit the video was rendered from (media-composition's edit.json: image_overlays, text_overlays, safe_zone): the path given,
        else <video name>.edit.json beside the video, else edit.json beside it (the folder continue-an-existing-cut renders cut.mp4 in), else None."""
        base, stem = os.path.dirname(self.preview), os.path.splitext(os.path.basename(self.preview))[0]
        found = [p for p in (path, os.path.join(base, stem + '.edit.json'), os.path.join(base, 'edit.json')) if p and os.path.exists(p)]
        self.composition_path = found[0] if found else None
        return jsonio.read(found[0]) if found else None

    def _load_source_words(self, path):
        path = path or self.spec.get('source_words')
        if not path:
            return None
        return timed_words(jsonio.read(path))

    # ---- time maps
    @property
    def overlay_t0(self):
        """Preview second at which the overlay's first frame plays, the one owner of it for every check: edit.overlay.at (a source second) less
        edit.preview's start when the spec says it, else 0.0. A spec that leaves it unsaid is the overlay renderer's request or spec, and every
        maker of such a cut lays the overlay over the video from its first frame (tools/assemble-a-plan-into-a-cut cut.py: video_overlays start 0;
        an edit continued from it keeps that start). Why (Dec 9 2026): 21 checks read an unsaid start as 0 while joins, text, bridge and
        sound-sync read it as unknown and measured nothing, reporting a pass."""
        at = (self.edit.get('overlay') or {}).get('at')
        return 0.0 if at is None else at - self.p0

    def element_start(self, ev):
        """Seconds from the overlay's first frame at which the event appears, or None when unresolved."""
        at = ev.get('at')
        if isinstance(at, (int, float)):
            return float(at)
        if self.timeline:
            for el in self.timeline.get('elements', []):
                if el['id'] == ev.get('id') or el['id'] == self.cfg['analysis'].get('timeline_id_aliases', {}).get(ev.get('type')):
                    return float(el['at'])
            # an event timed by word anchors (`at: ["thirty", 0.0]`) has numeric starts only in the timeline, under its children's ids (<event id>-label0, ...)
            kids = [float(el['at']) for el in self.timeline.get('elements', []) if ev.get('id') and el['id'].startswith(str(ev['id']) + '-')]
            if kids:
                return min(kids)
        nested = _nested_at(ev)
        return min(nested) if nested else None

    def prepend_segments(self):
        """[(start, end, a)] of the stitched cold open (edit.prepend): each listed range [a, b] of the source footage plays at start..end of the sequence, in the order listed;
        the rest of the video follows from `end` of the last one."""
        out, at = [], 0.0
        for a, b in self.edit.get('prepend') or []:
            out.append((at, at + b - a, float(a)))
            at += b - a
        return out

    def _stitch_source(self, s):
        """Second of the source footage at a stitched-sequence second (cuts already undone): inside the stitched part its range, after it the rest of the video shifted by the stitched length."""
        segs = self.prepend_segments()
        for start, end, a in segs:
            if s < end:
                return a + s - start
        return s - segs[-1][1] if segs else s

    def _cut_source(self, edited):
        """Second of the source footage at an edited-sequence time (before any hold), undoing the ripple-deleted cuts (counted from the start of the stitched
        sequence, as fc_preview does: prepend runs first) and then the stitched cold open."""
        removed = 0.0
        for a, b in sorted(self.edit.get('cuts', [])):
            if edited + removed >= a:
                removed += b - a
        return self._stitch_source(edited + removed)

    def source_spans(self):
        """[(a, b)] ranges of the source footage that edit.preview plays (cuts and hold aside): the range itself, or with a stitched cold open the pieces it covers."""
        a, b = self.edit['preview']
        segs = self.prepend_segments()
        if not segs:
            return [(a, b)]
        out = [(src + max(a, s) - s, src + min(b, e) - s) for s, e, src in segs if min(b, e) > max(a, s)]
        if b > segs[-1][1]:
            out.append((max(a, segs[-1][1]) - segs[-1][1], b - segs[-1][1]))
        return out

    def holds(self):
        """edit.hold (one dict or a list of them) as a list sorted by `at`; each `at` is an edited-sequence time before any hold (fc_preview inserts them latest first)."""
        return sorted(as_list(self.edit.get('hold')), key=lambda h: h['at'])

    def hold_pictures(self):
        """edit.hold_picture (one dict or a list of them) as a list; each `at` is a time after all holds."""
        return as_list(self.edit.get('hold_picture'))

    def held_before(self, e):
        """Seconds of hold inserted at or before edited-sequence time e (before any hold): what plays at e plays this much later."""
        return sum(float(h['seconds']) for h in self.holds() if h['at'] <= e)

    def hold_spans(self):
        """[(start, seconds, at)] of every hold, ascending: it starts at its `at` plus the seconds of the holds before it (a time after all holds)
        and freezes the frame at `at` (a time before any hold)."""
        out, shift = [], 0.0
        for h in self.holds():
            out.append((h['at'] + shift, float(h['seconds']), h['at']))
            shift += float(h['seconds'])
        return out

    def joins(self):
        """Every cut, hold entry and hold exit as dicts: t (preview s), kind, src_end/src_start (source-footage seconds
        where the speech of the source footage stops / resumes at that join)."""
        out = []
        removed = 0.0
        for a, b in sorted(self.edit.get('cuts', [])):
            e = a - removed
            out.append({'t': e + self.held_before(e) - self.p0, 'kind': 'cut',
                        'src_end': self._stitch_source(a), 'src_start': self._stitch_source(b)})
            removed += b - a
        for start, end, a in self.prepend_segments():      # each stitch point: the piece ends, the next piece (or the rest of the video, from its first second) begins
            out.append({'t': end + self.held_before(end) - self.p0, 'kind': 'cut',
                        'src_end': a + end - start, 'src_start': self._cut_source(end)})
        for start, secs, at in self.hold_spans():
            src = self._cut_source(at)
            out.append({'t': start - self.p0, 'kind': 'hold-entry', 'src_end': src, 'src_start': None})
            out.append({'t': start + secs - self.p0, 'kind': 'hold-exit', 'src_end': None, 'src_start': src})
        return sorted(out, key=lambda j: j['t'])

    def joins_known(self):
        """True when this context holds where the cut's joins are, so none found means none made: the cutter's segments were handed, or the
        spec's edit describes the cut (cuts, a stitched cold open, holds, or the preview range of a single take). Else the joins are unknown,
        and a check that looks at them reports them not measured, never a pass."""
        return self.cut_segments is not None or any(self.edit.get(k) for k in ('cuts', 'prepend', 'hold', 'preview'))

    def picture_joins(self):
        """Every place the picture may change by an edit, as joins() gives them ({t, kind, ...}): the spec's edit joins, and each start of the
        cutter's segments after the first (kind 'cut', t in the video's own seconds; their source seconds are not known here, so src_end and
        src_start are None). A segment join on the same frame as an edit join is that join, listed once. These are picture joins only: a
        cut's sound may run across them (an assembled cut lays its voice over several pieces), so the sound checks keep reading joins()."""
        out = self.joins()
        frames = {round(j['t'] * self.fps) for j in out}
        for j in cut_timeline_reader.joins(self.cut_segments or []):
            if round(j['t'] * self.fps) not in frames:
                out.append({'t': j['t'], 'kind': 'cut', 'seg': j['seg'], 'src_end': None, 'src_start': None})
        return sorted(out, key=lambda j: j['t'])

    def source_time(self, preview_t):
        """Second of the source footage that plays at preview_t (a hold plays its entry frame; after a hold the footage is later by its seconds)."""
        e = preview_t + self.p0
        shift = 0.0
        for start, secs, at in self.hold_spans():
            if e < start:
                break
            if e < start + secs:
                return self._cut_source(at)
            shift += secs
        return self._cut_source(e - shift)

    # ---- lazy data
    def overlay_alpha(self):
        if 'alpha' not in self._cache:
            c = self.cfg['analysis']
            self._cache['alpha'] = media.alpha_frames(self.overlay, c['overlay_width'], c['overlay_height'])
        return self._cache['alpha']

    def overlay_fps(self):
        return media.probe(self.overlay)['fps']

    def audio(self):
        if 'audio' not in self._cache:
            self._cache['audio'] = media.audio(self.preview) if self.info['has_audio'] else (np.zeros(0, np.float32), 16000)
        return self._cache['audio']

    def _words_cache_path(self):
        st = os.stat(self.preview)
        key = hashlib.blake2b(f'{self.preview}:{st.st_size}:{st.st_mtime_ns}'.encode(), digest_size=8).hexdigest()
        os.makedirs(self.cache_dir, exist_ok=True)
        return os.path.join(self.cache_dir, f'{os.path.splitext(os.path.basename(self.preview))[0]}-{key}.words.json')

    def can_get_words(self):
        """True when word timings are given, cached, or the audio-transcription tool's environment (or mlx-whisper) is here to make them."""
        return bool(self.words_path) or os.path.exists(self._words_cache_path()) or os.path.isfile(os.path.join(ENVIRONMENT, 'bin', 'python')) or importlib.util.find_spec('mlx_whisper') is not None

    def words_if_present(self):
        """The preview's word timings when they are already given or cached; None otherwise (never starts a transcription)."""
        if self.words_path or os.path.exists(self._words_cache_path()):
            return self.preview_words()
        return None

    def preview_words(self):
        """Whisper word timings of the video, cached by path, file size and mtime in the cache folder."""
        if 'words' in self._cache:
            return self._cache['words']
        if self.words_path:
            data = timed_words(jsonio.read(self.words_path))
        else:
            path = self._words_cache_path()
            if os.path.exists(path):
                data = jsonio.read(path)
            else:
                # the audio-transcription tool's word timer (the hearing road, run by its own Python), words snapped to their sound
                out = path + '.timing.json'
                r = subprocess.run([tool_python(), '-I', str(AUDIO_TRANSCRIPTION / 'wordtime.py')], capture_output=True, text=True,
                                   input=json.dumps({'source': self.preview, 'out': out, 'model': road_model(self.cfg['word_clip']['whisper_model'])}))
                if r.returncode or not os.path.isfile(out):
                    raise RuntimeError(f'the word timer failed on the preview: {(r.stderr or r.stdout).strip()[-400:]}')
                data = [{'w': w['text'], 's': w['start'], 'e': w['end'], **({'type': 'filler'} if w.get('type') == 'filler' else {})}
                        for w in json.load(open(out))['words']]
                os.unlink(out)
                jsonio.write(path, data)
        data = [{**w, 'w': self._spelled(w['w'])} for w in data]
        self._cache['words'] = data
        return data

    def _spelled(self, word):
        """Names the speech-to-text mishears, corrected from config word_clip.spelling_fixes ({heard: right}); punctuation is kept."""
        fixes = self.cfg['word_clip'].get('spelling_fixes', {})
        core = word.strip('.,?!;:"\'')
        fix = {k.lower(): v for k, v in fixes.items()}.get(core.lower())
        return word.replace(core, fix, 1) if fix else word
