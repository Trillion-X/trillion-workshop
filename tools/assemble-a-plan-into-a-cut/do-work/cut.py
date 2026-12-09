"""One plan into one cut: the timeline, the pictures, the one soundtrack, the overlay, the checks and the move.

A plan is {slug, format: {option, medium, aspects_also?}, sources?: {clip: media file}, segments: [{kind, clip, from, to, text, ...}]}.
The request's piece table says what each segment kind becomes (read-data/plan_pieces.py). The cut is one edit of the Workshop tool
media-composition (its EDL), rendered by its render-an-edit: each segment one clip of that edit at the plan's own aspect and the
rules' frame rate, frame-exact (clip frames), and every sound one placement on the edit's timeline at the exact start of its
picture, so nothing drifts. This file lays the edit out; it builds no filter graph of its own.

  clip         the source from-to. Its sound is the source's own when its grade row says as-is (or when the request gives no
               grades), else the row's graded file; a span with no row, or a graded file that is missing, stops the cut by name.
               Each edge takes only the handle the neighbouring word leaves free; two clips that follow each other cross-fade in the
               quiet between their words and the picture cuts halfway. A source with no picture plays over a borrowed open-eyed
               still that pushes in, with its words as captions.
  voiced_line  the take of the segment's text from the voice folder over a held frame of the next clip (the previous clip's last
               frame when no clip follows), the rules' room after the line. A segment that gives over {clip, from, to?} plays the
               take over that clip moving from its from instead: the span runs to its to (the line's length and room when no to),
               and how the clip's own sound sits under the line and what a line longer than its span does are the over_moving rule
               (cut rules' voiced_line.over_moving, laid over by the piece row's over_moving, then the segment's): own_sound.mode
               under (gain_db while the line is heard, full after), duck (sidechain-compressed under the line, its duck settings),
               or replace (not heard); when_longer refuse or extend (the picture runs on in its source).
  slide        one still per segment, drawn by the renderer at the plan's aspect, and all of them as one PDF.
  skip         not cut.

The cut is made in its work folder and moved to the folder the person sees only when ffprobe finds it whole and every check row
of the request passes (never show an unfinished cut).
"""
import json
import re
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from blake3 import blake3
from PIL import Image

import faces
import framing
import layout_dry_check
import cards
import plan_checks
import clip_geometry
import colour
import converted_original
import scratch
import segment_index
import streams
import graphics
import media
from kept_facts import Kept, facts_of, part_of, with_overlay_encode
from fill import Devices, Refused, fill, merged, stdin_json
from plan_pieces import aspects_of, is_slides, pieces_of
from spans import clip_words, source_for, span_key
from timing import room

HERE = Path(__file__).resolve().parent
DEFAULT_RULES = HERE.parent / 'read-data' / 'cut-rules.json'
# word edges have one owner: audio-transcription's wordtime.py sets a word's start and end where its sound crosses a floor, and the
# measure step times the made cut with it; the cutter sets the edges of the words it cuts and captions with the same functions
sys.path.insert(0, str(HERE.parents[1] / 'audio-transcription' / 'do-work'))
import wordtime  # noqa: E402
import room_and_quiet  # noqa: E402  (what counts as quiet: the measure step's breath check calls the same functions)


def rules_of(req, frame=None):
    """the cutter's numbers: cut-rules.json with the request's rules laid over it key by key. A rule may be {"row": "name.key.key"},
    read from the request's rows, so a number the person's rows already hold (the breath between cuts their checks measure) has one
    home; a number kept as text ("0.3") is read as the number"""
    rules = merged(json.loads(DEFAULT_RULES.read_text()), from_rows(req.get('rules', {}), req.get('rows') or {}))
    # the edge of a word's sound is the measure step's word timer's, with its floor unless the request names one: without one the
    # cutter judged joins by the word timer's own edges while the measure reads them by sound, and a cut laid out to 0.3 s of breath
    # measured 0 at its joins (Dec 3 2026, Austin part 2: a request with edges.breath_s and no sound_floor_db)
    # (a request may still say `"sound_floor_db": null` to keep the word timer's own edges, as a made-up take with no room tone needs)
    if 'sound_floor_db' not in rules['edges']:
        rules['edges']['sound_floor_db'] = wordtime.SOUND_FLOOR_DB
    if frame:
        rules = merged(rules, {'frame': {'width': frame[0], 'height': frame[1]}})
    return rules


def from_rows(value, rows):
    """value with every {"row": "a.b.c"} in it read from rows, and in what those rows hold"""
    if isinstance(value, dict) and set(value) == {'row'}:
        here = rows
        for part in value['row'].split('.'):
            if not isinstance(here, dict) or part not in here:
                raise Refused(f'the request\'s rules name the row {value["row"]}, which its rows do not hold (stopped at {part!r})')
            here = here[part]
        if isinstance(here, str) and re.fullmatch(r'-?\d+(\.\d+)?', here.strip()):
            return float(here)
        # a row may name another row (the format's framing names the scale check's cap), read the same way
        return from_rows(here, rows)
    if isinstance(value, dict):
        return {k: from_rows(v, rows) for k, v in value.items()}
    if isinstance(value, list):
        return [from_rows(v, rows) for v in value]
    return value


def voice_takes(folder):
    """{text: take file} of a voice folder: each take <name>.wav beside <name>.txt holding its exact text"""
    out = {}
    for txt in sorted(Path(folder).glob('*.txt')):
        wav = txt.with_suffix('.wav')
        if wav.is_file():
            out.setdefault(txt.read_text(), wav)
    return out


def take_by_sound(take, words, rules):
    """a voiced take's words with their edges set from the take's own sound (wordtime.edge_line and sound_bounds, the rule every
    recorded span's words take), so a voiced line's captions start where its words are heard, not where the timer put them (Dec 2
    2026: voiced lines showed 0.12-0.24 s after their first word was heard); as the timer gave them when edges.sound_floor_db is
    not set"""
    floor = rules['edges'].get('sound_floor_db')
    if floor is None or not words:
        return words
    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / 'take.wav'
        r = subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-i', str(take), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', str(wav)],
                           capture_output=True, text=True)
        if r.returncode or not wav.is_file():
            raise Refused(f'the take {take} could not be read to set its word edges: {r.stderr.strip()[-300:]}')
        levels, step = wordtime.levels_of(str(wav), wordtime.LEVEL_WINDOW_S)
        lufs = media_lufs(str(wav))
    au = rules['audio']
    lo, hi = au['piece_gain_db']
    gain = min(hi, max(lo, au['piece_lufs'] - lufs)) if lufs is not None else 0.0
    line, _ = wordtime.edge_line(levels, step, words, floor - gain)
    return [{**w, 'line_db': round(line + gain, 2)} for w in wordtime.sound_bounds(words, levels, step, line)]


def take_words(take, timer):
    """the take's word times, cached beside it as <name>.words.json ({"words": [...], "take": <BLAKE3 of the take>}), made by the
    request's word timer. The cache holds only for the take it was made from: a take made again under the same name (its text
    unchanged) is timed again. Why: a cached file from an older take ("Try it again, let the racket tip get tugged.", 2.98 s)
    stood for a new 1.79 s take of the last five words, so its captions ran 1.6 s late and past the segment's end."""
    out = take.with_suffix('.words.json')
    made_from = blake3(take.read_bytes()).hexdigest()
    cached = json.loads(out.read_text()) if out.exists() else None
    if cached and 'take' not in cached and out.stat().st_mtime >= take.stat().st_mtime:
        # written with or after this take (a speaker that writes its own word times): it is this take's; say so
        cached['take'] = made_from
        out.write_text(json.dumps(cached))
    if not cached or cached.get('take') != made_from:
        if not timer:
            raise Refused(f'{out} is missing or was made from another take, and the request names no voice.word_timer to make it')
        out.unlink(missing_ok=True)
        argv = [str(a) for a in fill(timer['argv'], {'media': str(take), 'out': str(out)})]
        r = subprocess.run(argv, capture_output=True, text=True)
        if r.returncode or not out.exists():
            raise Refused(f'the word timer did not write {out}: {r.stderr.strip()[-400:]}')
        cached = json.loads(out.read_text())
        out.write_text(json.dumps({**cached, 'take': made_from}))
    return cached['words']


class Plan:
    """a plan with what the request knows about it: its pieces, its sources and their words, its looks, its grades"""

    def __init__(self, req, plan_file):
        self.req, self.file = req, Path(plan_file)
        self.plan = json.loads(self.file.read_text())
        self.slug = self.plan['slug']
        self.rows = pieces_of(self.plan, req['pieces'])
        self.folder = self.file.with_suffix('')
        self._words, self._heard, self._grades, self._sound = {}, {}, False, {}
        self.rule_looks = {}  # {identity: {look, rule, grade} or None}: what the owner's grade rules gave each recording
        self.over_sound = {}  # {segment: True} for each voiced line said over a moving clip whose own sound plays

    def _clips(self):
        return self.req.get('clips') or {}

    def source(self, clip):
        """the Files identity of the clip's recording; a path is refused naming the field"""
        try:
            found = source_for(clip, self.plan, self._clips().get('words_folder'))
        except LookupError as e:
            raise Refused(f'{self.slug} cuts clip {clip}: the request needs clips.words_folder, the folder of <clip>.words.json') from e
        named = clip in (self.plan.get('sources') or {})
        return streams.identity_of(found, f"{self.slug} sources.{clip}.identity" if named else f"{clip}.words.json source (identity)")

    def media(self, clips):
        """{clip: URL} of each clip's recording read as seekable bytes through the Files stream; every identity is checked before any
        process starts"""
        identities = {c: self.source(c) for c in clips}
        urls = streams.urls_for(self.req, identities.values())
        return {c: urls[i] for c, i in identities.items()}

    def clip_words(self, clip):
        if clip not in self._words:
            try:
                self._words[clip] = clip_words(clip, self._clips().get('words_folder'), self._clips().get('wordtimes_folder'))
            except LookupError as e:
                raise Refused(f'{self.slug} cuts clip {clip}: the request needs clips.words_folder, the folder of <clip>.words.json') from e
        return self._words[clip]

    def look_fields(self, clip):
        looks = self.req.get('looks') or {}
        name = (looks.get('by_clip') or {}).get(clip, looks.get('default'))
        if name is None:
            return self.rule_look(clip) if not looks else {}
        if name not in looks.get('chains', {}):
            raise Refused(f'clip {clip} takes look {name}, which looks.chains does not hold')
        chain = looks['chains'][name]
        fields = {}
        if isinstance(chain, dict):
            if 'filters' not in chain or 'encoding' not in chain:
                raise Refused(f'clip {clip} takes look {name}, which needs filters and encoding')
            fields['grade_encoding'] = chain['encoding']
            chain = chain['filters']
        grade = media.filter_chain(chain)
        if grade:
            fields['grade'] = grade
        return fields

    def rule_look(self, clip):
        """the look the owner's grade rules give the clip's recording (colour.looks_of), when the request names no looks:
        its grade, which the shot match fits before (a log recording is decoded before it). Dec 4 2026: a request with no
        looks left every log recording undecoded and unlooked, and 41 of 75 clips of a long-form cut ended outside the
        owner's colour limits (chroma 7.8 to 9.9 under 10)."""
        try:
            identity = self.source(clip)
        except Refused:
            return {}
        if identity not in self.rule_looks:
            found, _ = colour.looks_of(self.req, {clip: identity})
            self.rule_looks[identity] = found.get(clip)
        got = self.rule_looks[identity]
        return {'grade': got['grade']} if got else {}

    def look(self, clip):
        return self.look_fields(clip).get('grade', '')

    def grades(self):
        if self._grades is False:
            g = self.req.get('grades')
            path = self.folder / g.get('file', 'grades.json') if g else None
            self._grades = None if not g else (json.loads(path.read_text())['spans'] if path.is_file() else {})
        return self._grades

    def heard_words(self, s, rules, source, purpose):
        """the clip's words with the edges of those around span s set from the sound the cut plays for it (its graded file, or the
        source for an as-is span), by wordtime.sound_bounds, the function the measure step's word timer uses: over wordtime.edge_line: edges.sound_floor_db as the cut will be heard (the span is brought to the piece level, so the floor
        is moved by that gain), raised to the span's own room tone plus 6 dB where its room is louder (the joins themselves are
        read by join_breath, as the measure reads them) (Dec 2 2026: whisper's edges made joins the cutter thought were 0.3 s measure
        0.21-0.27 s, and caption groups land up to 0.3 s off their words)"""
        key = (span_key(s), purpose)
        if key in self._heard:
            return self._heard[key]
        words = self.clip_words(s['clip'])
        e = rules['edges']
        snd = self.span_sound(s, rules, source)
        a, levels, step, gain = snd['a'], snd['l5'], snd['s5'], snd['gain']
        floor = e['sound_floor_db'] - gain
        end = a + len(levels) * step
        inside = [i for i, w in enumerate(words) if w['start'] >= a and w['end'] <= end]
        # one edge line for every purpose, the word timer's: the floor, raised to the span's own room line where its room is louder
        line, _ = wordtime.edge_line(levels, step, [words[i] for i in inside], floor, offset=a)
        edged = wordtime.sound_bounds([words[i] for i in inside], levels, step, line, offset=a)
        out = list(words)
        for i, w in zip(inside, edged):
            # the level the word's edges were read over, in the cut's own dB (the span at piece gain): the edit's word list carries it so
            # the checks hear the word where the edit did
            out[i] = {**w, 'line_db': round(line + gain, 2)}
        for want in ('captions', 'breath'):
            self._heard[(span_key(s), want)] = out
        return self._heard[key]

    def span_sound(self, s, rules, source):
        """the sound the cut plays for span s around it (from - handle - 0.5 s to to + handle + 0.5 s), read once: {a: its first
        source second, l5/s5: 5 ms levels (the word timer's), l10/s10: 10 ms levels (the measure step's), gain: the dB that brings it
        to the piece level}"""
        k = span_key(s)
        if k in self._sound:
            return self._sound[k]
        e, au = rules['edges'], rules['audio']
        audio, first = self.span_audio(s, self.grades(), source)
        a = max(first, s['from'] - e['handle_s'] - 0.5)
        b = s['to'] + e['handle_s'] + 0.5
        if audio == source:
            audio = streams.exact_sound(str(source), a, b)
        with tempfile.TemporaryDirectory() as tmp:
            wav = Path(tmp) / 'heard.wav'
            r = subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-ss', f'{a - first:.3f}', '-t', f'{b - a:.3f}', '-i', str(audio),
                                '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', str(wav)], capture_output=True, text=True)
            if r.returncode or not wav.is_file():
                raise Refused(f'{self.slug}: the sound of span {k} could not be read to set its word edges: {r.stderr.strip()[-300:]}')
            l5, s5 = wordtime.levels_of(str(wav), wordtime.LEVEL_WINDOW_S)
            l10, s10 = wordtime.levels_of(str(wav), 0.01)
            lufs = media_lufs(str(wav))
        lo, hi = au['piece_gain_db']
        gain = min(hi, max(lo, au['piece_lufs'] - lufs)) if lufs is not None else 0.0
        self._sound[k] = {'a': a, 'l5': l5, 's5': s5, 'l10': l10, 's10': s10, 'gain': gain}
        return self._sound[k]

    def span_audio(self, s, grades, source):
        """(file, its first source second) the span's sound is read from: the source for an as-is grade, else the row's graded file
        from the row's audio_from. A span with no row, or a graded span whose file is missing, stops the cut."""
        if grades is None:
            return source, 0.0
        g, rule = grades.get(span_key(s)), self.req['grades']
        sid = span_key(s)
        if g is None:
            raise Refused(f'span {sid} has no row in {self.folder / rule.get("file", "grades.json")}: grade it before the cut')
        if g.get('treatment') == rule.get('as_is', 'as-is'):
            return source, 0.0
        written, named = g.get('audio'), rule.get('audio_name')
        if named:
            expected = fill(named, {'span': sid})
            if written and written != expected:
                raise Refused(f"span {sid} is graded {g.get('grade')} ({g.get('treatment')}) but its graded file is named {written} in "
                              f"{rule.get('file', 'grades.json')}, not {expected} as grades.audio_name says; regrade it or fix the row")
        if not written or not (self.folder / written).is_file():
            raise Refused(f"span {sid} is graded {g.get('grade')} ({g.get('treatment')}) but its graded file "
                          f"{self.folder / (written or '<none named>')} is missing; the source's own sound is only for as-is spans")
        return str(self.folder / written), g['audio_from']

    def recreated(self, s, grades):
        key = (self.req.get('grades') or {}).get('recreated_key', 'cloned')
        return bool((grades or {}).get(span_key(s), {}).get(key) or s.get(key))


OWN_SOUND = ('under', 'duck', 'replace', 'keep')
WHEN_LONGER = ('refuse', 'extend')


def over_moving(p, s, rules):
    """the rule of one voiced line over a moving clip: the cut rules' voiced_line.over_moving, the piece row's, then the segment's"""
    rule = merged(merged(rules['voiced_line'].get('over_moving') or {}, p.rows[s['kind']].get('over_moving') or {}), s.get('over_moving') or {})
    mode, longer = (rule.get('own_sound') or {}).get('mode'), rule.get('when_longer')
    if mode not in OWN_SOUND:
        raise Refused(f"{p.slug}: over_moving.own_sound.mode is {mode!r}; the cutter makes {', '.join(OWN_SOUND)}")
    if mode == 'under' and not isinstance(rule['own_sound'].get('gain_db'), (int, float)):
        raise Refused(f'{p.slug}: over_moving.own_sound.mode under needs a number gain_db')
    if longer not in WHEN_LONGER:
        raise Refused(f"{p.slug}: over_moving.when_longer is {longer!r}; the cutter does {', '.join(WHEN_LONGER)}")
    return rule


def over_region_filters(span, label):
    """Validate masks in the composed frame and in seconds relative to this span's first displayed frame."""
    if 'region_filters' not in span:
        return
    masks = span['region_filters']

    def bounded(n, lo=0, hi=1):
        return type(n) in (int, float) and lo <= n <= hi

    def in_frame(x, y, w, h):
        return bounded(x, hi=1 - w + 1e-9) and bounded(y, hi=1 - h + 1e-9)

    if not isinstance(masks, list):
        raise Refused(f'{label} region_filters must be a list')
    for index, region in enumerate(masks):
        name = f'{label} region_filters[{index}]'
        if not isinstance(region, dict):
            raise Refused(f'{name} must be an object')
        w, h = region.get('w'), region.get('h')
        if not (bounded(w) and w > 0 and bounded(h) and h > 0 and in_frame(region.get('x'), region.get('y'), w, h)):
            raise Refused(f'{name} needs a positive rectangle fully inside the normalized frame')
        effect = region.get('filter')
        if not isinstance(effect, str) or not effect.strip() or any(c in effect for c in ';[]\r\n'):
            raise Refused(f'{name} needs one filter chain for its rectangle')
        if region.get('mode', 'inside') != 'inside' or 'fade' in region:
            raise Refused(f'{name} must cover the inside rectangle for the whole span')
        if region.get('ease') not in (None, 'linear', 'smooth', 'in', 'out'):
            raise Refused(f'{name} has an unknown ease')
        if 'motion' in region:
            motion = region['motion']
            if not (isinstance(motion, dict) and in_frame(motion.get('toX'), motion.get('toY'), w, h)
                    and bounded(motion.get('start', 0), hi=sys.float_info.max)
                    and bounded(motion.get('duration'), hi=sys.float_info.max) and motion['duration'] >= 0.001):
                raise Refused(f'{name} motion needs a clip-local start, positive duration and an endpoint inside the frame')
        if 'path' in region:
            path = region['path']
            previous = -1.0
            if not isinstance(path, list) or len(path) < 2:
                raise Refused(f'{name} path needs at least two clip-local waypoints')
            for waypoint in path:
                if not (isinstance(waypoint, dict) and in_frame(waypoint.get('x'), waypoint.get('y'), w, h)
                        and bounded(waypoint.get('at'), hi=sys.float_info.max) and round(waypoint['at'], 3) > previous):
                    raise Refused(f'{name} path needs ordered times and positions inside the frame')
                previous = round(waypoint['at'], 3)


def over_of(p, i, s):
    """a voiced line's over {clip, from, to?}, checked, or None when the line is over a held frame"""
    o = s.get('over')
    if not o:
        return None
    spans = spans_of(o)
    for k, x in enumerate(spans):
        a, b = x.get('from'), x.get('to')
        last = k == len(spans) - 1
        if not x.get('clip') or not isinstance(a, (int, float)) or a < 0 or (b is not None and (not isinstance(b, (int, float)) or b <= a)) \
                or (not last and b is None):
            raise Refused(f'{p.slug}: segment {i} over needs clip, from >= 0 and (if given) to > from, and every span but the last of '
                          f'over and its then a to; it gives {json.dumps(o)}')
        over_region_filters(x, f'{p.slug}: segment {i} over span {k}')
    return o


def picture_over(p, i, s):
    """a recorded span's over {clip, from, to, at?, own_sound?}, checked: the over clip's from-to is shown in place of the span's
    picture from its own source second at (default the span's from), and the span's own sound plays on (own_sound keep, the only
    mode a recorded span takes: its words are the beat). One span, with a to; its talk_alone_because and the rest of the plan's
    fields pass through untouched."""
    o = over_of(p, i, s)
    if o.get('then') or o.get('to') is None:
        raise Refused(f"{p.slug}: segment {i} is a recorded span; its over is one span with a to (it gives {json.dumps(o)})")
    mode = o.get('own_sound', 'keep')
    if mode != 'keep':
        raise Refused(f"{p.slug}: segment {i} is a recorded span; its over takes own_sound keep (its own words play on), not {mode!r}")
    at = o.get('at', s['from'])
    if not isinstance(at, (int, float)):
        raise Refused(f"{p.slug}: segment {i} over at must be a source second of the span; it gives {at!r}")
    return {**o, 'at': at, 'own_sound': 'keep'}


def spans_of(o):
    """the moving spans a voiced line plays over, in order: over itself, then each of its then [{clip, from, to?, own_sound?, credit?}]
    (a line that changes picture mid-way, such as third-party footage held under a time limit and then the person's own)"""
    return [{k: v for k, v in o.items() if k != 'then'}, *o.get('then', [])]


def span_seconds(spans, total):
    """each span's seconds of a line lasting total: every span but the last its to - from, the last the rest"""
    fixed = [x['to'] - x['from'] for x in spans[:-1]]
    return [*fixed, total - sum(fixed)]


def frame_of(p):
    aspects = aspects_of(p.plan, p.req['pieces'])
    if len(aspects) != 1:
        raise Refused(f"{p.slug}: a cut is made at one aspect; the plan names {', '.join(a[0] for a in aspects) or 'none'}. "
                      'Ask once per aspect with format.aspects_also narrowed.')
    return aspects


def lay_out(p, rules):
    """the timing of the cut before any picture is made: its segments, pieces, sources, edges, crossfades and timeline"""
    segs = [s for s in p.plan['segments'] if p.rows[s['kind']]['piece'] != 'skip']
    piece = [p.rows[s['kind']]['piece'] for s in segs]
    is_clip = [x == 'clip' for x in piece]
    over = {i: o for i, x in enumerate(segs) if piece[i] == 'voiced_line' and (o := over_of(p, i, x))}
    moving = {i: over_moving(p, segs[i], rules) for i in over}
    # the same over on a recorded span (a teach beat with a demonstration shown over the talk): it swaps only the picture
    shown_over = {i: picture_over(p, i, x) for i, x in enumerate(segs) if piece[i] == 'clip' and over_of(p, i, x)}
    over_clips = {x['clip'] for o in over.values() for x in spans_of(o)} | {o['clip'] for o in shown_over.values()}
    srcs = p.media({x['clip'] for i, x in enumerate(segs) if is_clip[i]} | over_clips)
    # each probe over the stream mostly waits for its first bytes, so the sources are probed at once
    with ThreadPoolExecutor(max_workers=8) as pool:
        pictured = dict(zip(srcs, pool.map(media.has_picture, srcs.values())))
    sound_only = {c for c in srcs if not pictured[c]}
    still = sorted(over_clips & sound_only)
    if still:
        raise Refused(f"{p.slug}: a voiced line is over {', '.join(still)}, which has no picture to move")
    under = sorted(over_clips)
    with ThreadPoolExecutor(max_workers=8) as pool:
        audible = {c for c, yes in zip(under, pool.map(lambda c: media.has_sound(srcs[c]), under)) if yes}
    fr, e = media.frame_s(rules), rules['edges']
    xf_s = e['crossfade_frames'] * fr
    free = {i: free_room(p, x, rules, srcs) for i, x in enumerate(segs) if is_clip[i]}
    xf = {i: max(e['crossfade_min_s'], min(xf_s, free[i][1], free[i + 1][0])) for i in range(len(segs) - 1) if is_clip[i] and is_clip[i + 1]}
    edge = {}
    for i in free:
        ah = xf[i - 1] if i - 1 in xf else free[i][0]
        at = xf[i] if i in xf else free[i][1]
        vh = xf[i - 1] / 2 if i - 1 in xf else free[i][0]
        if i > 0 and piece[i - 1] == 'voiced_line':
            vh = max(vh, e['speech_lead_s'])
        edge[i] = (ah, at, vh, xf[i] / 2 if i in xf else free[i][1])
    takes = voice_takes(p.req['voice']['folder']) if 'voiced_line' in piece else {}
    p.over_sound = {i: True for i in over if any(x.get('own_sound', moving[i]['own_sound']['mode']) != 'replace' and x['clip'] in audible
                                                 for x in spans_of(over[i]))}
    pause = breath_pauses(p, segs, piece, edge, rules, srcs)
    timeline, t, frames = [], 0.0, {}
    for i, s in enumerate(segs):
        t += pause.get(i, 0) * fr
        if piece[i] == 'clip':
            ah, at, vh, vt = edge[i]
            n = max(1, media.frames(s['to'] - s['from'] + vh + vt, rules))
        elif piece[i] == 'voiced_line':
            if s['text'] not in takes:
                raise Refused(f"{p.slug}: segment {i} has no take of its line in {p.req['voice']['folder']}: run the voice-lines step first "
                              f"({s['text'][:80]!r})")
            line = media.probe_dur(takes[s['text']]) + rules['voiced_line']['room_after_s']
            if i in over:
                line = span_over(p, i, over[i], moving[i], line, srcs, fr)
            n = media.frames(line, rules)
        elif piece[i] == 'card':
            n = media.frames(card_of(p, s)[1]['seconds'], rules)
        else:
            raise Refused(f"{p.slug}: segment kind {s['kind']} names piece {piece[i]}, which a film cut cannot hold")
        frames[i] = n
        shown = {}
        if i in shown_over:
            o = shown_over[i]
            start = o['at'] - (s['from'] - edge[i][2])  # seconds into the segment's picture
            if start < 0 or start + o['to'] - o['from'] > n * fr + fr / 2:
                raise Refused(f"{p.slug}: segment {i}'s over at {o['at']} for {o['to'] - o['from']:.2f} s does not fit inside its span "
                              f"{s['from']}-{s['to']} (its picture runs {s['from'] - edge[i][2]:.2f}-{s['from'] - edge[i][2] + n * fr:.2f})")
            k1 = media.frames(start, rules)
            shown = {'over': o['clip'], 'over_at': [round(t + k1 * fr, 4), round(t + (k1 + media.frames(o['to'] - o['from'], rules)) * fr, 4)]}
        timeline.append({'seg': i, 'kind': s['kind'], 'text': s['text'], 'start': round(t, 4), 'dur': round(n * fr, 4),
                         **({'over': over[i]['clip']} if i in over else {}), **shown})
        t += n * fr
    return {'segs': segs, 'piece': piece, 'is_clip': is_clip, 'srcs': srcs, 'sound_only': sound_only, 'xf': xf, 'edge': edge,
            'takes': takes, 'frames': frames, 'timeline': timeline, 'seconds': t, 'over': over, 'moving': moving, 'audible': audible,
            'shown_over': shown_over,
            'pause': pause}


def media_lufs(wav):
    """the integrated loudness of a sound file (ffmpeg ebur128), or None when it has none"""
    err = subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-nostats', '-i', wav, '-af', 'ebur128', '-f', 'null', '-'],
                         capture_output=True, text=True).stderr
    m = re.search(r'I:\s+(-?[\d.]+) LUFS', err[err.rfind('Summary:'):])
    return float(m.group(1)) if m else None


def free_room(p, s, rules, srcs=None):
    """(head, tail): the seconds a recorded span takes before its from and after its to: the room to its neighbouring words (at most
    edges.handle_s, safety_s clear of them), and never less than its own first and last words' sound reaches past from and to, so
    a word whose sound runs on past the plan's to is never cut off"""
    e = rules['edges']
    words = edged_words(p, s, rules, srcs, 'breath')
    own = [w for w in words if s['from'] - e['word_slack_s'] <= w.get('start_heard', w['start']) and w.get('end_heard', w['end']) <= s['to'] + e['word_slack_s']]
    head = max(room(words, s['from'], -1, e), s['from'] - min((w['start'] for w in own), default=s['from']))
    tail = max(room(words, s['to'], 1, e), max((w['end'] for w in own), default=s['to']) - s['to'])
    return round(head, 4), round(tail, 4)


def edged_words(p, s, rules, srcs, purpose):
    """the words around span s with edges from the cut's sound (Plan.heard_words) when the rules give edges.sound_floor_db and the
    span's source is known, else the word file's own"""
    if srcs is None or rules['edges'].get('sound_floor_db') is None or not hasattr(p, 'heard_words'):
        return p.clip_words(s['clip'])
    return p.heard_words(s, rules, srcs[s['clip']], purpose)


def breath_pauses(p, segs, piece, edge, rules, srcs=None):
    """{segment: frames} of silence put before a segment whose join with the segment before it leaves less than the rules'
    edges.breath_s of non-speech: the room after the earlier one's last word (a recorded span's own, counted to the middle of a
    crossfade on the picture and to its end on the sound, so a crossfade's overlap is never counted twice; a voiced line's
    voiced_line.room_after_s) plus the room before the next segment's first word (a recorded span's before its first word, a voiced
    line's none). The pause holds the earlier segment's last frame, in silence. breath_s is the one floor of every join, the
    room after a voiced line included (Dec 2 2026: a room_after_s of 0.15 under a breath row of 0.3 let joins measure 0.046 s);
    give it from the person's breath row, {"row": ...}. No breath_s (or 0), no pauses."""
    e, fr = rules['edges'], media.frame_s(rules)
    breath = e.get('breath_s') or 0
    out = {}
    by_sound = bool(srcs) and e.get('sound_floor_db') is not None and hasattr(p, 'span_sound')
    for i in range(1, len(segs)):
        a, b = segs[i - 1], segs[i]
        if not breath or piece[i - 1] not in ('clip', 'voiced_line') or piece[i] not in ('clip', 'voiced_line'):
            continue
        if by_sound and 'clip' in (piece[i - 1], piece[i]):
            # the join as the measure step will read it: the cut's sound around it, quiet under the room tone plus 6 dB on 50 ms
            # smoothed 10 ms levels (room_and_quiet, the functions the measure calls), the pause grown a frame at a time until the
            # run holding the join is breath_s and a frame
            n = 0
            while join_breath(p, segs, piece, edge, rules, srcs, i, n * fr) < breath + fr and n * fr <= breath + 2 * fr:
                n += 1
            if n:
                out[i] = n
            continue
        if piece[i - 1] == 'voiced_line':
            gap = rules['voiced_line']['room_after_s']
        else:
            said = edged_words(p, a, rules, srcs, 'breath')
            last = max((w['end'] for w in said if a['from'] - e['word_slack_s'] <= w.get('start_heard', w['start'])
                        and w.get('end_heard', w['end']) <= a['to'] + e['word_slack_s']),
                       default=a['to'])
            gap = a['to'] + edge[i - 1][3] - last
        if piece[i] == 'clip':
            first = min((w['start'] for w in edged_words(p, b, rules, srcs, 'breath') if w.get('start_heard', w['start']) >= b['from'] - e['word_slack_s']),
                        default=b['from'])
            gap += first - (b['from'] - edge[i][2])
        # the estimate is from source word times; the made cut's frames may land up to a frame off, so the pause aims a frame
        # above the floor and rounds up (one short-form cut: estimates of about 0.27 s measured 0.241 s and 0.222 s once cut)
        if gap < breath + fr:
            out[i] = math.ceil(round((breath + fr - gap) / fr, 6))
    return out


def plays_word(w, s):
    """whether a recorded span says word w: the span plays at least half of the word's sound (its timer times, sound-bounded
    start and end), so a plan that cuts a few hundredths into the front or back of a word does not lose a word the cut plays
    most of (Dec 3 2026, a rotation cut: from 4.62 s was 0.04 s into "and" (4.58 to 4.80), the cut played 0.18 s of it, and the
    edit's word list left it out while the sound said it)"""
    lo, hi = w.get('start_heard', w['start']), w.get('end_heard', w['end'])
    played = min(hi, s['to']) - max(lo, s['from'])
    return played > 0 and played >= 0.5 * (hi - lo) - 1e-9


def cut_room_line(p, segs, piece, rules, srcs):
    """the level the measure step's breath check reads quiet under for this cut: room_and_quiet.room_line over the sound of every
    recorded span the cut plays (each at the piece level, 10 ms levels), outside the words heard in them. Read once per layout."""
    kept = [(i, sg) for i, (sg, pc) in enumerate(zip(segs, piece)) if pc == 'clip']
    key = tuple((sg['clip'], sg['from'], sg['to']) for _, sg in kept)
    memo = p.__dict__.setdefault('_cut_room_lines', {})
    if key not in memo:
        st, levels, heard, at0 = 0.01, [], [], 0.0
        for _, sg in kept:
            snd = p.span_sound(sg, rules, srcs[sg['clip']])
            lv = [db + snd['gain'] for db in snd['l10']]
            words = [w for w in p.heard_words(sg, rules, srcs[sg['clip']], 'captions') if snd['a'] <= w['start'] and w['end'] <= snd['a'] + len(lv) * st]
            heard.extend((at0 + w['start'] - snd['a'], at0 + w['end'] - snd['a']) for w in words)
            levels.extend(lv)
            at0 += len(lv) * st
        memo[key] = room_and_quiet.room_line(levels, st, heard)[0]
    return memo[key]


def join_breath(p, segs, piece, edge, rules, srcs, i, pause_s):
    """the breath the measure step will read at the join before segment i with pause_s of silence before it: the cut's sound
    around the join (the earlier span's to its sound tail, the pause, the next span from its sound head; a voiced line's room_after_s
    as silence after sound, a voiced line ahead as sound), each span at the piece level, read by room_and_quiet as the measure
    reads it: the room line of the whole cut's recorded spans outside their words (cut_room_line), the quiet runs on 50 ms smoothed levels, the run holding
    the join (else the longest within 0.25 s)"""
    st, j = 0.01, 0.0  # the measure's frame; the join (segment i's start) at 0
    reach = 1.6
    grid = [0.0] * int(round(2 * reach / st))  # power, from -reach

    def lay(levels, step, src0, cut_of, lo, hi):
        for n, db in enumerate(levels):
            x = src0 + n * step
            if lo <= x < hi:
                k = int(round((cut_of(x) + reach) / st))
                if 0 <= k < len(grid):
                    grid[k] += 10 ** (db / 10)

    a, b = segs[i - 1], segs[i]
    if piece[i - 1] == 'clip':
        ah, at, vh, vt = edge[i - 1]
        snd = p.span_sound(a, rules, srcs[a['clip']])
        lay([db + snd['gain'] for db in snd['l10']], st, snd['a'], lambda x: x - (a['to'] + vt) - pause_s, a['to'] - reach, a['to'] + at)
    else:
        room_after = rules['voiced_line']['room_after_s']
        o = (getattr(p, 'over_sound', None) or {}).get(i - 1)
        if o:
            room_after = 0.0  # said over a moving clip whose own sound plays on after the line: no quiet room of its own
        for k in range(len(grid)):
            if -reach + k * st < -pause_s - room_after:
                grid[k] += 1.0  # the line's own sound, before its room
    if piece[i] == 'clip':
        ah, at, vh, vt = edge[i]
        snd = p.span_sound(b, rules, srcs[b['clip']])
        lay([db + snd['gain'] for db in snd['l10']], st, snd['a'], lambda x: x - (b['from'] - vh), b['from'] - ah, b['from'] + reach)
    else:
        for k in range(len(grid)):
            if -reach + k * st >= 0:
                grid[k] += 1.0
    levels = [10 * math.log10(v) if v > 1e-12 else -120.0 for v in grid]
    # the room line is the cut's: the measure reads one room tone over the whole cut's sound outside its words, so a join is judged
    # against that line, not the line of its two spans alone (Dec 3 2026, a rotation cut: two spans from one recording had a room
    # near -55 dB in the cut, the cut's own tone read -61.6 dB, and a join the cutter judged at 0.33 s measured 0)
    line = cut_room_line(p, segs, piece, rules, srcs)
    runs = room_and_quiet.quiet_runs(levels, st, line, 0.01, 0.05, -reach)
    return room_and_quiet.join_quiet(runs, j, 0.25)[0]


def span_over(p, i, o, rule, line, srcs, fr):
    """the seconds a voiced line over a moving clip lasts: its span (from-to), or the line and its room when it names no to. A line
    longer than its span is refused, or runs on in its source when the rule says extend (refused when the source ends first). Over
    several spans (over with then), the spans before the last play their whole from-to and the last span is judged as above with the
    rest of the line."""
    spans = spans_of(o)
    if len(spans) > 1:
        fixed = sum(x['to'] - x['from'] for x in spans[:-1])
        if line - fixed <= fr / 2 and spans[-1].get('to') is None:
            raise Refused(f"{p.slug}: segment {i}'s line and room last {line:.2f} s, no longer than its spans before the last "
                          f"({fixed:.2f} s): shorten those spans")
        return fixed + span_over(p, i, spans[-1], rule, max(line - fixed, fr), srcs, fr)
    if o.get('to') is None:
        span = line
    elif line <= o['to'] - o['from'] + fr / 2:
        return o['to'] - o['from']
    elif rule['when_longer'] == 'refuse':
        raise Refused(f"{p.slug}: segment {i}'s line and room last {line:.2f} s but its span over {o['clip']} is {o['to'] - o['from']:.2f} s "
                      f"(when_longer refuse): shorten the line, widen the span or set over_moving.when_longer extend")
    else:
        span = line
    have = media.probe_dur(srcs[o['clip']]) - o['from']
    if span > have + fr / 2:
        raise Refused(f"{p.slug}: segment {i} needs {span:.2f} s of {o['clip']} from {o['from']} but the source holds {have:.2f} s there")
    return span


def timeline(req, plan_file):
    """the cut's timeline and length, without making anything"""
    p = Plan(req, plan_file)
    if is_slides(p.plan, p.rows):
        raise Refused(f'{p.slug} is slides: it has no timeline')
    aspects = frame_of(p)
    rules = rules_of(req, aspects[0][1:])
    lay = lay_out(p, rules)
    out = {'slug': p.slug, 'seconds': round(lay['seconds'], 4), 'timeline': lay['timeline'], 'crossfades': [round(v, 3) for v in lay['xf'].values()]}
    if req.get('compare_with'):
        out['compared'] = compare_timelines(json.loads(Path(req['compare_with']).read_text()), lay['timeline'])
    return out


def compare_timelines(before, now):
    """every field of every segment that differs between a timeline made before (a timeline.json) and this one"""
    keys = ('seg', 'kind', 'text', 'start', 'dur')
    differ = [{'seg': b.get('seg'), 'field': k, 'before': b.get(k), 'now': n.get(k)} for b, n in zip(before, now) for k in keys if b.get(k) != n.get(k)]
    if len(before) != len(now):
        differ.append({'seg': None, 'field': 'segments', 'before': len(before), 'now': len(now)})

    def end(t):
        return round(t[-1]['start'] + t[-1]['dur'], 4) if t else 0.0
    return {'same': not differ, 'differences': differ, 'segments': [len(before), len(now)], 'seconds': [end(before), end(now)]}


def folders_of(req, p):
    f = req.get('folders') or {}
    for k in ('work', 'seen'):
        if not f.get(k):
            raise Refused(f'the request needs folders.{k}: the work folder root and the folder the person sees')
    scratch.inside(req, **{f'folders.{k}': f.get(k) for k in ('work', 'seen', 'specs', 'holds_log')})
    name = req.get('cut_name') or p.slug
    return Path(f['work']) / name, Path(f['seen'])


def ref(path, base):
    """path as the spec names it: relative to base when the request gives one (refs.*_relative_to), else as it is"""
    if not base:
        return str(path)
    try:
        return str(Path(path).resolve().relative_to(Path(base).resolve()))
    except ValueError as e:
        raise Refused(f'{path} is not inside {base}: move the folder or change refs so the spec can name it from there') from e


def check_exit(row, completed):
    """A row's process exit, or its declared JSON result exit. A broken JSON response never passes or becomes advisory."""
    if 'result_exit_path' not in row:
        return completed.returncode, None
    if completed.returncode:
        return None, f'the check process exited {completed.returncode}'
    path = row['result_exit_path']
    if not isinstance(path, list) or not path or any(type(key) not in (str, int) for key in path):
        return None, 'result_exit_path must be a non-empty list of object keys or array indices'
    try:
        lines = completed.stdout.strip().splitlines()
        response = json.loads(lines[-1]) if lines else None
        if not isinstance(response, dict) or 'error' in response:
            return None, 'the check needs a JSON result object with no error on its last output line'
        code = response
        for key in path:
            code = code[key]
    except (ValueError, KeyError, IndexError, TypeError) as error:
        return None, f'the check JSON response has no valid result_exit_path {path}: {error}'
    if type(code) is not int:
        return None, f'the check result at result_exit_path {path} must be an integer'
    return code, None


def run_checks(rows, values, work):
    """every check row run on the made cut (all of them, so every report is complete; a row that checks by stage takes `stage` filled): passed when its exit code is in
    pass_exit_codes (default [0]) and no line of its output holds fail_line_contains; advisory when its exit code is in
    advisory_exit_codes"""
    out = []
    for row in rows:
        report = work / f"{row['id']}.json"
        measured = {**values, 'report': str(report)}
        argv = [str(a) for a in fill(row['argv'], measured)]
        r = subprocess.run(argv, cwd=row.get('cwd'), input=stdin_json(row, measured), capture_output=True, text=True)
        (work / f"{row['id']}.txt").write_text(r.stdout + r.stderr)
        mark = row.get('fail_line_contains')
        failed = [line for line in r.stdout.splitlines() if mark and mark in line]
        code, response_error = check_exit(row, r)
        out.append({'id': row['id'], 'exit': code, 'passed': response_error is None and code in row.get('pass_exit_codes', [0]) and not failed,
                    'advisory': response_error is None and code in row.get('advisory_exit_codes', []), 'fail_lines': failed,
                    **({'process_exit': r.returncode, 'response_error': response_error} if 'result_exit_path' in row else {}),
                    'report': str(report) if report.exists() else None, 'output_tail': (r.stdout + r.stderr).strip()[-600:]})
    return out


FIT = framing.FIT
SHOTS = 'cut'


def seg_id(i):
    return f'{i:02d}'


def over_clip_id(i, k):
    return seg_id(i) + ('' if k == 0 else chr(ord('a') + k))


def shot_of(spans, clip, t):
    """the recorded span whose shot match a held frame of clip at source second t takes: the span of that clip holding t, else
    the nearest one (None when the clip has no recorded span in the cut)"""
    near = [(0 if a <= t <= b else min(abs(t - a), abs(t - b)), a, i) for i, (c, a, b) in spans.items() if c == clip]
    return min(near)[2] if near else None


def held(p, i, clip, src, t, n, spans):
    """the edit clip of a frame of clip held for n frames: fitted to the frame, in the clip's look, matched like its shot"""
    seg = {'id': seg_id(i), 'kind': 'clip', 'source': src, 'still': {'at': round(t, 3)}, 'frames': n, 'reframe': FIT}
    seg.update(p.look_fields(clip))
    shot = shot_of(spans, clip, t)
    if shot is not None:
        seg['shot_match'] = {'like': seg_id(shot)}
    return seg


def flashed(x):
    """{"flash": true} when the plan entry x (a segment, or an over span of one) marks its picture as a deliberate flash, else {}:
    the edit clip carries the mark, so the render check (check-a-rendered-video cut-placement) reads the same word from the edit"""
    return {'flash': True} if x.get('flash') is True else {}


def refuse_misplaced_cuts(p, clips, rules):
    """refuse the cut when a cut is in the wrong place (a correction, Dec 9 2026: "there are several frames in here that are blips from another
    frame that shouldnt have been there"; "this is not just an issue for tennis but for anything"), each by the numbers of rules.seen,
    the person's one table of how long a thing must be on screen to be seen:
      - an edit clip shown for fewer frames than seen.shot;
      - an insert: a clip of another source between two clips of one source (A, B, A) shown for fewer frames than seen.insert;
      - a replay: a moving clip that shows again seconds of its source the moving clip just before it showed.
    A clip whose plan entry says "flash": true is meant and kept. The fix is in the plan: lengthen the span or over, join it to the
    picture beside it, continue from the frame the last one stopped, or mark the flash it is meant to be."""
    seen, fr = rules['seen'], media.frame_s(rules)
    shot, insert = media.frames(seen['shot'], rules), media.frames(seen['insert'], rules)
    wrong = []
    for k, c in enumerate(clips):
        if c.get('flash'):
            continue
        if c['frames'] < shot:
            wrong.append(f"{c['id']} is shown for {c['frames']} frames, under seen.shot {seen['shot']} s ({shot} frames)")
        elif 0 < k < len(clips) - 1 and c['frames'] < insert and clips[k - 1].get('source') == clips[k + 1].get('source') != c.get('source'):
            wrong.append(f"{c['id']} is an insert of {c['frames']} frames between {clips[k - 1]['id']} and {clips[k + 1]['id']} of one source, "
                         f"under seen.insert {seen['insert']} s ({insert} frames)")
        before = clips[k - 1] if k else None
        if (before and before.get('source') == c.get('source') and 'in' in before and 'in' in c
                and c['in'] < before['in'] + before['frames'] * fr - fr / 2 and c['in'] + c['frames'] * fr > before['in'] + fr / 2
                and abs(c['in'] - (before['in'] + before['frames'] * fr)) > fr / 2):
            wrong.append(f"{c['id']} shows again {c['in']:.3f} s onward of its source, which {before['id']} showed just before it")
    if wrong:
        raise Refused(f"{p.slug}: a cut in the wrong place: {'; '.join(wrong)}. Lengthen it, join it to the picture beside it, continue from "
                      'the frame the last clip stopped, or mark its plan entry "flash": true when it is meant')


def pictures(p, lay, reader, work, rules):
    """the picture of the cut as media-composition edit clips, one per segment, and what is decided with them: the transition into
    each next segment, the held frames, and the segments whose still is read for their graphics.

    A recorded span is its source from-to, fitted to the frame in its clip's look, its shot matched to the cut's other spans. A
    sound-only span holds an open-eyed frame borrowed from the ends of the plan's video spans (dealt out in turn) and pushes in. A
    voiced line holds an open-eyed frame of the next span (the previous span's last frame when no span follows); a held frame from
    another moment than the next span's first frame dissolves into it."""
    segs, piece, is_clip, srcs, sound_only, edge = (lay[k] for k in ('segs', 'piece', 'is_clip', 'srcs', 'sound_only', 'edge'))
    fr = media.frame_s(rules)
    spans = {i: (x['clip'], x['from'] - edge[i][2], x['to'] + edge[i][3]) for i, x in enumerate(segs) if is_clip[i] and x['clip'] not in sound_only}
    pool = []
    # the borrowed stills are read only when a sound-only span needs one: each is a face search over the source's bytes
    needs_stand_in = any(is_clip[j] and x['clip'] in sound_only for j, x in enumerate(segs))
    pooled = {f'pool{j:02d}{tg}': (clip, tc, False) for j, (clip, a, b) in (spans.items() if needs_stand_in else ())
              for tg, tc in (('a', a), ('b', b))}
    found = open_frames(p, reader, srcs, work, rules, pooled)
    for tag, (clip, _, _) in pooled.items():
        t, _, _, ok, _ = found[tag]
        if ok:
            pool.append((clip, t))
    stand = {}
    for j, x in enumerate(segs):
        if is_clip[j] and x['clip'] in sound_only:
            if not pool:
                raise Refused(f'{p.slug}: a sound-only clip and no video clip in the plan to borrow a still from')
            stand[j] = pool[len(stand) % len(pool)]
    # every voiced line's held frame searched at once, before the segments are laid down in turn
    held_from = {}
    for i in range(len(segs)):
        if i in lay['over'] or piece[i] != 'voiced_line':
            continue
        j = next((k for k in range(i + 1, len(segs)) if is_clip[k]), None)
        if j is not None and j == i + 1:
            if j not in stand:
                held_from[f'q{i:02d}'] = (segs[j]['clip'], spans[j][1], True)
        else:
            prev = max(k for k in range(i) if is_clip[k])
            if prev not in stand:
                held_from[f'q{i:02d}'] = (segs[prev]['clip'], spans[prev][2] - 0.05, True)
    found = open_frames(p, reader, srcs, work, rules, held_from)
    clips, transitions, holds, stills = [], [None] * len(segs), [], {}
    dissolve = rules['hold']['dissolve_frames']
    for i, s in enumerate(segs):
        if (lay.get('pause') or {}).get(i):
            # a breath before this segment (lay_out's breath_pauses) is more frames of the edit clip the viewer saw last, never
            # an edit clip of its own: the renderer cuts that clip's picture at its out and holds its last composed frame
            # (crop, grade, masks and all) to its frames, so the breath shows exactly the picture before it. A breath kept as
            # its own few-frame clip was a shown run of 5 to 10 frames that a later edit could fill from another moment
            # (a correction, Dec 9 2026: "there are several frames in here that are blips from another frame that shouldnt have
            # been there"; a short-form cut version 20b, spans 03p, 04p, 05p and 06p)
            clips[-1]['frames'] += lay['pause'][i]
        n = lay['frames'][i]
        if piece[i] == 'card':
            text, c = card_of(p, s)
            clips.append({**cards.card(seg_id(i), text, c, round(n * fr, 4)), 'frames': n, **flashed(s)})
            continue
        if i in lay['over']:
            parts = spans_of(lay['over'][i])
            counts = [media.frames(x['to'] - x['from'], rules) for x in parts[:-1]]
            counts.append(n - sum(counts))
            for k, (o, m) in enumerate(zip(parts, counts)):
                seg = {'id': over_clip_id(i, k), 'kind': 'clip', 'source': srcs[o['clip']],
                       'in': round(o['from'], 3), 'out': round(o['from'] + m * fr, 4), 'frames': m, 'muted': True, 'reframe': FIT,
                       'shot_match': {'group': SHOTS}, **({'region_filters': o['region_filters']} if 'region_filters' in o else {}), **flashed(o)}
                seg.update(p.look_fields(o['clip']))
                clips.append(seg)
            stills[i] = work / f'{seg_id(i)}.png'
            continue
        if piece[i] == 'clip' and i in spans:
            a = max(0.0, s['from'] - edge[i][2])
            seg = {'id': seg_id(i), 'kind': 'clip', 'source': srcs[s['clip']], 'in': round(a, 3), 'out': round(a + n * fr, 4), 'frames': n,
                   'muted': True, 'reframe': FIT, 'shot_match': {'group': SHOTS}, **flashed(s)}
            seg.update(p.look_fields(s['clip']))
            o = (lay.get('shown_over') or {}).get(i)
            if not o:
                clips.append(seg)
                continue
            # the over's picture in place of the span's for exactly its from-to, the span's picture before and after it; the clips
            # are all muted, the span's own sound is placed as for any span
            k1 = media.frames(o['at'] - a, rules)
            k2 = media.frames(o['to'] - o['from'], rules)
            k3 = n - k1 - k2
            over_seg = {'id': seg_id(i) + 'b', 'kind': 'clip', 'source': srcs[o['clip']], 'in': round(o['from'], 3), 'out': round(o['from'] + k2 * fr, 4),
                        'frames': k2, 'muted': True, 'reframe': FIT, 'shot_match': {'group': SHOTS},
                        **({'region_filters': o['region_filters']} if 'region_filters' in o else {}), **flashed(o)}
            over_seg.update(p.look_fields(o['clip']))
            parts = [({**seg, 'out': round(a + k1 * fr, 4), 'frames': k1}, k1), (over_seg, k2),
                     ({**seg, 'id': seg_id(i) + 'c', 'in': round(a + (k1 + k2) * fr, 4), 'frames': k3}, k3)]
            clips += [c for c, k in parts if k > 0]
            continue
        if piece[i] == 'clip':
            clip, t = stand[i]
            seg = {**held(p, i, clip, srcs[clip], t, n, spans), **flashed(s)}
            seg['ken_burns'] = {'zoom_from': 1, 'zoom_to': 1 + p.req['devices']['stand_in']['push']}
            clips.append(seg)
            stills[i] = work / f'{seg_id(i)}.png'
            continue
        j = next((k for k in range(i + 1, len(segs)) if is_clip[k]), None)
        joins = False
        if j is not None and j == i + 1:
            if j in stand:
                (clip, t), eyes, mouth, ok = stand[j], -1.0, -1.0, True
            else:
                clip, tc = segs[j]['clip'], spans[j][1]
                t, eyes, mouth, ok, _ = found[f'q{i:02d}']
                joins = abs(t - tc) > fr / 2
        else:
            prev = max(k for k in range(i) if is_clip[k])
            clip = segs[prev]['clip']
            if prev in stand:
                (clip, t), eyes, mouth, ok = pool[0], -1.0, -1.0, True
            else:
                t, eyes, mouth, ok, _ = found[f'q{i:02d}']
        holds.append({'seg': i, 'line': s['text'], 'clip': clip, 't': round(t, 3), 'eyes': eyes, 'mouth': mouth, 'open_eyed': ok})
        # a dissolve overlaps the next span's first frames: the held frame runs that much longer under it, so the timeline keeps
        clips.append({**held(p, i, clip, srcs[clip], t, n + (dissolve if joins else 0), spans), **flashed(s)})
        if joins:
            transitions[i] = {'renderer': 'xfade', 'type': 'fade', 'duration': round(dissolve * fr, 4)}
        stills[i] = work / f'{seg_id(i)}.png'
    # a segment over several spans is several edit clips: its transition follows its last clip, none between its own clips
    seg_of = [int(c['id'][:2]) for c in clips]
    per_clip = [transitions[s] if k + 1 == len(clips) or seg_of[k + 1] != s else None for k, s in enumerate(seg_of)]
    refuse_misplaced_cuts(p, clips, rules)
    return clips, per_clip, holds, stills


FRAME_SEARCHES_AT_ONCE = 6
# the graphics stage's own slow calls (a face read over a span's frames, a plan graphic measured by the overlay renderer) at once
GRAPHICS_CALLS_AT_ONCE = 6


def open_frames(p, reader, srcs, work, rules, jobs):
    """{tag: (time, eyes, mouth, ok, diff)} of faces.best_frame for every job (tag: (clip, source second, match)).
    Each answer is kept as the fact open_frame by its recording's identity (kept_facts.py; part '<second>+0.000|<match>',
    fingerprint the hold rules and the face reader's command), so the next build of any cut reads it instead of the recording's
    bytes; the searches not kept run at once, since each one over the stream mostly waits for its first bytes (Dec 2 2026: a
    short cut spent 53 s and 108 s on three to six searches one after another)."""
    if not jobs:
        return {}
    facts = facts_of(p.req)
    ident = {srcs[c]: p.source(c) for c in {c for c, _, _ in jobs.values()}} if facts else {}
    kept = Kept(facts, 'open_frame', {'hold': rules['hold'], 'reader': getattr(reader, 'argv', None)},
                [ident.get(srcs[c]) for c, _, _ in jobs.values()])
    part = {tag: part_of(tc, 0) + '|' + Kept.short({'match': m}) for tag, (_, tc, m) in jobs.items()}
    have = {tag: kept.get(ident.get(srcs[c]), part[tag]) for tag, (c, _, _) in jobs.items()}
    todo = sorted(tag for tag in jobs if have[tag] is None)

    def search(tag):
        clip, tc, match = jobs[tag]
        return faces.best_frame(reader, srcs[clip], tc, work, tag, rules, match=match)
    with ThreadPoolExecutor(max_workers=FRAME_SEARCHES_AT_ONCE) as pool:
        found = dict(zip(todo, pool.map(search, todo)))
    for tag in todo:
        kept.put(ident.get(srcs[jobs[tag][0]]), part[tag], list(found[tag]))
    kept.keep()
    return {tag: tuple(found[tag] if tag in found else have[tag]) for tag in jobs}


def encode_of(rules, **over):
    e = rules['encode']
    hw = {k: e[k] for k in ('video_encoder', 'quality', 'scaler', 'bit_depth', 'target_bitrate') if k in e}
    return {'width': rules['frame']['width'], 'height': rules['frame']['height'], 'fps': media.fps_text(rules), 'crf': e['crf'],
            'preset': e['preset'], 'audio_bitrate': e['audio_bitrate'], **hw, **over}


def segment_store(req, work):
    """The edit's segment_store (media-composition video-compose): segment_store.py with this build's config, so each piece read
    from a Files recording is rendered once ever and kept by its key; None when the request gives no facts store, keep row or
    Files shell (then every piece is rendered)."""
    facts = facts_of(req)
    shell = (req.get('files_stream') or {}).get('shell')
    if not facts or not shell or not (req.get('keep') or {}).get('argv'):
        return None
    keep = [str(a) for a in fill(req['keep']['argv'], {'path': '{path}', 'role': 'intermediate', 'slug': 'piece',
                                                        **scratch.made_by_run(req)})]
    # the label is the one the cut's caller names (files_stream.options.caller, else the FILES_CALLER it runs with): the cut is
    # refused without one, and a lead releases it; this tool has none of its own
    caller = ((req.get('files_stream') or {}).get('options') or {}).get('caller') or os.environ.get('FILES_CALLER')
    if not caller:
        raise Refused('caller_not_named: files_stream.options.caller (or FILES_CALLER) is needed; a lead releases the label the cut reads under')
    stream = {'call': [shell, 'run-an-engine-operation'], 'stream_caller': caller}
    runner = (req.get('files_stream') or {}).get('argv') or []
    if len(runner) == 2 and os.path.basename(str(runner[0])) == 'node':
        # the same reader the request names for the recordings (a counted wrapper sees this stream open and close too)
        stream['stream_runner'] = str(runner[1])
    # the kept pieces are looked up once for the build and read through one stream opened over them, not one query and one
    # stream per piece (Dec 2 2026, 4:15 PM CST: 16 kept pieces took 5 to 12 s each to look up and open)
    index, base = segment_index.opened(facts, stream)
    config = work / 'segment-store.json'
    config.write_text(json.dumps({'facts': facts, 'keep': keep, 'stream': stream, 'index': index, 'base': base}))
    return {'argv': [sys.executable, '-I', str(Path(__file__).with_name('segment_store.py')), '--config', str(config)]}


def read_stills(clips, stills, work, rules, store=None):
    """each still a segment's graphics are laid over, as it is rendered (its look and shot match): one frame of each of those
    segments rendered as one edit, then each frame read out as the segment's PNG"""
    if not stills:
        return
    at = {c['id']: c for c in clips}
    one = []
    for i in sorted(stills):
        c = at[seg_id(i)]
        # a moving clip's still is its first frame
        one.append({k: v for k, v in c.items() if k not in ('ken_burns', 'in', 'out', 'muted')} | {'frames': 1}
                   | ({'still': {'at': c['in']}} if 'in' in c else {}))
    folder = work / 'stills'
    media.render({'encode': encode_of(rules, crf=0, preset='ultrafast'), 'spine': {'segments': one}, **({'segment_store': store} if store else {})},
                 folder / 'stills.mp4', folder / 'pieces')
    media.run(['-i', str(folder / 'stills.mp4'), str(folder / 'f%03d.png')])
    for k, i in enumerate(sorted(stills), 1):
        shutil.move(str(folder / f'f{k:03d}.png'), str(stills[i]))
    shutil.rmtree(folder)


def check_layout(req, plan_file):
    """the layout check of a plan's own graphics alone, before anything is read or rendered (the `check-layout` step: the first thing
    an edit runs): lay_out's timing, then the plan graphics laid out by the request's renderer and looked at (layout_dry_check.py)"""
    p = Plan(req, plan_file)
    if is_slides(p.plan, p.rows):
        raise Refused(f'{p.slug} is slides: it has no cut to check')
    aspects = frame_of(p)
    rules = rules_of(req, aspects[0][1:])
    devices = Devices(req.get('devices') or {})
    renderer = graphics.Renderer(req.get('overlay_renderer'), rules)
    started = time.monotonic()
    lay = lay_out(p, rules)
    laid = round(time.monotonic() - started, 2)
    work, _ = folders_of(req, p)
    work.mkdir(parents=True, exist_ok=True)
    result = layout_dry_check.check(req, renderer, rules, lay, layout_dry_check.plan_events(lay, renderer, devices), work,
                                    moment='plan', devices=devices)
    return {'slug': p.slug, 'seconds': round(lay['seconds'], 4), 'lay_out_s': laid, **result}


def build(req, plan_file, make=True):
    """the cut of one plan (make False: its edit, its timeline and its overlay spec only; nothing rendered for the person, checked
    or moved). The cut is one media-composition edit (work/edit.json): every segment a clip of it, every sound a placement on its
    timeline, the overlay a layer over it, rendered by render-an-edit."""
    # the owner is settled before anything is laid out: it keeps the videos, holds the measured facts and the rendered pieces
    req = scratch.with_owner(req, make)
    p = Plan(req, plan_file)
    if is_slides(p.plan, p.rows):
        if not make:
            raise Refused(f'{p.slug} is slides: there is no cut to lay out; run build')
        return slides(req, p)
    took = Took()
    aspects = frame_of(p)
    rules = rules_of(req, aspects[0][1:])
    if make:
        # the overlay's codec from the person's encode profile when the request gives none (kept_facts.with_overlay_encode)
        req = with_overlay_encode(req, (rules['frame']['width'], rules['frame']['height']))
        p.req = req
    devices = Devices(req.get('devices') or {})
    renderer = graphics.Renderer(req.get('overlay_renderer'), rules)
    lay = lay_out(p, rules)
    took('lay_out')
    segs, piece, is_clip, srcs, sound_only, xf, edge = (lay[k] for k in ('segs', 'piece', 'is_clip', 'srcs', 'sound_only', 'xf', 'edge'))
    reader = faces.FaceReader(req.get('face_reader')) if any(is_clip) or lay['over'] else None
    g = graphics.Graphics(devices, renderer, reader, rules)
    style = req.get('style') or devices['voiced_line']['default_style']
    work, seen = folders_of(req, p)
    took.file = work / 'took.json'
    if make:
        scratch.require_keep(req)
    for old in (work / 'gfx', work / 'edit', work / 'stills'):
        if old.exists():
            shutil.rmtree(old)
    work.mkdir(parents=True, exist_ok=True)
    store = segment_store(req, work)
    # every check that reads the plan alone (R12 whys, plan graphics' fields) runs here, before any picture work (plan_checks.py)
    plan_checks.refused(p, plan_checks.checks(p, lay, devices, style))
    # the plan's own graphics laid out and looked at before any picture is read or anything rendered (README: The layout check)
    checked = [layout_dry_check.check(req, renderer, rules, lay, layout_dry_check.plan_events(lay, renderer, devices), work,
                                      moment='plan', devices=devices)]
    took('layout_check_plan')
    final = seen / (req.get('cut_file') or f'{p.slug}.mp4')
    # a build is the final cut unless the request says preview: true: then it is what the person looks at (540 rows, at most 2 Mbps),
    # checked at the preview stage and never kept or moved; the final is this plan built again without it, after the person accepts
    if not isinstance(req.get('preview', False), bool):
        raise Refused('preview must be true or false')
    is_final = not req.get('preview', False)
    stage = 'final' if is_final else 'preview'
    grades = p.grades()
    fr, au = media.frame_s(rules), rules['audio']
    # where each clip's sound is read from, settled before any picture is laid out
    heard_from = {i: p.span_audio(x, grades, srcs[x['clip']]) for i, x in enumerate(segs) if is_clip[i]}
    # a span heard as recorded is read as its own sound bytes only (streams.exact_sound), never through the picture's bytes
    heard_from = {i: ((streams.exact_sound(f, segs[i]['from'] - edge[i][0] - 0.5, segs[i]['to'] + edge[i][1] + 0.5), first)
                      if f == srcs[segs[i]['clip']] else (f, first)) for i, (f, first) in heard_from.items()}
    chain = {c: media.fitted(p.look(c), rules) for c in srcs}
    clips, transitions, holds, stills = pictures(p, lay, reader, work, rules)
    credited_windows = picture_credit_windows(lay['over'], clips, fr)
    took('pictures')
    clips = framing.with_fit(clips, rules)
    ident = {srcs[c]: p.source(c) for c in srcs}
    if reader:
        # a window's face boxes are kept by its recording's identity, its look and its count (fact faces): a rebuild reads them
        reader.keep_boxes(Kept(facts_of(req), 'faces', {'reader': req['face_reader'],
                                                        'code': Kept.short(Path(faces.__file__).read_text())},
                               list(ident.values())), ident)
    # a wide recording in a tall frame: cropped to fill wherever the whole movement stays in view (the request's framing rule)
    clips, framed, sizes = framing.frame_clips(p, clips, ident, req, rules, work)
    took.also('framing_calls', sorted(({'clip': d['id'], 'seconds': d['seconds'], 'layout': d.get('layout')} for d in framed or [] if 'seconds' in d),
                                      key=lambda d: -d['seconds']))
    took('framing')
    seg_chain = framing.segment_chains(clips, sizes, rules, lay, p.look, seg_id)
    shown_windows = shown_picture_windows(clips, sizes, rules, lay.get('shown_over', {}))
    # the colour target and the recordings graded before they came here, from the owner's rows (colour.py), never a hand list
    tone, graded, tone_why = colour.of_cut(req, p.plan, {c: p.source(c) for c in srcs})
    # how each recording's picture is encoded (its things row's colour fact): a log recording is decoded by its own gamut
    encodings, tone_why['encodings'] = colour.encodings_of(req, {c: p.source(c) for c in srcs})
    by_source = {srcs[k]: e for k, e in encodings.items()}
    clips = [{**c, **by_source[c['source']]} if c.get('shot_match') and c.get('source') in by_source else c for c in clips]
    # the look each recording took from the owner's grade rules (Plan.rule_look), by identity, said beside the target
    tone_why['rule_looks'] = {i: (found or {}).get('look') for i, found in p.rule_looks.items()}
    clips = matched_shots(req, clips, ident, work, rules, {srcs[c] for c in graded}, tone, tone_why)
    took('match_shots')
    read_stills(clips, stills, work, rules, store)
    took('stills')
    people = people_of_all(req, lay, chain, devices, fr, work, ident, seg_chain, shown_windows)
    took('people')
    level = level_of(au)
    placed, specs, said, asked, caps = [], [], [], [], []
    at_start, span_placed = {}, {}
    side, own = graphics_calls(p, g, reader, lay, segs, piece, srcs, sound_only, edge, seg_chain, chain, stills, grades, fr, rules, work, took)
    t_start = 0.0
    for i, s in enumerate(segs):
        t_start += lay['pause'].get(i, 0) * fr
        dur = lay['frames'][i] * fr
        at_start[i] = (t_start, dur)
        sid = renderer.ident(f'{"q" if piece[i] == "voiced_line" else "s"}{i:02d}', style)
        if piece[i] == 'card':
            pass  # the card segment draws its own words and sound (cards.py); nothing is laid over it
        elif piece[i] == 'clip':
            ah, at, vh, vt = edge[i]
            a = max(0.0, s['from'] - vh)
            src = srcs[s['clip']]
            recreated = p.recreated(s, grades)
            left, top = True, devices['tag']['y']
            if s['clip'] in sound_only:
                left = side[i]
            elif i in side:
                left, top = side[i]
            ev, ov = g.recorded_events(s.get('label'), recreated, dur, left, top)
            gev, gov = own[i]
            ev, ov = ev + gev, max(ov, gov)
            # which words are the span's is read from the word timer's own times; their edges from the sound
            words = [w for w in edged_words(p, s, rules, srcs, 'captions') if plays_word(w, s)]
            if s['clip'] in sound_only:
                cev, cov = g.captions(words, a, dur, stills[i], ends_cut=i == len(segs) - 1)
                caps += renderer.prefixed(cev, t_start, sid)
                ev, ov = cev + ev, max(ov, cov)
            elif (devices['recorded'].get('captions') or {}).get('style'):
                rel = [{'text': w['text'], 'start': round(w['start'] - a, 3), 'end': round(w['end'] - a, 3)} for w in words]
                seen = people.get(i) or {}
                cev, cov = g.spoken_captions(devices['recorded']['captions']['style'], rel, dur, seen.get('heads', []), seen.get('legs', []))
                caps += renderer.prefixed(cev, t_start, sid)
                ev, ov = cev + ev, max(ov, cov)
            if ev:
                specs.append((t_start, sid, ev, graphics.recorded_spec(g, sid, ov, ev, bool(gev))))
            # the span's sound from its edge handles, brought to the piece level and limited, faded over its crossfades (the rules'
            # edge fades where it has none), placed so its words land on its picture
            heard, first = heard_from[i]
            sound_in = max(0.0, s['from'] - ah - first)
            placed.append({'artifact': str(heard), 'start': round(t_start - (ah - vh), 4), 'in': round(sound_in, 3),
                           'out': round(sound_in + s['to'] - s['from'] + ah + at, 3), 'fade_in': xf.get(i - 1) or au['edge_fade_s']['head'],
                           'fade_out': xf.get(i) or au['edge_fade_s']['tail'], 'level': wordless_level(level, au) if not words else level, 'name': span_key(s),
                           'audio_filters': limiter_of(au), **converted_original.recording(src, sound_in, first),
                           **(converted_original.marks(p, s, grades, src, sound_in, first) if recreated else {})})
            o = (lay.get('shown_over') or {}).get(i)
            if o:
                # the seconds the over's picture is up: no mouth is on screen there, so the lip-sync check passes them over
                ts = next(x for x in lay['timeline'] if x['seg'] == i)
                placed[-1]['no_mouth_on_screen'] = [ts['over_at']]
            span_placed[i] = placed[-1]
            said += [{'text': w['text'], 'start': round(t_start + w['start'] - a, 3), 'end': round(t_start + w['end'] - a, 3),
                      **({'line_db': w['line_db']} if 'line_db' in w else {})} for w in words]
        else:
            take = lay['takes'][s['text']]
            heard = take_by_sound(take, take_words(take, p.req['voice'].get('word_timer')), rules)
            line = [{'text': w['text'], 'start': round(t_start + w['start'], 3), 'end': round(t_start + w['end'], 3),
                     **({'line_db': w['line_db']} if 'line_db' in w else {})} for w in heard]
            said += line
            asked += line
            o = lay['over'].get(i)
            if not o:
                people[i] = people_in(req, stills[i])
            seen = people.get(i) or {}
            ev, ov = g.voiced_line(style, s['text'], dur, heard, stills[i], p.rows[s['kind']].get('tag'), seen.get('heads', []), seen.get('legs', []))
            line_ids = g.line_ids(style)
            caps += renderer.prefixed([e for e in ev if e.get('id') in line_ids], t_start, sid)
            if o:
                credit_events = credits(devices, credited_windows[i], i, t_start,
                                        clear_by=lay['seconds'] - fr - rules['layout_check']['end_margin_s'])
                ev += credit_events
                ov = max([ov] + [e['out'] + e['fade_s'] for e in credit_events])
            specs.append((t_start, sid, ev, graphics.voiced_spec(g, sid, ov, ev, dur)))
            # a voiced line is brought to the same level as a recorded span, so the master only trims (a line at its own level, 4 LU
            # under the spans, held the master's gain down to what its peaks allowed)
            placed.append({'artifact': str(take), 'start': round(t_start, 4), 'level': level, 'name': f'voiced line {i}: {s["text"][:40]}',
                           'audio_filters': limiter_of(au),
                           **({'picture_over': converted_original.picture_over(spans_of(lay['over'][i]), span_seconds(spans_of(lay['over'][i]), dur), lay['srcs'])}
                              if i in lay['over'] else {})})
            if i in lay['over']:
                placed += own_sound(lay, i, t_start, dur, media.probe_dur(take), au)
        t_start += dur
    if (au.get('room_bed') or {}).get('bridge_joins'):
        placed += bridge_room(p, lay, heard_from, span_placed, at_start, rules)
    else:
        placed += room_beds(p, segs, piece, is_clip, sound_only, lay['over'], heard_from, span_placed, at_start, rules, au, level)
    if reader and reader.kept is not None:
        reader.kept.keep()
    took('graphics_layout')
    (work / 'timeline.json').write_text(json.dumps(lay['timeline'], indent=1))
    # every word the cut says, in cut seconds: each word's source times bounded by its own sound, mapped through the edit; the checks
    # step holds the captions to these (measure caption_sync cut_words), never to a model hearing the cut again
    (work / 'words.json').write_text(json.dumps({'words': sorted(said, key=lambda w: w['start']), 'by': 'the edit'}, indent=1))
    oid = renderer.ident('cut', style)
    spec = cut_spec(req, p, final, t_start, specs, said, asked, work, renderer, oid, aspects)
    # the whole cut's graphics, with the heads its captions keep clear of and the legs and feet they never cover, looked at before
    # the overlay and edit renders
    cut_events = [e for at, sid, ev, _ in specs for e in renderer.prefixed(ev, at, sid)]
    checked.append(layout_dry_check.check(req, renderer, rules, lay, cut_events, work, moment='cut', seconds=t_start,
                                          heads={i: v.get('heads', []) for i, v in people.items()},
                                          legs={i: v.get('legs', []) for i, v in people.items()}, captions=caps, devices=devices))
    took('layout_check_cut')
    outs = renderer.row['outputs']
    overlay = renderer.render_out(work / 'gfx', oid) / outs['overlay']
    sound = renderer.render_out(work / 'gfx', oid) / outs['sound'] if outs.get('sound') else None
    ln = au['loudnorm']
    edit = {'encode': encode_of(rules), 'spine': {'segments': clips, **({'transitions': transitions} if any(transitions) else {})},
            'audio_graph': {'narration': placed + ([{'artifact': str(sound), 'start': 0}] if sound else [])},
            'video_overlays': [{'source_path': str(overlay), 'start': 0}],
            'master_loudnorm': ln['I'], 'master_true_peak_dbfs': ln['TP'], 'master_loudness_range': ln['LRA'], 'master_loudnorm_linear': True}
    # what each clip's picture is and how far it is scaled (check R20: scale cap and source bitrate floor), beside the edit
    try:
        geometry = clip_geometry.geometry(edit, rules['frame'])
        if framed is not None:
            geometry['framing'] = json.loads((work / 'framing.json').read_text())
        (work / 'geometry.json').write_text(json.dumps(geometry, indent=1))
    except RuntimeError as e:
        raise Refused(f"{p.slug}: the picture of a clip's source could not be read for its geometry: {e}")
    took('geometry')
    result = {'slug': p.slug, 'seconds': round(t_start, 4), 'timeline': str(work / 'timeline.json'), 'spec': spec['file'],
              'edit': str(work / 'edit.json'), 'geometry': str(work / 'geometry.json'), 'words': str(work / 'words.json'),
              **({'framing': str(work / 'framing.json')} if framed is not None else {}), 'holds': holds, 'crossfades': [round(v, 3) for v in xf.values()], 'graphics': len(specs),
              'layout_check': checked}
    if not make:
        (work / 'edit.json').write_text(json.dumps(edit, indent=1))
        return result
    od = renderer.render(work / 'gfx', spec['for_render'], oid)
    took('overlay_render')
    # the cut is kept; the overlay is made from the plan and the recordings, so it is recorded as made-from, never uploaded
    keeper = scratch.Keeper(req, p.slug) if is_final else None
    if sound and not sound.is_file():
        edit['audio_graph']['narration'] = placed
    (work / 'edit.json').write_text(json.dumps(edit, indent=1))
    unfinished = work / (final.name if is_final else f'{final.stem}.preview{final.suffix}')
    rendered = media.render({**edit, 'segment_store': store} if store else edit, unfinished, work / 'edit', preview=not is_final)
    took('edit_render')
    Path(f'{unfinished}.result.json').unlink(missing_ok=True)
    whole = media.end_sound_with_picture(unfinished, t_start, rules)
    result['wholeness'] = whole
    if not whole['whole']:
        raise Refused(f'{p.slug}: {unfinished} is not a whole cut of {t_start:.3f} s: {whole["why"]}; not moved to {final}')
    values = {'cut': str(unfinished), 'spec': spec['file'], 'overlay': str(overlay), 'timeline': str(od / outs['timeline']),
              'work': str(work), 'plan_file': str(p.file), 'plan': p.plan, 'plan_text': json.dumps(p.plan),
              'cut_timeline': str(work / 'timeline.json'), 'stage': stage}
    checks = run_checks(req.get('checks', []), values, work)
    took('checks')
    result['checks'] = checks
    failed = [c for c in checks if not c['passed']]
    if failed:
        raise Refused(f'{p.slug}: {", ".join(c["id"] for c in failed)} did not pass on {unfinished}; not {"moved to " + str(final) if is_final else "shown"}\n'
                      + '\n'.join(line for c in failed for line in (c['fail_lines'] or [c['output_tail']])))
    result['stage'] = stage
    if not is_final:
        # a preview is the edit's recipe made visible: nothing is kept in Files or moved; the final is this plan built again without preview: true
        result.update({'preview': str(unfinished), 'preview_measured': rendered, 'seconds_made': round(media.probe_dur(unfinished), 3), 'took_s': took.seconds})
        return result
    # the bytes this build asked Files for and handed to its readers, read from its streams before they close
    result['files_bytes'] = streams.read_so_far()
    took.also('files_bytes', result['files_bytes'])
    # the render's intermediates (the spine, the mixes) go only once the cut is whole and its checks passed: a cut that fails either is
    # diagnosed from them
    shutil.rmtree(work / 'eyes', ignore_errors=True)
    shutil.rmtree(work / 'edit', ignore_errors=True)
    result['kept'] = keeper.finish(work, unfinished, {'files_bytes': result['files_bytes']} if result['files_bytes'] else None,
                                   inputs=[p.source(c) for c in srcs])
    took('keep')
    result['took_s'] = took.seconds
    result['keep_files'] = keeper.files
    took.also('keep_files', keeper.files)
    final.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(unfinished), str(final))
    log = (req.get('folders') or {}).get('holds_log')
    if log:
        log = Path(log)
        kept = json.loads(log.read_text()) if log.exists() else {}
        kept[p.slug] = holds
        log.write_text(json.dumps(kept, indent=1))
    result['cut'] = str(final)
    result['seconds_made'] = round(media.probe_dur(final), 3)
    return result


def matched_shots(req, clips, ident, work, rules, graded=(), tone=None, tone_why=None):
    """the clips graded toward `tone`, the format's colour target row ({target, tolerance, clipped_share_max}, read by
    colour.of_cut; without one, toward their group's pooled look) by media-composition match-shots.mjs: each window is
    measured inside its bars, a window already at the target gets no LUT, a clip whose source is in `graded` (a finished
    export by its things row) is measured and never moved, and a moved clip still off the target is refused. Each window's measure is read from the
    person's kept facts by its recording's identity (fact shot_look, kept_facts.py) and only the windows not kept are read from
    the recording. What each clip was measured at, how it moved and why are written to grade/moves.json."""
    encode, sm = encode_of(rules), rules['shot_match']
    facts = facts_of(req)
    identities = [ident.get(c.get('source')) for c in clips]
    sample = {'encode': encode, 'samples': sm['samples'], 'edge_s': sm['edge_s'], 'min_span_s': sm['min_span_s'],
              'measure_version': sm.get('measure_version', 2),
              'code': {tool: media.composition_code(tool) for tool in ('match-shots.mjs', 'recording-colour.mjs')}}
    kept = Kept(facts, 'shot_look', sample, identities)
    # The recording's look and picture facts are in the window key. These settings cover the whole cut.
    before = Kept(facts, 'before_look', {**sample, 'strength': sm['strength'], 'colour': tone or {},
                                       'person_reader': req.get('person_reader')}, identities)
    keyed, known = [], {}
    for c in clips:
        identity = ident.get(c.get('source'))
        if c.get('shot_match', {}).get('group') and c.get('source') in graded:
            c = {**c, 'shot_match': {**c['shot_match'], 'graded': True}}
        if c.get('shot_match', {}).get('group') and identity:
            picture = {k: c.get(k) for k in ('grade', 'grade_encoding', 'reframe', 'crop_rect', 'transfer', 'gamut', 'matrix', 'range', 'bits')}
            part = part_of(c['in'], c['out'] - c['in']) + '|' + Kept.short(picture)
            key = f'{identity}|{part}'
            c = {**c, 'shot_match': {**c['shot_match'], 'key': key, 'before_key': key}}
            if kept.get(identity, part) is not None:
                known[key] = kept.get(identity, part)
        keyed.append(c)
    # a fit is one recording's, keyed by its fitting span's before_key and the times it was fitted on (match-shots), so every kept
    # fit of these recordings is handed over and match-shots finds its own
    known_before = {f'{identity}|{part}': fit for (identity, part), fit in before.have.items()}
    out = media.match_shots({'encode': encode, 'spine': {'segments': keyed}}, work / 'grade', rules, known, tone, req.get('person_reader'), known_before)
    for key, stats in (out.get('measured_stats') or {}).items():
        identity, part = key.split('|', 1)
        kept.put(identity, part, stats)
    kept.keep()
    for key, fit in (out.get('measured_before') or {}).items():
        identity, part = key.split('|', 1)
        before.put(identity, part, fit)
    before.keep()
    (work / 'grade' / 'moves.json').write_text(json.dumps(out.get('moves') or {}, indent=1))
    (work / 'grade' / 'colour.json').write_text(json.dumps({'target': tone, 'from': tone_why or {}}, indent=1))
    # a span the grade could not bring to the look is a finding on that span, kept for the edit's fix loop; the build goes on and
    # the piece measure refuses the span by name (Dec 3 2026: one such span had ended a whole build with nothing kept)
    (work / 'grade' / 'findings.json').write_text(json.dumps(out.get('findings') or [], indent=1))
    for f in out.get('findings') or []:
        print(f"colour finding on clip {f['id']}: {f.get('outside')}", file=sys.stderr)
    return out['spine']['segments']


def shown_picture_windows(clips, sizes, rules, shown_over):
    """The actual moving parts of a recorded beat with replacement picture, in frame-rounded edit time."""
    by_id = {clip['id']: clip for clip in clips}
    fr = media.frame_s(rules)
    windows = {}
    for i in shown_over:
        prefix = seg_id(i)
        windows[i] = {}
        for clip_id in (prefix, prefix + 'b', prefix + 'c'):
            clip = by_id.get(clip_id)
            if not clip or 'in' not in clip or clip['frames'] <= 0:
                continue
            source, look = clip['source'], clip.get('grade')
            fitted = (framing.analysis_chain(clip, sizes[source], rules, look)
                      if source in sizes else media.fitted(look, rules))
            windows[i][clip_id] = (source, fitted, clip['in'], clip['frames'] * fr)
    return windows


def people_of_all(req, lay, chain, devices, fr, work, ident=None, seg_chain=None, shown_windows=None):
    """{segment: {heads, legs}} for every moving segment whose captions are placed clear of heads and of legs and feet (a recorded
    span captioned in a style, a voiced line over a moving clip), read at once: each read over the stream mostly waits for its first
    bytes. A replaced recorded beat pools detections from the framed clips it actually shows; the placement lasts for the beat."""
    seg_chain = seg_chain or {}
    shown_windows = shown_windows or {}
    if not req.get('person_reader'):
        return {}
    captioned = ((devices.get('recorded') or {}).get('captions') or {}).get('style')
    jobs = {}
    for i, s in enumerate(lay['segs']):
        dur = lay['frames'][i] * fr
        if lay['piece'][i] == 'clip' and captioned and s['clip'] not in lay['sound_only']:
            if i in shown_windows:
                jobs.update({(i, clip_id): job for clip_id, job in shown_windows[i].items()})
            else:
                jobs[(i, seg_id(i))] = (lay['srcs'][s['clip']], seg_chain.get(i, chain[s['clip']]),
                                        max(0.0, s['from'] - lay['edge'][i][2]), dur)
        elif i in lay['over']:
            o = lay['over'][i]
            jobs[(i, seg_id(i))] = (lay['srcs'][o['clip']], seg_chain.get(i, chain[o['clip']]), o['from'], dur)
    # An installed reader can change at the same command path. Reuse only observations from the same executable bytes,
    # including valid empty observations, and leave measurements from earlier readers in the facts store.
    pr = req['person_reader']
    argv = pr.get('argv') or []
    executable = shutil.which(str(argv[0])) if argv else None
    try:
        reader_bytes = blake3().update_mmap(executable).hexdigest() if executable else None
    except OSError:
        reader_bytes = None
    ident = ident or {}
    settings = {'samples': pr.get('samples', 5), 'reader': argv, 'reader_bytes': reader_bytes}
    kept = Kept(facts_of(req) if reader_bytes else None, 'people', settings, [ident.get(j[0]) for j in jobs.values()])
    def short_window(key, job):
        return key[0] in shown_windows and job[3] < 0.5

    part = {}
    for key, job in jobs.items():
        _, filt, start, secs = job
        sampling = {'chain': filt}
        if short_window(key, job):
            sampling['short_window'] = True
        part[key] = part_of(start, secs) + '|' + Kept.short(sampling)
    todo = {key: job for key, job in jobs.items() if kept.get(ident.get(job[0]), part[key]) is None}

    def measure(item):
        key, job = item
        return people_over(req, *job, work, key[1], short_window=short_window(key, job))

    with ThreadPoolExecutor(max_workers=6) as pool:
        found = dict(zip(todo, pool.map(measure, todo.items())))
    for key, job in todo.items():
        kept.put(ident.get(job[0]), part[key], found[key])
    kept.keep()
    people = {}
    for key, job in jobs.items():
        measured = found[key] if key in found else kept.get(ident.get(job[0]), part[key])
        boxes = people.setdefault(key[0], {'heads': [], 'legs': []})
        for name in boxes:
            boxes[name].extend(measured.get(name, []))
    return people


def people_over(req, src, chain, t0, secs, work, name, *, short_window=False):
    """every head and every person's legs the request's person reader finds on its samples (default 5) pictures of a moving span;
    none without a reader"""
    pr = req.get('person_reader')
    if not pr:
        return {'heads': [], 'legs': []}
    folder = work / 'people' / name
    if short_window:
        # A sub-half-second edit clip can be a single frame. A sparse fps filter can skip it altogether.
        folder.mkdir(parents=True, exist_ok=True)
        png = folder / 'p01.png'
        media.run(['-ss', f'{t0:.3f}', '-i', src, '-an', '-vf', chain, '-frames:v', '1', str(png)])
        pictures = [png]
    else:
        pictures = faces.frames_of(src, chain, t0, secs, folder, pr.get('samples', 5))
    found = faces.people(pr, pictures)
    shutil.rmtree(folder, ignore_errors=True)
    return found


def people_in(req, still):
    pr = req.get('person_reader')
    return faces.people(pr, [still]) if pr and still else {'heads': [], 'legs': []}


CREDIT_FADE_S = 0.2  # the overlay renderer's fade for a pill when the event names none


def card_of(p, s):
    """(text, settings) of a card piece: its piece row's card, each value read from the request's rows where it names one (the end
    card row's words, the look row's colours), its text the segment's own text else the row's; refused by name when a setting is
    missing"""
    c = from_rows(p.rows[s['kind']].get('card') or {}, p.req.get('rows') or {})
    text = s.get('text') or c.get('text')
    lacking = cards.missing(c) + ([] if text else ['text'])
    if lacking:
        raise Refused(f"{p.slug}: segment kind {s['kind']} is a card piece and its piece row's card lacks {', '.join(lacking)} "
                      f"(give each, or {{\"row\": ...}} naming the end card or look row that holds it)")
    return text, c


def picture_credit_windows(over, clips, fr):
    """Credit windows follow the frame-rounded edit clips each over part is shown in (a breath after the last part is that
    clip's own frames)."""
    by_id = {clip['id']: clip for clip in clips}
    return {i: [(part, by_id[over_clip_id(i, k)]['frames'] * fr) for k, part in enumerate(spans_of(o))] for i, o in over.items()}


def credits(devices, windows, i, cut_at=0.0, *, clear_by=None):
    """the on-screen credit of each span over which a voiced line plays that names one (credit: its words), drawn from the devices'
    credit event over that span's seconds (third-party footage shown under a grant that asks for a credit). A credit is seen only
    over its own clip: the renderer keeps an event fading for fade_s after its out, so out is the clip's end less the fade (its
    fade_s written on the event, the renderer's 0.2 when the device names none), and the voiced line's tail never carries it into
    the next clip. clear_by, in cut seconds, also reserves the cut's clear last frame and its configured end margin: a credit
    fading until the cut's duration is still visible on its last frame, one frame earlier."""
    out, at = [], 0.0
    for k, (o, secs) in enumerate(windows):
        if o.get('credit'):
            if 'credit' not in devices:
                raise Refused(f"segment {i}: a span over {o['clip']} names a credit, and the devices hold no credit event to draw it")
            e = graphics.with_why(fill(devices['credit']['event'], {'id': f'credit{k}', 'text': o['credit'], 'at': round(at, 3), 'out': round(at + secs, 3)}),
                                  devices['credit']['event'].get('why'), devices['credit'].get('why'), o.get('why'))
            # The renderer moves each event to the cut clock at millisecond precision. Round the fade end down on that clock.
            end = cut_at + at + secs
            if clear_by is not None:
                end = min(end, clear_by)
            cut_end = math.floor(end * 1000 + 1e-7) / 1000
            available = cut_end - cut_at - at
            if available <= 0:
                raise Refused(f'segment {i}: the credited picture has no time before the cut\'s clear final frame; extend the picture tail')
            fade = min(float(e.get('fade_s', CREDIT_FADE_S)), available / 2)
            e['fade_s'] = round(fade, 3)
            e['out'] = round(max(e['at'], cut_end - cut_at - e['fade_s']), 6)
            out.append(e)
        at += secs
    return out


def room_beds(p, segs, piece, is_clip, sound_only, over, heard_from, span_placed, at_start, rules, au, level):
    """a bed of recorded room under each voiced line that has a recorded span beside it: a made voice is near silence between its
    words, so the room drops out where it joins recorded speech. The bed is the neighbouring span's own quiet (the longest pause
    between its words, at least room_bed.min_gap_s, kept clear of the words by room_bed.clear_s), looped under the whole line and
    brought to the level its span is brought to (level.like), so its room is the span's room, gain only. The span before the line is
    the neighbour, else the one after. A line over a moving clip has that clip's own sound under it and takes none. A neighbour with
    no such pause is refused by name."""
    rule = rules['audio'].get('room_bed')
    if not rule:
        return []
    out = []
    for i, s in enumerate(segs):
        if piece[i] != 'voiced_line' or i in over:
            continue
        j = next((k for k in (i - 1, i + 1) if 0 <= k < len(segs) and is_clip[k] and segs[k]['clip'] not in sound_only and k in span_placed), None)
        if j is None:
            continue
        n = segs[j]
        heard, first = heard_from[j]
        here = span_placed[j]
        words = sorted(p.clip_words(n['clip']), key=lambda w: w['start'])
        lo, hi = n['from'] - 0.15, n['to'] + 0.15
        best = None
        for a, b in zip(words, words[1:]):
            gap_from, gap_to = max(a['end'], lo) + rule['clear_s'], min(b['start'], hi) - rule['clear_s']
            if gap_to - gap_from >= rule['min_gap_s'] and (best is None or gap_to - gap_from > best[1] - best[0]):
                best = (gap_from, gap_to)
        if best is None:
            raise Refused(f"segment {i}: the voiced line has no room to sit on: span {span_key(n)} beside it has no pause of {rule['min_gap_s']} s "
                          f"between its words (kept {rule['clear_s']} s clear of them) to take its room from; give room_bed.min_gap_s a smaller number or "
                          f"leave the line without a bed with room_bed: null")
        start, dur = at_start[i]
        a, b = round(best[0] - first, 3), round(best[1] - first, 3)
        fades = au['edge_fade_s']
        out.append(room_placement(here, level, a, b, start, dur, fades['head'], fades['tail'],
                                  f'room under voiced line {i}, from {span_key(n)}'))
    return out


def room_placement(source, level, a, b, start, dur, head, tail, name, curve='tri', gain_db=None):
    # The fades apply after the source loop: the placement's own trim is only one sample of room.
    size = round((b - a) * 48000)
    fade_in = f',afade=t=in:d={head}:curve={curve}' if head else ''
    fade_out = f',afade=t=out:st={round(max(0.0, dur - tail), 4)}:d={tail}:curve={curve}' if tail else ''
    gain = f'volume={gain_db}dB,' if gain_db is not None else ''
    return {'artifact': source['artifact'], 'start': round(start, 4), 'in': a, 'out': b, 'name': name,
            **({'level': {**level, 'like': {'in': source['in'], 'out': source['out']}}} if gain_db is None else {}),
            'audio_filters': f'{gain}aloop=loop=-1:size={size},atrim=0:{round(dur, 4)},asetpts=PTS-STARTPTS{fade_in}{fade_out}'}


def room_sample(p, seg, src, placement, first, rules):
    """Find a level-checked, word-free stretch inside the recording's placed span, on its source clock."""
    spec = rules['audio']['room_bed']
    window = (placement['in'] + first, placement['out'] + first)
    sound = p.span_sound(seg, rules, src)
    offset, levels, step = sound['a'], sound['l10'], sound['s10']
    words = sorted(edged_words(p, seg, rules, {seg['clip']: src}, 'breath'), key=lambda w: w['start'])
    spoken = [(w['start'], w['end']) for w in words]
    line, _ = room_and_quiet.room_line(levels, step, spoken, offset=offset)
    gaps, at = [], window[0]
    clear = spec['clear_s']
    for a, b in spoken:
        if b + clear <= at:
            continue
        if a - clear >= window[1]:
            break
        gaps.append((at, a - clear))
        at = max(at, b + clear)
    gaps.append((at, window[1]))
    quiet = room_and_quiet.quiet_runs(levels, step, line, spec['min_gap_s'], offset=offset)
    candidates = []
    for start, duration in quiet:
        for lo, hi in gaps:
            a, b = max(start, lo), min(start + duration, hi)
            if b - a < spec['min_gap_s']:
                continue
            measured = sorted(db for i, db in enumerate(levels) if a <= offset + (i + 0.5) * step < b)
            # A stretch whose middle frame is at the meter's digital silence floor carries no room.
            if measured and measured[len(measured) // 2] > -120:
                candidates.append((a, b))
    best = max(candidates, key=lambda ab: ab[1] - ab[0], default=None)
    return None if best is None else (round(float(best[0] - first), 3), round(float(best[1] - first), 3))


ROOM_SCAN_S = 8.0  # how far before a recording's first saved word and after its last the donor search listens


def found_room_donor(p, lay, spec, rules):
    """The room a cut's pauses and silent stretches are filled with when the request names none: a stretch of at least 0.3 s
    (min_gap_s if longer) of steady, audible, word-free room on one of the recordings in the edit, found where a recording is
    quiet of speech: before its first saved word, after its last, and in its pauses between words (never a stretch near a saved
    word). The one whose room is nearest the spans' own room tone is taken, and it must pass the same test as a named donor
    (selected_room_donor). Refused, naming what was looked at, when no recording in the edit has such a stretch. Why (Dec 3
    2026, a rotation cut): no span of the edit had a quiet stretch inside its placed words, the breath pauses the cutter lays were
    digital silence, and the room-join check read a 60 dB step at every one of them."""
    win, clear, found, looked = max(spec['min_gap_s'], 0.3), spec['clear_s'], [], []
    tones = []
    for seg in lay['segs']:
        if seg.get('clip') in lay['srcs']:
            snd = p.span_sound(seg, rules, lay['srcs'][seg['clip']])
            spoken = [(w['start'], w['end']) for w in edged_words(p, seg, rules, lay['srcs'], 'breath')]
            tones.append(room_and_quiet.room_line(snd['l10'], snd['s10'], spoken, offset=snd['a'])[1]['room_tone_db'])
    target = sorted(tones)[len(tones) // 2] if tones else None
    for clip, src in lay['srcs'].items():
        try:
            words = sorted(p.clip_words(clip), key=lambda w: w['start'])
        except (OSError, ValueError, KeyError, Refused):
            continue  # no saved words: nothing says where it is speech-free, so it is not looked at
        if not words:
            continue
        lo, hi = words[0]['start'], words[-1]['end']
        regions = [(max(0.0, lo - ROOM_SCAN_S), lo), (hi, hi + ROOM_SCAN_S)]
        regions += [(a['end'], b['start']) for a, b in zip(words, words[1:]) if b['start'] - a['end'] >= win + 2 * clear]
        for a0, b0 in regions:
            a0, b0 = a0 + clear, b0 - clear
            if b0 - a0 < win:
                continue
            looked.append(f'{clip} {a0:.1f}-{b0:.1f}')
            with tempfile.TemporaryDirectory() as tmp:
                wav = Path(tmp) / 'scan.wav'
                try:
                    url = streams.exact_sound(src, a0, b0)
                    reply = subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-ss', str(a0), '-t', str(round(b0 - a0, 3)),
                                            '-i', url, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', str(wav)], capture_output=True, text=True)
                    levels, step = wordtime.levels_of(str(wav), 0.01) if reply.returncode == 0 and wav.is_file() else ([], 0.01)
                except (OSError, ValueError, Refused):
                    levels, step = [], 0.01
            n = int(round(win / step))
            for i in range(0, len(levels) - n + 1, 10):
                t = a0 + i * step
                if any(w['start'] < t + win + clear and w['end'] > t - clear for w in words):
                    continue
                seg = levels[i:i + n]
                line, tone = room_and_quiet.room_line(seg, step, [], percentile_without_words=50)
                if tone['room_tone_db'] > -120 and max(seg) < line:
                    found.append((abs(tone['room_tone_db'] - target) if target is not None else 0.0, clip, round(t, 3), round(t + win, 3)))
    found.sort()
    for _, clip, a, b in found[:6]:
        try:
            return selected_room_donor(p, lay, {**spec, 'donor': {'clip': clip, 'from': a, 'to': b}})
        except Refused:
            continue
    raise Refused(f'{p.slug}: no recording in the edit has {win} s of steady, audible room clear of its words (looked at '
                  f'{", ".join(looked) or "nothing"}); name one with audio.room_bed.donor {{clip, from, to}}')


def selected_room_donor(p, lay, spec, rules=None):
    """Read only an editor's named source interval, or (none named) the one found_room_donor finds. It must be separated from saved
    words and have steady, audible room."""
    if 'donor' not in spec:
        return found_room_donor(p, lay, spec, rules)
    donor = spec['donor']
    if not isinstance(donor, dict) or set(donor) != {'clip', 'from', 'to'}:
        raise Refused(f'{p.slug}: audio.room_bed.donor needs clip, from and to')
    clip, start, end = (donor[key] for key in ('clip', 'from', 'to'))
    if not isinstance(clip, str) or clip not in lay['srcs']:
        raise Refused(f'{p.slug}: audio.room_bed.donor must name a source in the edit')
    if (not all(type(t) in (int, float) and math.isfinite(t) for t in (start, end)) or
            start < 0 or end - start < spec['min_gap_s']):
        raise Refused(f'{p.slug}: audio.room_bed.donor needs a positive source interval at least {spec["min_gap_s"]} s long')
    start, end = round(start, 3), round(end, 3)
    clear = spec['clear_s']
    if any(w['start'] < end + clear and w['end'] > start - clear for w in p.clip_words(clip)):
        raise Refused(f'{p.slug}: audio.room_bed.donor {clip} {start}–{end} overlaps a saved word or its guard')
    url = streams.exact_sound(lay['srcs'][clip], start, end)
    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / 'room.wav'
        reply = subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-ss', str(start), '-t', str(round(end - start, 3)),
                                '-i', url, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', str(wav)],
                               capture_output=True, text=True)
        if reply.returncode or not wav.is_file():
            raise Refused(f'{p.slug}: audio.room_bed.donor {clip} could not be read: {reply.stderr.strip()[-250:]}')
        levels, step = wordtime.levels_of(str(wav), 0.01)
    if not levels or len(levels) * step < end - start - step:
        raise Refused(f'{p.slug}: audio.room_bed.donor {clip} ends before {end} s')
    line, tone = room_and_quiet.room_line(levels, step, [], percentile_without_words=50)
    if tone['room_tone_db'] <= -120 or max(levels) >= line:
        raise Refused(f'{p.slug}: audio.room_bed.donor {clip} {start}–{end} does not contain steady, audible room')
    return {'artifact': url, 'identity': p.source(clip), 'clip': clip, 'from': start, 'to': end,
            'source_room_db': tone['room_tone_db']}


def bridge_room(p, lay, heard_from, spans, at_start, rules):
    """Continue the recorded room where the edit has no recorded speech bed, with the existing narration mix.

    Preserve the moving clip's own sound mode and each voice placement. A card owns its own bed, including a silent card. Where
    one recording ends or starts, overlap the bed with that recording's own equal-power fade. A gap between two rooms fades from
    one to the other; a more distant donor is tried only when a neighbouring recording has no room clear of its words.
    """
    if not at_start:
        return []
    edges = rules['audio']['edge_fade_s']
    end = max(start + duration for start, duration in at_start.values())
    records = sorted((max(0, x['start']), max(0, x['start']) + x['out'] - x['in'],
                      x['fade_in'], x['fade_out'], i) for i, x in spans.items())
    cards = [(start, start + duration, 0, 0, None) for i, (start, duration) in at_start.items() if lay['piece'][i] == 'card']
    # a re-voiced span's sound is a made voice: silent between its words and at its edges (digital silence), as a voiced line's is, so
    # it is no cover for the room, which runs under it (Dec 3 2026, a rotation cut: the side after the join into a re-voiced span
    # read digital silence, a 59.5 dB step on the room-join check)
    coverage = sorted([r for r in records if not spans[r[-1]].get('converted_voice')] + cards, key=lambda item: item[0])
    spec = rules['audio']['room_bed']
    room, samples, donor = [], {}, None
    levels = room_levels(p, lay, spans, rules)  # {span: its room at piece gain}, and the cut's room each recording is brought to

    def nearest(at, preferred):
        order = sorted(records, key=lambda record: (record[-1] != preferred, min(abs(at - record[0]), abs(at - record[1]))))
        for _, _, _, _, i in order:
            if i not in samples:
                seg = lay['segs'][i]
                samples[i] = room_sample(p, seg, lay['srcs'][seg['clip']], spans[i], heard_from[i][1], rules)
            if samples[i] is not None:
                return i, False
        if order:  # the edit's own recordings hold no clear room of their own: a donor, named or found (selected_room_donor)
            return order[0][-1], True
        raise Refused(f'{p.slug}: no audible, word-free recorded room is available for the gap at {at:.3f} s')

    def place(sample, a, b, head, tail, lift_db=None):
        nonlocal donor
        i, selected = sample
        span = lay['segs'][i]
        source = spans[i]
        duration = b - a
        level = source['level']
        gain = None
        if selected or lift_db is not None:
            if donor is None:
                donor = selected_room_donor(p, lay, spec, rules)
            source = donor
            start_in, end_in = donor['from'], donor['to']
            # Compare like measurements from the donor and neighboring recording. Dial the loop to the neighbor's room at
            # its speech gain; copying that gain to a raw sample with a different source floor would leave the step in place.
            src = lay['srcs'][span['clip']]
            sound = p.span_sound(span, rules, src)
            words = edged_words(p, span, rules, lay['srcs'], 'breath')
            _, detail = room_and_quiet.room_line(sound['l10'], sound['s10'], [(w['start'], w['end']) for w in words], sound['a'])
            target = rules['audio'].get('room_floor_db')
            if target is None:
                target = round(detail['room_tone_db'] + sound['gain'], 3)
            if levels['cut'] is not None:
                target = levels['cut']  # every bed is at the cut's room, so the rooms of different recordings meet at it
            if lift_db is not None:
                target = lift_db  # the room this bed adds under a span whose own is quieter than the cut's
            lo, hi = level['gain_db']
            gain = round(min(hi, max(lo, target - donor['source_room_db'])), 3)
            # the bed as the room-join check will read it: this gain on the donor's room, its median level over 10 ms frames; the gain is
            # trimmed by what the read misses the target by, so the cutter and the check have one definition of the bed's level
            read = bed_read_db(donor, start_in, end_in, gain)
            if read is not None:
                gain = round(min(hi, max(lo, gain + target - read)), 3)
            ambient = {'identity': donor['identity'], 'in': start_in, 'out': end_in}
            named_source = donor['clip']
        else:
            start_in, end_in = samples[i]
            named_source = span_key(span)
            ambient = None
            if recording := source.get('recording'):
                source_at = recording['in'] + start_in - source['in']
                ambient = {'identity': recording['identity'], 'in': round(source_at, 3), 'out': round(source_at + end_in - start_in, 3)}
        bed = room_placement(source, level, start_in, end_in, a, duration,
                             round(min(head, duration / 2), 4), round(min(tail, duration / 2), 4),
                             f'room bridge at {a:.3f} s, from {named_source}', curve='qsin', gain_db=gain)
        if ambient:
            bed['ambient_from'] = ambient
        room.append(bed)

    # a recorded span whose own room is quieter than the cut's gets a bed under it that brings it up by the difference, never more
    # than the cap, so a join between two recordings has the same room on both sides
    for start, stop, fade_in, fade_out, i in records:
        lift = levels['lift'].get(i)
        if lift is not None and not spans[i].get('converted_voice'):
            place((i, True), max(0, start), stop, fade_in, fade_out, lift_db=lift)
    previous = (0, 0, 0, 0, None)
    for upcoming in coverage + [(end, end, 0, 0, None)]:
        left, right = previous[1], upcoming[0]
        if right - left >= 0.001:  # The narration graph places its audio to the nearest millisecond.
            head = previous[3] if left else edges['head']
            tail = upcoming[2] if right < end else edges['tail']
            a, b = max(0, left - previous[3]), min(end, right + upcoming[2])
            outgoing = nearest(left, previous[-1])
            incoming = nearest(right, upcoming[-1])
            if outgoing == incoming:
                place(outgoing, a, b, head, tail)
            else:
                middle = (left + right) / 2
                fade = min(edges['head'], edges['tail'], right - left)
                place(outgoing, a, middle + fade / 2, head, fade)
                place(incoming, middle - fade / 2, b, fade, tail)
        if upcoming[1] > previous[1]:
            previous = upcoming
    return room


def bed_read_db(donor, start_in, end_in, gain_db):
    """the level (dB, the median of its 10 ms frames) of the donor's room stretch at gain_db, read the way the room-join check reads a
    quiet stretch; None when it could not be read"""
    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / 'bed.wav'
        reply = subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-ss', str(start_in), '-t', str(round(min(0.6, end_in - start_in), 3)),
                                '-i', donor['artifact'], '-vn', '-ac', '1', '-ar', '16000', '-af', f'volume={gain_db}dB', '-c:a', 'pcm_s16le', str(wav)],
                               capture_output=True, text=True)
        if reply.returncode or not wav.is_file():
            return None
        levels, _ = wordtime.levels_of(str(wav), 0.01)
    return sorted(levels)[len(levels) // 2] if levels else None


def room_levels(p, lay, spans, rules):
    """{'cut': the room level (dB at piece gain) every bed is laid at, 'lift': {span: the dB of room a bed adds under it}} from the
    rooms of the recorded spans the cut plays (room_and_quiet.room_line outside their words, at piece gain). The cut's room is the
    loudest span's room, brought no further than audio.room_bed.level.cap_db above the quietest span's, so a recording quieter
    than the cut's is lifted by a bed to it (or by the cap) and a join between two recordings has about the same room on both
    sides. {'cut': None, 'lift': {}} when audio.room_bed.level is off or fewer than two recordings have a measurable room."""
    spec = (rules['audio']['room_bed'] or {}).get('level')
    if not spec:
        return {'cut': None, 'lift': {}}
    own = {}
    for i, x in spans.items():
        seg = lay['segs'][i]
        if x.get('converted_voice') or seg.get('clip') not in lay['srcs']:
            continue
        snd = p.span_sound(seg, rules, lay['srcs'][seg['clip']])
        spoken = [(w['start'], w['end']) for w in edged_words(p, seg, rules, lay['srcs'], 'breath')]
        tone = room_and_quiet.room_line(snd['l10'], snd['s10'], spoken, offset=snd['a'])[1]['room_tone_db']
        if tone > -120:
            own[i] = tone + snd['gain']
    if len(own) < 2:
        return {'cut': None, 'lift': {}}
    cut_room = min(max(own.values()), min(own.values()) + spec['cap_db'])
    lift = {}
    for i, level in own.items():
        gap = cut_room - level
        if gap >= spec['tolerance_db']:
            added = 10 * math.log10(10 ** (cut_room / 10) - 10 ** (level / 10))
            lift[i] = round(added, 3)
    return {'cut': round(cut_room, 3), 'lift': lift}


def wordless_level(level, au):
    """the level of a span with no words in it (a swing, a room): not brought to the piece's loudness, which a room would need tens
    of dB for, but its own room brought to audio.room_floor_db (the piece's room level, from the person's rows) when that is given,
    so the room is continuous across the join; it is never refused for gain."""
    out = {'lufs': level['lufs'], 'gain_db': level['gain_db'], 'wordless': True}
    if au.get('room_floor_db') is not None:
        out['room_floor_db'] = au['room_floor_db']
    return out


def limiter_of(au):
    """the limiter every heard line and span goes through after its level. alimiter's own auto-level (its default) lifts the output
    back up by 1/limit after limiting (limit 0.79 raised a span 2.04 dB, measured Dec 2 2026, and let its peaks back to 0 dBFS), so a
    limit is a ceiling only with level=false; audio.limiter_level true brings the auto-level back."""
    return f"alimiter=limit={au['limit']}:level={'true' if au.get('limiter_level') else 'false'}"


def level_of(au):
    """the level every heard line and span is brought to before the mix: piece_lufs, by gain only (held to piece_gain_db and, when
    floor_db is given, to what keeps its quiet between the words under floor_db), and refused by name when the held gain leaves it
    further than tolerance_lu from piece_lufs. The master's loudnorm then only trims."""
    level = {'lufs': au['piece_lufs'], 'gain_db': au['piece_gain_db']}
    for key in ('tolerance_lu', 'floor_db'):
        if au.get(key) is not None:
            level[key] = au[key]
    return level


def own_sound(lay, i, start, dur, line_s, au):
    """the placements of a moving clip's own sound under a voiced line over it, as its over_moving rule says: under (its gain_db while
    the line is heard, full after it), duck (sidechain-compressed by everything else heard, with the rule's duck settings) or replace
    (none). A clip with no sound has none. Over several spans, each span's sound is placed at its own start; a span's own_sound
    (a mode) stands in for the rule's mode on that span alone."""
    rule, out, at = lay['moving'][i]['own_sound'], [], 0.0
    spans = spans_of(lay['over'][i])
    for o, secs in zip(spans, span_seconds(spans, dur)):
        mode = o.get('own_sound', rule['mode'])
        if mode not in OWN_SOUND or (mode == 'under' and not isinstance(rule.get('gain_db'), (int, float))):
            raise Refused(f"segment {i}: own_sound {mode!r} on a span over {o['clip']} is not one the cutter makes ({', '.join(OWN_SOUND)})")
        if mode != 'replace' and o['clip'] in lay['audible']:
            base = {'artifact': str(lay['srcs'][o['clip']]), 'start': round(start + at, 4), 'in': round(o['from'], 3),
                    'out': round(o['from'] + secs, 3), 'fade_in': au['edge_fade_s']['head'], 'fade_out': au['edge_fade_s']['tail']}
            if mode == 'duck':
                out.append({**base, 'duck': rule.get('duck') or True})
            else:
                gain = 10 ** (rule['gain_db'] / 20)
                out.append({**base, 'audio_filters': f"volume=volume={gain:.4f}:enable='between(t,0,{max(0.0, line_s - at):.3f})'"})
        at += secs
    return out


def graphics_calls(p, g, reader, lay, segs, piece, srcs, sound_only, edge, seg_chain, chain, stills, grades, fr, rules, work, took):
    """({span: its side block's place}, {span: its plan graphics' (events, end)}) for every recorded span. Each call reads only its own
    span (a face read over its frames, a plan graphic measured by the renderer), so they run GRAPHICS_CALLS_AT_ONCE at once instead of
    one after another (a 90 s cut of 24 spans spent 132 s here, 14 face reads in a row); each call's seconds go to took.json as
    graphics_layout_calls, so the slow one is measured, not guessed. A refusal of any call is raised as it was."""
    calls = []

    def timed(kind, i, f, *args):
        started = time.monotonic()
        try:
            return f(*args)
        finally:
            calls.append({'call': kind, 'span': i, 'seconds': round(time.monotonic() - started, 2)})
    side, own = {}, {}
    with ThreadPoolExecutor(max_workers=GRAPHICS_CALLS_AT_ONCE) as pool:
        for i, s in enumerate(segs):
            if piece[i] != 'clip':
                continue
            a, dur = max(0.0, s['from'] - edge[i][2]), lay['frames'][i] * fr
            src, look = srcs[s['clip']], seg_chain.get(i, chain[s['clip']])
            recreated = p.recreated(s, grades)
            if s['clip'] in sound_only:
                side[i] = pool.submit(timed, 'away_left', i, faces.away_left, reader, stills[i], rules)
            elif s.get('label') or g.tagged(recreated):
                side[i] = pool.submit(timed, 'place_recorded', i, g.place_recorded, src, look, a, dur, s.get('label'), recreated, work, f'{i:02d}')
            own[i] = pool.submit(timed, 'plan_graphics', i, g.plan_graphics, s, a, src, look, s['clip'] in sound_only, work, f'{i:02d}')
        try:
            side, own = {i: f.result() for i, f in side.items()}, {i: f.result() for i, f in own.items()}
        finally:
            took.also('graphics_layout_calls', sorted(calls, key=lambda c: -c['seconds']))
    return side, own


# Every program a build runs (ffmpeg, ffprobe, the face reader, the overlay renderer, the shot matcher, a keep) is timed where all of
# them start, subprocess.run, while a Took is measuring; a render-an-edit run adds the steps it timed itself (its workdir's
# stages.jsonl, written by video-compose). Took gives each stage its calls.
_run = subprocess.run
_calls = []
_measuring = [0]


def _program(argv):
    """the name a call is counted under: the script an interpreter runs, else the program"""
    words = [str(a) for a in argv] if isinstance(argv, (list, tuple)) else [str(argv)]
    script = next((w for w in words[1:3] if w.endswith(('.py', '.mjs', '.js', '.sh'))), None)
    return Path(script or words[0]).name


def _what(argv):
    """the last argument naming a file or address, cut to its last two parts"""
    words = [str(a) for a in argv] if isinstance(argv, (list, tuple)) else []
    named = next((w for w in reversed(words) if '/' in w and len(w) < 400 and '://' not in w and '?' not in w), '')
    return '/'.join(named.rstrip('/').split('/')[-2:])


def _timed_run(*args, **kw):
    if not _measuring[0]:
        return _run(*args, **kw)
    argv = args[0] if args else kw.get('args')
    started = time.time()
    try:
        return _run(*args, **kw)
    finally:
        ended = time.time()
        _calls.append({'program': _program(argv), 'what': _what(argv), 'start': started, 'end': ended})
        words = [str(a) for a in argv] if isinstance(argv, (list, tuple)) else []
        # a program that times its own steps (video-compose, match-shots) writes them to stages.jsonl in the folder it is given
        for steps in {Path(w) / 'stages.jsonl' for w in words[1:] if w.startswith('/') and len(w) < 400 and '\n' not in w}:
            try:
                if not steps.is_file():
                    continue
                for line in steps.read_text().splitlines():
                    step = json.loads(line)
                    if step.get('start', 0) >= started - 1:
                        _calls.append({'program': 'inside:' + _program(argv), 'what': str(step.get('stage', '')),
                                       'start': float(step['start']), 'end': float(step['start']) + float(step['seconds'])})
            except (OSError, ValueError, KeyError, TypeError):
                pass


subprocess.run = _timed_run


def calls_of(calls, start, end):
    """where a stage's seconds went: its programs' calls (by program: count and seconds; the 8 slowest), the seconds no program
    ran (outside_calls_s: Python's own work or a wait), and the edit render's own steps by kind (inside)"""
    own = [c for c in calls if start <= c['start'] < end and not c['program'].startswith('inside:')]
    inside = [c for c in calls if start <= c['start'] < end and c['program'].startswith('inside:')]
    covered, reach = 0.0, start
    for c in sorted(own, key=lambda c: c['start']):
        a, b = max(c['start'], reach), min(c['end'], end)
        if b > a:
            covered += b - a
            reach = b
    by = {}
    for c in own:
        k = by.setdefault(c['program'], {'count': 0, 'seconds': 0.0})
        k['count'] += 1
        k['seconds'] = round(k['seconds'] + c['end'] - c['start'], 2)
    kinds = {}
    for c in inside:
        k = kinds.setdefault(re.sub(r'\s+\S*\d\S*$', '', c['what']) or c['what'], {'count': 0, 'seconds': 0.0})
        k['count'] += 1
        k['seconds'] = round(k['seconds'] + c['end'] - c['start'], 2)
    slow = sorted(own + inside, key=lambda c: c['start'] - c['end'])[:8]
    return {'count': len(own), 'outside_calls_s': round(max(0.0, end - start - covered), 2), 'by_program': by,
            **({'inside': kinds} if kinds else {}),
            'slowest': [{'program': c['program'], 'what': c['what'], 'at_s': round(c['start'] - start, 2), 'seconds': round(c['end'] - c['start'], 2)}
                        for c in slow]}


class Took:
    """seconds each stage of a build took, in order (result took_s, and work/took.json as each stage ends, so a refused build still
    says where its time went), so the slow stage is measured, not guessed; with calls, where each stage's seconds went (calls_of),
    and every call in work/calls.jsonl"""

    def __init__(self):
        self.seconds, self.t, self.file, self.more = {}, time.monotonic(), None, {}
        self.wall, self.calls = time.time(), {}
        self.started_wall = self.wall
        _measuring[0] = 1
        self.first = len(_calls)

    def __call__(self, stage):
        now, wall = time.monotonic(), time.time()
        self.seconds[stage] = round(now - self.t, 2)
        self.calls[stage] = calls_of(_calls[self.first:], self.wall, wall)
        self.t, self.wall = now, wall
        self.write()

    def also(self, key, value):
        """a record beside the stage seconds in took.json (keep_files: each kept file's start, end, bytes and MB/s)"""
        self.more[key] = value
        self.write()

    def write(self):
        if self.file:
            self.file.write_text(json.dumps({**self.seconds, **self.more, 'calls': self.calls}))
            with open(self.file.with_name('calls.jsonl'), 'w') as f:
                for c in _calls[self.first:]:
                    f.write(json.dumps({**c, 'start': round(c['start'] - self.started_wall, 3), 'end': round(c['end'] - self.started_wall, 3)}) + '\n')


def cut_spec(req, p, final, dur, specs, said, asked, work, renderer, oid, aspects):
    """the whole cut as one spec: every graphics event moved to the cut's seconds and its id prefixed by its segment's, every spoken
    word in the cut's seconds (words.json), the voiced lines' words (voice-words.json) and the segments' notes merged by the
    renderer's rules. Written to folders.specs/<slug>.json when the request names that folder, and rendered from with id oid."""
    words, voice = work / 'words.json', work / 'voice-words.json'
    words.write_text(json.dumps({'source': str(final), 'timing': 'word', 'words': said}, indent=1))
    voice.write_text(json.dumps({'source': str(final), 'timing': 'word', 'words': asked}, indent=1))
    events = [e for at, sid, ev, _ in specs for e in renderer.prefixed(ev, at, sid)]
    # every element says why it is on screen (R12): the device's or the plan line's reason rode onto the event; one with none is refused here
    # a leave removes an event: it is there for the reason the event it removes is
    reasons = {e.get('id'): e['why'] for e in events if isinstance(e, dict) and e.get('why') and e.get('id')}
    events = [dict(e, why=next((reasons[t] for t in e.get('targets') or [] if t in reasons), None)) if isinstance(e, dict) and e.get('type') == 'leave'
              and not e.get('why') and any(t in reasons for t in e.get('targets') or []) else e for e in events]
    bare = [f"{e.get('id')} ({e.get('type')}: {str(e.get('text', ''))[:40]!r})" for e in events if isinstance(e, dict) and not str(e.get('why') or '').strip()]
    if bare:
        raise Refused(f"{p.slug}: {len(bare)} overlay event(s) carry no why: {', '.join(bare[:6])}{' ...' if len(bare) > 6 else ''}; "
                      'give the device (its event template, or the device itself) or the plan line a why')
    refs = req.get('refs') or {}
    values = {'cut': ref(final, refs.get('cut_relative_to')), 'plan': ref(p.file, refs.get('plan_relative_to')), 'duration': round(dur, 3),
              'overlay_file': str(renderer.render_out(work / 'gfx', oid) / renderer.row['outputs']['overlay']),
              'aspects': [a[0] for a in aspects], 'voice_words': str(voice) if asked else None, 'spoken_words': str(words), 'events': events}
    notes = renderer.merge_notes([sp for _, _, _, sp in specs], p.slug)
    # the written spec says of each event whether it follows the spoken words: graphics marks every event it makes from the words as
    # they are said (graphics.spoken: running captions, a voiced line's words); an event it did not mark is read text unless it carries
    # word times. A caption that follows speech is measured by its sync with it, text read without hearing it (a pill, a card, a
    # label) by how long it stays up. The renderer is given the events without the mark.
    facts = [e if not isinstance(e, dict) or 'follows_speech' in e else dict(e, follows_speech=bool(e.get('times'))) for e in events]
    drawn = [{k: v for k, v in e.items() if k != 'follows_speech'} if isinstance(e, dict) else e for e in events]
    spec = merged(renderer.spec('cut', {**values, 'events': facts, 'id': p.slug}), notes)
    for_render = merged(renderer.spec('cut', {**values, 'events': drawn, 'id': oid}), notes)
    specs_folder = (req.get('folders') or {}).get('specs')
    if specs_folder:
        out = Path(specs_folder) / f'{p.slug}.json'
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(spec, indent=1))
        file = out
    else:
        file = renderer.spec_file(work / 'gfx', oid)
    return {'file': str(file), 'spec': spec, 'for_render': for_render}



def slides(req, p):
    """each slide drawn by the renderer as one PNG at the plan's one aspect, and all of them in order as one PDF; both made in the
    work folder and moved to the folder the person sees only when every page is there"""
    aspects = aspects_of(p.plan, req['pieces'])
    if len(aspects) != 1:
        raise Refused(f"{p.slug}: slides are drawn at one aspect; the plan names {', '.join(a[0] for a in aspects) or 'none'}")
    rules = rules_of(req, aspects[0][1:])
    renderer = graphics.Renderer(req.get('overlay_renderer'), rules)
    g = graphics.Graphics(req['devices'], renderer, None, rules)
    work, seen = folders_of(req, p)
    gfx, made = work / 'gfx', work / 'slides'
    for d in (gfx, made):
        if d.exists():
            shutil.rmtree(d)
    made.mkdir(parents=True)
    pngs = []
    for ident, spec in g.slide_specs(p.plan, p.rows, aspects[0]):
        png = made / f'slide-{len(pngs) + 1:02d}.png'
        stills = sorted(renderer.render(gfx, spec, ident, stills=[0]).glob("*.png"))
        if len(stills) != 1:
            raise Refused(f'{p.slug}: the renderer drew {len(stills)} pictures for one slide')
        shutil.copyfile(stills[0], png)
        pngs.append(png)
    pages = [Image.open(x).convert('RGB') for x in pngs]
    if any(x.size != (aspects[0][1], aspects[0][2]) for x in pages):
        raise Refused(f'{p.slug}: a slide is not {aspects[0][0]}; nothing moved to {seen}')
    pdf = work / f'{p.slug}.pdf'
    pages[0].save(pdf, save_all=True, append_images=pages[1:], resolution=72, quality=95)
    out = seen / p.slug
    if out.exists():
        shutil.rmtree(out)
    seen.mkdir(parents=True, exist_ok=True)
    shutil.move(str(made), str(out))
    shutil.move(str(pdf), str(seen / f'{p.slug}.pdf'))
    return {'slug': p.slug, 'pdf': str(seen / f'{p.slug}.pdf'), 'slides': [str(out / x.name) for x in pngs], 'aspect': aspects[0][0]}
