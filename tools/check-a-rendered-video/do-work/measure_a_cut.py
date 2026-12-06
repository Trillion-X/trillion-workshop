#!/usr/bin/env python3
"""Measure a made cut against the format's limits: one deterministic program. Every check is a number read from the cut (or from the
files the cutter wrote beside it), compared with a limit from the person's rows, and answered pass or fail with the number and the limit.
No AI turn: judgment checks (rights, a claim against its result, writing rules) stay with a reader.

usage: measure_a_cut.py --request REQUEST.json      (or the request as one JSON object on stdin)
       measure_a_cut.py --request REQUEST.json --checker-report OUT.json    also writes the result as a checker report for a gate
       measure_a_cut.py pins --request REQUEST.json    prints {check id: pin} as one JSON line, measuring nothing (see check_pins)

The request:
  cut          the made video: a path, an http(s) URL, or a Files identity 1f:<64 hex> (read as byte ranges through the Workshop tool
               live-namespace's files-stream.mjs beside this tool, or the request's files_stream {"argv": [...], "options": {...},
               "env": {...}}: env names the stream's program, e.g. FILES_PROGRAM, never a key; its vault reader is the computer's run-sql
               settings' held_value_reader)
  timeline     the cutter's timeline.json: a path, a list [{seg, kind, text, start, dur}], or an object with segments and optional
               audio_segments. Both lists use cut-time seconds. Only breath_s uses audio_segments; picture checks and script
               coverage keep segments. Without audio_segments, breath_s retains the existing segment behavior.
               Optional caption_stream_projections binds each position-only caption view to pinned projection/progression files
               (projection, projection_sha256, progression, progression_sha256), spec_sha256, cut_identity, cut_sha256 and cut_frames.
               Relative evidence paths are resolved against the timeline file, so the same checked input survives a fresh checkout.
               Only caption_sync uses a source stream after exact fragment, every-frame state and measured progression checks;
               raw display events remain authoritative for every other measure. Missing or inconsistent proof cannot pass.
  spec         the overlay spec the cutter wrote (a path or the object): {events: [{type, id, at, out, pos, height, bottom, times, group}]}
  word_timer   {model?, sound_floor_db?, python?}: the cut is always word-timed here, by the Workshop tool audio-transcription's
               wordtime.py (model default auto: the hearing road chooses), each word's start and end set from the cut's own sound at
               sound_floor_db (a number or {"row": ...}, the row's silence threshold; default the timer's -45 dBFS); words that
               start past the cut's own end less 0.05 s are dropped (Whisper writes words into trailing silence). python names
               the interpreter that runs it (default the audio-transcription tool's own environment, the hearing road, about 3 s
               warm for a cut; this computer's running interpreter only when that environment is not made here); the result's
               word_timer says which engine ran and how long. A word file
               handed in is refused: one held invented words (a phrase repeated four times) and judged the cut by them
  script       the words the cut must say, a list of lines or one text, used only when no timeline is given: with a timeline
               the words are its spoken beats' texts in order (a segment with "spoken": false is left out), never a plan's
               on-screen words (8 of 21 differences on one cut were a pill's words compared as speech)
  spoken_forms pairs counted as the same word in the word diff ({"going to": "gonna"}); either way round, since both the script
               and the words heard are rewritten the same way
  rows         the person's rows the limits come from, by any name ({"loudness": {...}, "breath": {...}, "zone": {...}})
  checks       [{id, measure, <relation>: limit, ...the measure's own fields}]: the format's measurable checks, as DATA
               relation: at_least, at_most, equals, one_of, or within [target, tolerance];
               a limit (or any field) may be {"row": "loudness.true_peak_max_db"}: read from rows, so a number has one home
               (a number a row keeps as text, "0.3", is read as the number); a check whose limit is null is not run, "no
               limit set". Each check's fields are read at load against the fields its measure reads (FIELDS, one name each):
               a field it does not read, a field it needs, or a row the rows lack makes that check not run, named

Measures (the field each reads):
  loudness_lufs        integrated loudness (ffmpeg ebur128)
  true_peak_db         true peak in dBTP (ebur128 peak=true)
  loudness_range_lu    loudness range
  longest_silence_s    the longest run under below_db (silencedetect, runs of at least min_s, default 0.1; a silence running to
                       the end counts to the end); value is 0 when there is none
  breath_s             the shortest breath at a join of timeline segments (every join listed). by "sound" (default): the longest
                       run of the cut's sound under its own room tone (runs of at least min_s, default 0.01 s) that holds the
                       join, else the longest within reach_s (default 0.25 s) of it, 0 when the sound never falls under it there.
                       The room tone is read from the cut, never a row's fixed silence line (at -50 dBFS a room counted as sound
                       and a 0.341 s pause read 0.025 s): the cut's 10 ms levels outside the words heard, at room_tone.percentile
                       (default 50, the room's middle) plus room_tone.margin_db (default 6); with no words heard,
                       percentile_without_words (default 10) of every level. The levels are averaged over smooth_s (default
                       0.05 s) first, so a room's flicker does not split a pause. A below_db on a breath check is refused. by "words": the fallback, labelled so in
                       detail.by: the pause between the last word of one segment and the first of the next, from the timer's edges
  room_join            the biggest drop or rise in the room's own level across a join of timeline segments: at each join, the middle
                       (median) level of the cut's quiet frames (under its room tone plus margin, as breath_s reads it) in the reach_s
                       (default 0.5 s) before the join against the same after it; value is the largest difference in dB over the joins
                       measured (a join with fewer than min_quiet_s, default 0.05, of quiet on a side is listed, not measured)
  longest_pause_s      the longest stretch without a word: the lead-in, each pause between words, and the tail; detail.at is
                       where the longest is
  (every failed check carries where: [{what, start_s, end_s}], the places its measure found, else the whole cut)
  words_vs_script      with cut_words (the edit's own words): the script words the edit does not say, the edit's words with no sound
                       under them in the cut, and each line-end tic it keeps (tics: the row's phrases), counted, with their
                       times; no model hears the cut. Without cut_words: word edit distance between the script and the words heard (lists missing and extra words), both rewritten
                       by spoken_forms first (gonna = going to), then every number as digits on both sides (one = 1, first
                       = 1st = 1, twenty twenty six = two thousand twenty six = 2026, three point five = 3.5); detail.at holds each difference's time; per_word: true compares the distance divided by the script's word
                       count. The words are heard by the word timer's model (default auto, the model the
                       source recordings are timed with), named in detail.model
  overlay_seconds      the shortest time an overlay is up: an event's out - at, or for an event with times and group
                       {max_words, break_after} each group's first word to the next group's first word (the last to out);
                       types limits which event types count; follows_speech (true or false) keeps only the events whose own
                       follows_speech mark is that (a caption that follows the spoken words is marked so by the cutter; an
                       unmarked event with times and group is counted as following speech, said in detail.unmarked). Text read
                       without hearing it (pills, cards, labels) takes the reading minimum; spoken captions take caption_sync
  caption_sync         how many caption groups are out of step with the speech, for the events that follow speech: a group shows
                       from its first word's start to the next group's start (the last to out), so each group must start within
                       tolerance_s (default one frame) of its first word's start as heard in the cut, show until its last word
                       ends, and no word heard between the event's first word and its out may fall where no group shows; with cut_words,
                       a word's sound must rise over the line the edit read its edges over (its line_db, line_slack_db dB of slack,
                       default 2) within 0.1 s of its start, the span's own room line, one definition with the cutter's; every
                       problem is listed with its time
  inside_zone          every overlay box inside zone {left, top, right, bottom} (or a rect {x0, x1, y0, y1}); boxes {type: {left?, top?, right?, bottom?}} are
                       expressions over the event's fields (pos_x, pos_y and the event's own numbers); value is the count outside
  (the cut's sound is decoded once to the work folder, as float samples at its own rate, and every sound measure and the word
  timer read that; ffprobe reads only the container's header)
  frame_gaps           how many times the picture skips: each step between its presentation times longer than 1.5 frames, with
                       its time (detail.gaps), and the frame count against the seconds it holds; read from the packets' times
  bars_where_fill_fits how many clips are shown with the full bars (their picture's box in the cutter's geometry.json is no
                       bigger than the plain fit) where a crop would have held the whole measured movement (the person and what
                       they hold, every measured frame, in the cutter's framing.json candidates) at no more than max_scale
                       (optional; without it any enlargement counts) and, when the cutter measured its detail, passed the floor. Reads the request's
                       geometry and framing (paths or the JSON, beside the cut); detail.clips names each with start_s/end_s in the cut
                       (from the timeline) and in its source
  picture_detail       how many cropped clips look softer than the floor (a row's number, set from footage the person shows
                       native): at each place the cutter's framing.json samples a cropped clip (its seconds in the clip and the
                       person's box in the frame), the made cut's picture is read there and picture_detail.py measures the
                       person's region (the share of detail energy above band_from, default 0.6, of what the pixels can hold; its
                       median per clip against floor; blockiness_max when given). detail.clips names each clip with start_s/end_s
                       in the cut and its numbers; a clip that is part of a segment is listed as not measured
  bar_fill             how many clips shown with bars have bars that are not the format's fill (fill: {fill_mode: blur, ...} or
                       a colour): read from the made cut at samples (default 2) places per clip, outside the picture's box in the
                       cutter's geometry; a blur fill's bars vary (grey spread at least min_texture, default 4), a colour's sit
                       within tolerance (default 12) of it; each clip named with start_s/end_s and the numbers read
  probe                a field of the cut: width, height, fps (the stream's frame rate), average_fps (frames over seconds), duration_s, video_codec, audio_codec, audio_rate, bitrate_kbps
  span_picture         each timeline segment's picture against limits {median_L: [low, high], clipped_share_max, cast_max,
                       black_L_max?, std_L_min?, chroma_min?, white_L_min?, skin_hue?: [low, high], foliage_hue?: [low, high]}
                       (skin needs person_reader {argv}: the faces it finds are where the skin is read; a row:
                       the format's colour target row): samples frames (default 3) inside the segment (edge_s, default 0.2 s, in
                       from its ends), each measured inside the picture's bars and outside every overlay box up at that moment
                       (boxes: box expressions by event type, as inside_zone takes them; a box with no left or right spans the
                       frame's width) by the Workshop tool media-composition's match-shots.mjs --stats, the same measure the cutter
                       grades with: median L*, the share of clipped pixels, the cast of the white pixels [a*, b*], the black
                       point (2nd percentile L*), the L* spread and the mean chroma (a flat, grey grade fails these three). value is the count of
                       segments outside a limit; detail.spans lists every segment with its numbers, start_s, end_s and what is
                       outside. Why (Dec 2 2026, a short-form cut, v18): a blown span stayed far too bright and an
                       already-graded span was graded again into dark and green, and no measure looked at the picture

Each check is measured on its own: a check that cannot be measured (a field it lacks, a row the rows do not hold, words never
heard) comes back with passed null and not_run naming why, and every other check is still measured (Dec 2 2026: one breath
check without a threshold refused a whole cut, loudness and true peak with it). passed is true only when every check was
measured and none failed; not_run lists the checks that were not. Exit 0 whenever it measured the cut, whether the checks
passed or failed (a failed check is an answer about the cut, for the step after it to route); exit 2 only when it could not
measure the cut at all (a request it cannot read, a cut it cannot open, a stream that did not start). The last line is
{"result": {...}}: {passed, checks: [{id, measure, value, limit, relation, passed, detail | not_run}], not_run, took_s, cut},
or {"result": {"error": ...}} with exit 2.
"""
import argparse
import json
import hashlib
import math
import os
import re
import select
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOLS = HERE.parents[1]
STREAM = TOOLS / 'live-namespace' / 'do-work' / 'files-stream.mjs'
WORDTIME = TOOLS / 'audio-transcription' / 'do-work' / 'wordtime.py'
PICTURES = TOOLS / 'media-composition' / 'do-work' / 'match-shots.mjs'
QUIET = TOOLS / 'audio-transcription' / 'do-work' / 'room_and_quiet.py'
sys.path.insert(0, str(QUIET.parent))
from tool_python import tool_python  # noqa: E402  (the hearing road's own Python)
import room_and_quiet  # noqa: E402  (what counts as quiet: one definition, the cutter's joins call it too)
IDENTITY = re.compile(r'^1f:[0-9a-f]{64}$')
DEFAULT_MODEL = 'auto'
RELATIONS = ('at_least', 'at_most', 'equals', 'one_of', 'within')
LEVEL_FRAME_S = 0.01
# the fields each measure reads, by their one name, (required, optional): a check naming any other field (a renamed key, a row's own
# name for it) is not run and says so before anything is measured (Dec 2 2026: a row's silence_below_db against a breath that read
# below_db stopped a whole measure mid-way)
FIELDS = {
    'loudness_lufs': ((), ()), 'true_peak_db': ((), ()), 'loudness_range_lu': ((), ()), 'frame_gaps': ((), ()), 'longest_pause_s': ((), ()),
    'longest_silence_s': (('below_db',), ('min_s',)),
    'breath_s': ((), ('by', 'room_tone', 'smooth_s', 'min_s', 'reach_s')),
    'room_join': ((), ('reach_s', 'room_tone', 'min_quiet_s')),
    'words_vs_script': ((), ('per_word', 'tics')),
    'overlay_seconds': ((), ('types', 'follows_speech')),
    'caption_sync': ((), ('tolerance_s', 'line_slack_db')),
    'inside_zone': (('zone', 'boxes'), ()),
    'probe': (('field',), ()),
    'bars_where_fill_fits': ((), ('max_scale',)),
    'picture_detail': (('floor',), ('band_from', 'blockiness_max', 'brisque_max')),
    'bar_fill': (('fill',), ('min_texture', 'tolerance', 'samples')),
    'span_picture': (('limits',), ('boxes', 'samples', 'edge_s', 'person_reader')),
}
EVERY_CHECK = ('id', 'measure', 'why', 'note', 'then') + RELATIONS  # then: what the step after does with it, not read here


def fields_problem(raw):
    """why a check cannot be run as written (an unknown measure, a field it does not read, a field it needs), or None"""
    kind = raw.get('measure')
    if kind not in FIELDS:
        return f"measure {kind!r} is not one this program reads (see its usage)"
    need, may = FIELDS[kind]
    unknown = sorted(set(raw) - set(EVERY_CHECK) - set(need) - set(may))
    if unknown:
        return (f"{kind} does not read {', '.join(unknown)}: it reads {', '.join(need + may) or 'no fields'}"
                + (' (breath reads its threshold from the cut\'s room tone)' if kind == 'breath_s' and 'below_db' in unknown else ''))
    missing = [f for f in need if f not in raw]
    if missing:
        return f"{kind} needs {', '.join(missing)}"
    return None


class Refused(Exception):
    pass


def loaded(value, what):
    """a field given as a path or as the JSON itself"""
    if value is None or isinstance(value, (list, dict)):
        return value
    path = Path(value)
    if not path.is_file():
        raise Refused(f'{what} {value!r} is neither the JSON nor a file')
    return json.loads(path.read_text())


def from_rows(value, rows):
    """a value, or {"row": "name.key.key"} read from the request's rows"""
    if isinstance(value, dict) and set(value) == {'row'}:
        here = rows
        for part in value['row'].split('.'):
            if not isinstance(here, dict) or part not in here:
                raise Refused(f'rows has no {value["row"]} (stopped at {part!r})')
            here = here[part]
        return number(here)
    if isinstance(value, list):
        return [from_rows(v, rows) for v in value]
    return value


def number(v):
    """a row's number kept as text ("0.3") read as the number it is; anything else as it is"""
    if isinstance(v, str) and re.fullmatch(r'-?\d+(\.\d+)?', v.strip()):
        return float(v)
    return v


class Cut:
    """the cut as something ffmpeg reads, and what is read of it once (ebur128, probe, words)"""

    def __init__(self, req, work):
        self.req, self.work, self.stream = req, work, None
        self.name = req.get('cut')
        if not isinstance(self.name, str) or not self.name:
            raise Refused('the request needs cut: a path, a URL or a Files identity')
        if IDENTITY.match(self.name):
            self.url = self.open_stream(self.name)
        elif re.match(r'^https?://', self.name):
            self.url = self.name
        elif Path(self.name).is_file():
            self.url = self.name
        else:
            raise Refused(f'cut {self.name!r} is not a file, a URL or a Files identity')
        self._ebur, self._probe, self._words, self._sound, self.bounds, self.timer = None, None, None, None, None, None
        self._levels, self._words_error = None, None

    def sound(self):
        """the cut's sound as decoded samples (float wav at its own rate and channels), read from the cut once: every sound measure
        and the word timer read this, so a cut read over the Files stream is read one time, not once per measure"""
        if self._sound is None:
            out = self.work / 'cut-sound.wav'
            r = subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', self.url, '-vn', '-map', '0:a:0',
                                '-c:a', 'pcm_f32le', str(out)], capture_output=True, text=True)
            if r.returncode or not out.is_file():
                raise Refused(f'the cut\'s sound could not be read: {r.stderr.strip()[-300:]}')
            self._sound = str(out)
        return self._sound

    def open_stream(self, identity):
        spec = self.req.get('files_stream') or {}
        # a label is a lead's to release: a request that names none is refused, never given one of this tool's own
        if not (spec.get('options') or {}).get('caller'):
            raise Refused('caller_not_named: files_stream.options.caller is needed; a lead releases the label it reads under')
        argv = [str(a) for a in spec['argv']] if spec.get('argv') else [shutil.which('node') or 'node', str(STREAM)]
        if not spec.get('argv') and not STREAM.is_file():
            raise Refused(f'a Files identity is read through {STREAM} (the Workshop tool live-namespace, beside this tool)')
        env = {**os.environ, **{str(k): str(v) for k, v in (spec.get('env') or {}).items()}}
        self.stream = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env)
        named = spec.get('options') or {}
        self.stream.stdin.write(json.dumps({'identities': [identity], **named}) + '\n')
        self.stream.stdin.flush()
        answer = self.stream.stdout.readline().strip() if select.select([self.stream.stdout], [], [], 45)[0] else ''
        if not answer.startswith('http://127.0.0.1:'):
            self.close()
            raise Refused('the local Files stream did not start')
        self.base = answer
        return answer + identity

    def files_bytes(self):
        """the stream's own count of the bytes it served and read from Files ({recordings, source_bytes, read_bytes, callers}),
        asked before it is closed; None for a cut that is not a Files identity"""
        if not self.stream or not getattr(self, 'base', None):
            return None
        try:
            with urllib.request.urlopen(self.base + 'status', timeout=10) as r:
                return json.loads(r.read())
        except (OSError, ValueError):
            return None

    def close(self):
        if self.stream:
            try:
                self.stream.stdin.close()
                self.stream.wait(timeout=3)
            except Exception:
                self.stream.kill()
            self.stream = None

    def ebur(self):
        """{lufs, true_peak_db, lra} of the whole programme (one ebur128 pass)"""
        if self._ebur is None:
            err = subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-nostats', '-i', self.sound(), '-af', 'ebur128=peak=true',
                                  '-f', 'null', '-'], capture_output=True, text=True).stderr
            summary = err[err.rfind('Summary:'):]
            num = lambda label: re.search(label + r':\s+(-?[\d.]+|-inf)', summary)  # noqa: E731
            if 'Summary:' not in err or not num('I'):
                raise Refused(f'ffmpeg measured no loudness in the cut: {err.strip()[-300:]}')
            val = lambda m: float('-inf') if m.group(1) == '-inf' else float(m.group(1))  # noqa: E731
            self._ebur = {'lufs': val(num('I')), 'lra': val(num('LRA')), 'true_peak_db': val(num('Peak'))}
        return self._ebur

    def probe(self):
        if self._probe is None:
            r = subprocess.run(['ffprobe', '-v', 'error', '-show_format', '-show_streams', '-of', 'json', self.url], capture_output=True, text=True)
            if r.returncode:
                raise Refused(f'ffprobe could not read the cut: {r.stderr.strip()[-300:]}')
            d = json.loads(r.stdout)
            v = next((s for s in d['streams'] if s['codec_type'] == 'video'), {})
            a = next((s for s in d['streams'] if s['codec_type'] == 'audio'), {})
            rate = lambda key: (lambda n, m: round(float(n) / float(m), 3) if float(m or 0) else None)(*((v.get(key) or '0/0').partition('/')[::2]))  # noqa: E731
            self._probe = {'width': v.get('width'), 'height': v.get('height'), 'fps': rate('r_frame_rate'), 'average_fps': rate('avg_frame_rate'),
                           'duration_s': round(float(d['format'].get('duration', 0)), 3), 'video_codec': v.get('codec_name'),
                           'audio_codec': a.get('codec_name'), 'audio_rate': int(a['sample_rate']) if a.get('sample_rate') else None,
                           'bitrate_kbps': round(int(d['format'].get('bit_rate', 0)) / 1000, 1)}
        return self._probe

    def silences(self, below_db, min_s):
        err = subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-nostats', '-i', self.sound(), '-af',
                              f'silencedetect=noise={below_db}dB:d={min_s}', '-f', 'null', '-'], capture_output=True, text=True).stderr
        runs, start = [], None
        for kind, value in re.findall(r'silence_(start|duration): (-?[\d.]+)', err):
            if kind == 'start':
                start = float(value)
            else:
                runs.append((start, float(value)))
                start = None
        if start is not None:
            runs.append((start, round(self.probe()['duration_s'] - start, 6)))
        return runs

    def words(self):
        if self._words_error:
            raise Refused(self._words_error)
        if self._words is None:
            try:
                self._words = self.time_words()
            except Refused as err:
                self._words_error = str(err)
                raise
        return self._words

    def levels(self):
        """[(time, dBFS)] of the cut's sound in 10 ms frames (ffmpeg astats RMS per frame, mono), read once"""
        if self._levels is None:
            n = max(1, round((self.probe()['audio_rate'] or 48000) * LEVEL_FRAME_S))
            r = subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', self.sound(), '-af',
                                f'aformat=channel_layouts=mono,asetnsamples=n={n}:p=0,astats=metadata=1:reset=1,'
                                'ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-'],
                               capture_output=True, text=True)
            levels, at = [], None
            for line in r.stdout.splitlines():
                m = re.search(r'pts_time:(-?[\d.]+)', line)
                if m:
                    at = float(m.group(1))
                    continue
                m = re.search(r'RMS_level=(-?[\d.]+|-inf|inf|nan)', line)
                if m and at is not None:
                    v = m.group(1)
                    levels.append((at, -120.0 if v in ('-inf', 'nan') else max(-120.0, float(v))))
            if r.returncode or not levels:
                raise Refused(f'the cut\'s sound levels could not be read: {r.stderr.strip()[-300:]}')
            self._levels = levels
        return self._levels

    def time_words(self):
        timer = {k: from_rows(v, self.req.get('rows') or {}) for k, v in (self.req.get('word_timer') or {}).items()}
        unknown = sorted(set(timer) - {'model', 'sound_floor_db', 'python'})
        if unknown:
            raise Refused(f'word_timer takes model, sound_floor_db and python, not {", ".join(unknown)}: the cut is always word-timed by wordtime.py')
        python = timer.get('python') or tool_python()
        if not shutil.which(python):
            raise Refused(f'word_timer.python {python!r} is not a program on this computer')
        out = self.work / 'cut-words.json'
        body = {'source': self.sound(), 'out': str(out), 'model': timer.get('model', DEFAULT_MODEL),
                **({'sound_floor_db': timer['sound_floor_db']} if timer.get('sound_floor_db') is not None else {})}
        started = time.monotonic()
        r = subprocess.run([python, '-I', str(WORDTIME)], input=json.dumps(body), capture_output=True, text=True)
        if r.returncode or not out.is_file():
            raise Refused(f'the word timer failed on the cut: {(r.stderr or r.stdout).strip()[-400:]}')
        timed = json.loads(out.read_text())
        # which engine timed the words and how long it took: the tool's own environment runs the hearing road; a python without
        # it falls to whichever Whisper engine imports
        self.timer = {'engine': timed.get('engine'), 'model': timed.get('model') or body['model'], 'seconds': round(time.monotonic() - started, 3),
                      'python': python}
        self.bounds = timed.get('bounds') or {'by': 'words (fallback): the word timer gave Whisper\'s times'}
        end = self.probe()['duration_s'] - 0.05
        return [w for w in timed['words'] if w['start'] < end]


ONES = ('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen '
        'eighteen nineteen').split()
TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split()
SCALES = {'thousand': 10 ** 3, 'million': 10 ** 6, 'billion': 10 ** 9}
ORDINALS = {'first': 1, 'second': 2, 'third': 3, 'fourth': 4, 'fifth': 5, 'sixth': 6, 'seventh': 7, 'eighth': 8, 'ninth': 9, 'tenth': 10,
            'eleventh': 11, 'twelfth': 12, 'thirteenth': 13, 'fourteenth': 14, 'fifteenth': 15, 'sixteenth': 16, 'seventeenth': 17,
            'eighteenth': 18, 'nineteenth': 19, 'twentieth': 20, 'thirtieth': 30, 'fortieth': 40, 'fiftieth': 50, 'sixtieth': 60,
            'seventieth': 70, 'eightieth': 80, 'ninetieth': 90, 'hundredth': 100, 'thousandth': 1000}
NUMBER = {**{w: n for n, w in enumerate(ONES)}, **{w: 20 + 10 * n for n, w in enumerate(TENS)}, **ORDINALS}


def digits_written(t):
    """written numbers in t as plain digit words: 1,000 1000; 3.5 3 point 5; 50% 50 percent; $20 20 dollars; 1st 1"""
    t = re.sub(r'(?<=\d),(?=\d{3}\b)', '', t)
    t = re.sub(r'(\d)\.(\d+)', lambda m: m.group(1) + ' point ' + ' '.join(m.group(2)), t)
    t = re.sub(r'(?<![a-z0-9])(\d+)(st|nd|rd|th)(?![a-z0-9])', r'\1', t)
    t = re.sub(r'(\d)\s*%', r'\1 percent', t)
    return re.sub(r'\$\s*(\d+)', r'\1 dollars', t)


def one_number(words, i):
    """(value, next index) of the number said from words[i] (two thousand twenty six, three hundred and five), as far as it
    reads as one number, or (None, i)"""
    total, cur, last, j = 0, 0, None, i
    while j < len(words):
        w = words[j]
        if w == 'and' and last in ('hundred', 'scale') and j + 1 < len(words) and words[j + 1] in NUMBER:
            j += 1
            continue
        if w in NUMBER:
            n = NUMBER[w]
            kind = 'unit' if n < 10 else 'teen' if n < 20 else 'tens' if n < 100 else 'scale'
            if n >= 100:  # hundredth, thousandth
                cur, last, j = (cur or 1) * n, 'scale', j + 1
                break
            if (kind == 'unit' and last not in (None, 'tens', 'hundred', 'scale')) or (kind in ('teen', 'tens') and last not in (None, 'hundred', 'scale')):
                break
            cur, last = cur + n, kind
        elif w == 'hundred' and last in ('unit', 'teen', 'tens') and cur < 100:
            cur, last = cur * 100, 'hundred'
        elif w in SCALES and last is not None and last != 'scale':
            total, cur, last = total + (cur or 1) * SCALES[w], 0, 'scale'
        else:
            break
        j += 1
        if words[j - 1] in ORDINALS:
            break
    return (None, i) if last is None else (total + cur, j)


def digits_said(words):
    """the words with every number said in words made its digits (part one: part 1; twenty twenty six and two thousand twenty six:
    2026; nineteen oh five: 1905), so a script and the words heard compare numbers by one rule whichever way either writes them"""
    out, i = [], 0
    while i < len(words):
        v, j = one_number(words, i)
        if v is None:
            out.append(words[i])
            i += 1
            continue
        # a year said in two halves: twenty twenty six, nineteen ninety nine, twenty twenty, nineteen oh five
        if 10 <= v <= 99 and j - i <= 2:
            if j + 1 < len(words) and words[j] == 'oh' and words[j + 1] in ONES[1:10]:
                out.append(str(v * 100 + NUMBER[words[j + 1]]))
                i = j + 2
                continue
            w, k = one_number(words, j)
            if w is not None and 10 <= w <= 99 and k - j <= 2:
                out.append(str(v * 100 + w))
                i = k
                continue
        out.append(str(v))
        i = j
    return out


def norm_words(text, spoken):
    t = ' ' + ' '.join(text.lower().replace('’', "'").split()) + ' '
    for written, said in sorted(spoken.items(), key=lambda x: -len(x[0])):
        t = re.sub(rf'(?<![a-z0-9]){re.escape(" ".join(written.lower().split()))}(?![a-z0-9])', said.lower(), t)
    return digits_said(re.sub(r"[^a-z0-9' ]+", ' ', digits_written(t).replace('-', ' ')).split())


def word_diff(want, heard, spots=None):
    """(edit distance, words missing, words extra) by a word-level Levenshtein alignment; spots, a list, gets the heard index each
    difference is at (a missing word: the heard word it falls before)"""
    n, m = len(want), len(heard)
    d = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n + 1):
        d[i][0] = i
    for j in range(m + 1):
        d[0][j] = j
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            d[i][j] = min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (want[i - 1] != heard[j - 1]))
    missing, extra, i, j = [], [], n, m
    while i or j:
        if i and j and d[i][j] == d[i - 1][j - 1] + (want[i - 1] != heard[j - 1]):
            if want[i - 1] != heard[j - 1]:
                missing.append(want[i - 1])
                extra.append(heard[j - 1])
                spots is not None and spots.append(j - 1)
            i, j = i - 1, j - 1
        elif i and d[i][j] == d[i - 1][j] + 1:
            missing.append(want[i - 1])
            spots is not None and spots.append(min(j, m - 1))
            i -= 1
        else:
            extra.append(heard[j - 1])
            spots is not None and spots.append(j - 1)
            j -= 1
    return d[n][m], missing[::-1], extra[::-1]


def segment_words(timeline, words):
    starts = [s['start'] for s in timeline] + [timeline[-1]['start'] + timeline[-1]['dur']]
    return [[w for w in words if a - 0.01 <= w['start'] < b - 0.01] for a, b in zip(starts, starts[1:])]


def caption_projection_files(entries, base=None):
    """Read the exact external evidence bytes; a path without its SHA256 pin is not proof."""
    if not isinstance(entries, list):
        raise Refused('timeline.caption_stream_projections needs a list')
    result = []
    for entry in entries:
        if not isinstance(entry, dict):
            raise Refused('a caption stream projection must be an evidence object')
        row = dict(entry)
        for name in ('projection', 'progression'):
            path, wanted = entry.get(name), entry.get(name + '_sha256')
            if not isinstance(path, str) or not isinstance(wanted, str) or not re.fullmatch(r'[0-9a-f]{64}', wanted):
                raise Refused(f'caption {name} needs a file path and its exact SHA256')
            path = Path(path)
            if not path.is_absolute():
                if base is None:
                    raise Refused('relative caption evidence paths need a timeline file as their base')
                path = Path(base) / path
            try:
                raw = path.read_bytes()
                data = json.loads(raw)
            except (OSError, ValueError) as err:
                raise Refused(f'caption {name} cannot be read: {err}')
            if hashlib.sha256(raw).hexdigest() != wanted or not isinstance(data, dict):
                raise Refused(f'caption {name} does not match its pinned JSON object')
            row[name + '_data'] = data
        result.append(row)
    return result


def projected_caption_events(ctx, cut):
    """One measured speech stream may have several position-only display views. Prove that mapping before using it."""
    raw_events = ctx['events']
    marked = [e for e in raw_events if 'display_projection' in e]
    entries = ctx.get('caption_stream_projections')
    if entries is None and not marked:
        return raw_events, []
    if not entries:
        raise Refused('caption display projections need their pinned source and progression evidence')
    evidence = caption_projection_files(entries, ctx.get('timeline_base'))
    by_id = {e.get('id'): e for e in raw_events}
    if len(by_id) != len(raw_events):
        raise Refused('caption projection cannot bind duplicate or missing event ids')
    fps, duration = cut.probe()['fps'], cut.probe()['duration_s']
    if not fps or fps <= 0 or not duration or duration <= 0:
        raise Refused('caption projection needs the actual cut frame rate and duration')
    frames = int(round(fps * duration))
    spec_value = ctx['spec_input']
    try:
        spec_bytes = Path(spec_value).read_bytes() if isinstance(spec_value, str) else canonical(ctx['spec'])
    except OSError as err:
        raise Refused(f'caption projection cannot pin the actual spec: {err}')
    if json.loads(spec_bytes) != ctx['spec']:
        raise Refused('the actual spec changed while its caption projection was read')
    spec_sha = hashlib.sha256(spec_bytes).hexdigest()
    cut_pin = None
    if Path(cut.name).is_file():
        try:
            import blake3
        except ImportError:
            raise Refused('caption projection needs BLAKE3 to bind the local cut bytes')
        sha, b3 = hashlib.sha256(), blake3.blake3()
        with Path(cut.name).open('rb') as stream:
            for block in iter(lambda: stream.read(8 * 1024 * 1024), b''):
                sha.update(block)
                b3.update(block)
        cut_pin = {'sha256': sha.hexdigest(), 'identity': '1f:' + b3.hexdigest()}
    elif not IDENTITY.match(cut.name):
        raise Refused('caption projection needs a local verified cut or its actual Files identity')

    def finite(value):
        return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)

    def close(a, b):
        return finite(a) and finite(b) and abs(a - b) <= 1e-8

    def shape(event):
        if not isinstance(event, dict) or event.get('type') != 'boxed_words':
            raise Refused('caption projection supports a measured boxed_words source and views')
        words, times, ends = (event.get('text') or '').split(), event.get('times'), event.get('ends')
        group = event.get('group') or {}
        size, hold = group.get('max_words', 4), group.get('hold_s', 0.25)
        if (not words or not isinstance(times, list) or not isinstance(ends, list)
                or len(times) != len(words) or len(ends) != len(words)
                or not all(finite(x) for x in times + ends + [event.get('out'), event.get('center_x'), event.get('bottom')])
                or any(b < a for a, b in zip(times, ends)) or times != sorted(times)
                or event['out'] < max(ends) or not isinstance(size, int) or isinstance(size, bool) or size < 1
                or not finite(hold) or hold < 0 or not isinstance(group.get('break_after', '.,?!'), str)):
            raise Refused('caption projection has malformed words, times, ends, group or position')
        return words

    def states(event, indices, at):
        # The boxed_words renderer emits constant lit states on [a,b), with fade=0.
        # Its group end is capped by the next group/out/last-end+hold, then kept for at least one frame.
        groups = caption_groups({**event, 'group': {'break_after': '.,?!', **(event.get('group') or {})}})
        times, ends, result = event['times'], event['ends'], []
        for n, (a, b) in enumerate(groups):
            nxt = times[groups[n + 1][0]] if n + 1 < len(groups) else event['out']
            end = max(min(nxt, event['out'], ends[b] + (event.get('group') or {}).get('hold_s', 0.25)), times[a] + 1 / fps)
            for lit in range(a, b + 1):
                stop = times[lit + 1] if lit < b else end
                if times[lit] <= at < stop:
                    result.append((tuple(indices[a:b + 1]), tuple(indices[a:lit + 1])))
        return result

    used, sources, details = set(), [], []
    for entry in evidence:
        manifest, proof = entry['projection_data'], entry['progression_data']
        source, fragments = manifest.get('source_stream'), manifest.get('display_fragments')
        words = shape(source)
        source_id = source.get('id')
        if not isinstance(source_id, str) or not source_id or source_id in by_id or any(e['id'] == source_id for e in sources):
            raise Refused('caption source stream needs one distinct id')
        if (entry.get('spec_sha256') != spec_sha or entry.get('cut_frames') != frames
                or not re.fullmatch(r'1f:[0-9a-f]{64}', str(entry.get('cut_identity', '')))
                or not re.fullmatch(r'[0-9a-f]{64}', str(entry.get('cut_sha256', '')))):
            raise Refused('caption projection does not bind the actual spec, cut identity and frame count')
        if cut_pin and (entry['cut_sha256'] != cut_pin['sha256'] or entry['cut_identity'] != cut_pin['identity']):
            raise Refused('caption projection is for different local cut bytes')
        if not cut_pin and entry['cut_identity'] != cut.name:
            raise Refused('caption projection is for a different Files cut')
        if (proof.get('source_stream') != source or proof.get('frames_compared') != frames
                or proof.get('source_word_count') != len(words) or proof.get('different_progression_frames') != []
                or proof.get('all_progression_states_equal') is not True):
            raise Refused('caption progression proof does not establish the complete source stream')
        if not isinstance(fragments, list) or not fragments:
            raise Refused('caption projection needs its actual display fragments')
        views = []
        permitted = {'id', 'text', 'times', 'ends', 'out', 'center_x', 'bottom', 'display_projection', 'why'}
        for fragment in fragments:
            shape(fragment)
            fid, projection = fragment.get('id'), fragment.get('display_projection')
            if not isinstance(fid, str) or fid in used or by_id.get(fid) != fragment:
                raise Refused('caption fragment is missing, duplicated or different from the actual spec')
            if not isinstance(projection, dict) or projection.get('source_stream') != source_id:
                raise Refused('caption fragment names a different source stream')
            indices = projection.get('source_word_indices', list(range(len(words))))
            if (not isinstance(indices, list) or not indices or any(not isinstance(i, int) or isinstance(i, bool) for i in indices)
                    or indices != list(range(indices[0], indices[-1] + 1)) or indices[0] < 0 or indices[-1] >= len(words)
                    or fragment['text'].split() != [words[i] for i in indices]):
                raise Refused('caption fragment has an invalid source word mapping')
            start = projection.get('visible_from_s', source['times'][0])
            end = projection.get('visible_before_s', source['out'])
            if (not finite(start) or not finite(end) or start < source['times'][0] or end > source['out'] or start >= end
                    or not close(fragment['out'], end)):
                raise Refused('caption fragment has an invalid clipped display interval')
            for field in ('times', 'ends'):
                wanted = [min(end, max(start, source[field][i])) for i in indices]
                if any(not close(a, b) for a, b in zip(fragment[field], wanted)):
                    raise Refused(f'caption fragment {field} are not the clipped source times')
            carry = projection.get('carry_already_lit_words', [])
            if carry != [i for i in indices if source['times'][i] < start]:
                raise Refused('caption fragment has an invalid already-lit carried-word mapping')
            if any(fragment.get(k) != source.get(k) for k in set(fragment) | set(source) if k not in permitted):
                raise Refused('caption projection changes more than the source display position')
            used.add(fid)
            views.append((start, end, fragment, indices))
        views.sort(key=lambda row: row[0])
        cursor = source['times'][0]
        for start, end, _, _ in views:
            if not close(start, cursor):
                raise Refused('caption display projections have a gap or overlap')
            cursor = end
        if not close(cursor, source['out']):
            raise Refused('caption display projections do not cover the source interval')
        observed = proof.get('visible_frames')
        if not isinstance(observed, list):
            raise Refused('caption progression proof has no measured visible frames')
        observed_by_frame = {row.get('frame'): row for row in observed if isinstance(row, dict)}
        if len(observed_by_frame) != len(observed):
            raise Refused('caption progression proof has malformed or duplicate visible frames')
        expected_visible = set()
        for frame in range(frames):
            at = frame / fps
            original = states(source, list(range(len(words))), at)
            shown = [(state, fragment) for _, _, fragment, indices in views for state in states(fragment, indices, at)]
            if original != [state for state, _ in shown]:
                raise Refused(f'caption projection changes its visible words or lit state at frame {frame}')
            if not original:
                continue
            if len(original) != 1:
                raise Refused('caption projection proof cannot bind overlapping source groups')
            expected_visible.add(frame)
            row = observed_by_frame.get(frame)
            if not row or row.get('same_word_progress_rgba') is not True or not close(row.get('time'), at):
                raise Refused(f'caption progression is unproved at frame {frame}')
            before, after = row.get('original_box'), row.get('continued_box')
            fragment = shown[0][1]
            if (not isinstance(before, list) or not isinstance(after, list) or len(before) != 4 or len(after) != 4
                    or not all(finite(n) for n in before + after) or before[2] <= before[0] or before[3] <= before[1]):
                raise Refused('caption progression proof has an invalid measured support box')
            dx, dy = round(fragment['center_x'] - source['center_x']), round(fragment['bottom'] - source['bottom'])
            if any(not close(after[n], before[n] + (dx if n % 2 == 0 else dy)) for n in range(4)):
                raise Refused(f'caption progression changes more than position at frame {frame}')
        if set(observed_by_frame) != expected_visible:
            raise Refused('caption progression visible-frame coverage differs from the source')
        sources.append(source)
        details.append({'source_stream': source_id, 'display_events': [v[2]['id'] for v in views],
                        'projection_sha256': entry['projection_sha256'], 'progression_sha256': entry['progression_sha256'],
                        'spec_sha256': spec_sha, 'cut_identity': entry['cut_identity'], 'cut_sha256': entry['cut_sha256'],
                        'frames_checked': frames, 'visible_frames_checked': len(expected_visible),
                        'cut_binding': 'local SHA256 and BLAKE3' if cut_pin else 'requested immutable Files identity; SHA256 is supplied provenance',
                        'method': 'exact pinned source/spec fragments, clipped source indices, every-frame word/lit-state equality and measured RGBA support proof'})
    if used != {e.get('id') for e in marked}:
        raise Refused('a marked caption display fragment has no unique complete source proof')
    return [e for e in raw_events if e.get('id') not in used] + sources, details


def overlay_spans(events, types, follows=None):
    """[(id, seconds up, from, to)] of every overlay: out - at, or per word group of an event with times; follows (True/False) keeps only the
    events that do (or do not) follow the spoken words"""
    shown = []
    for e in events:
        if types and e.get('type') not in types:
            continue
        if follows is not None and follows_speech(e)[0] != follows:
            continue
        if e.get('times') and e.get('group') is not None and 'out' in e:
            t = e['times']
            firsts = [t[a] for a, _ in caption_groups(e) if a < len(t)]
            shown += [(f"{e.get('id')}#{n}", round(b - a, 3), a, b) for n, (a, b) in enumerate(zip(firsts, firsts[1:] + [e['out']]))]
        elif 'at' in e and 'out' in e:
            shown.append((e.get('id'), round(e['out'] - e['at'], 3), e['at'], e['out']))
    return shown


def room_tone(cut, c, words=None):
    """Read the cut's actual room tone outside speech using the edit's saved timings when given."""
    rt = c.get('room_tone') or {}
    levels = cut.levels()
    if words is None:
        try:
            words = cut.words()
        except Refused:
            words = []
    return room_and_quiet.room_line([db for _, db in levels], LEVEL_FRAME_S, [(w['start'], w['end']) for w in words], levels[0][0],
                                    rt.get('percentile', 50), rt.get('margin_db', 6), 0.03, rt.get('percentile_without_words', 10))


def follows_speech(e):
    """(True|False, marked): whether an overlay event follows the spoken words. An event that carries word times is a caption, by what
    it is, whatever its mark says (Dec 2 2026: 45 word captions of one cut, 0.32-0.97 s each, were counted as cards and failed the
    reading minimum); else the cutter's follows_speech mark; an unmarked event without word times is read text (a card, a pill)"""
    if e.get('times'):
        return True, isinstance(e.get('follows_speech'), bool)
    if isinstance(e.get('follows_speech'), bool):
        return e['follows_speech'], True
    return False, False


def caption_groups(e):
    """[(first word index, last word index)] of an event's word groups by its group {max_words, break_after}"""
    g = e.get('group') or {}
    size, brk = g.get('max_words', 4), g.get('break_after', '')
    groups, cur = [], []
    for k, w in enumerate((e.get('text') or '').split()):
        cur.append(k)
        if len(cur) >= size or (w and brk and w[-1] in brk):
            groups.append(cur)
            cur = []
    if cur:
        groups.append(cur)
    return [(g0[0], g0[-1]) for g0 in groups]


def bare(word):
    return re.sub(r"[^a-z0-9']+", '', word.lower().replace('’', "'"))


def box_of(e, model):
    env = {k: v for k, v in e.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}
    if isinstance(e.get('pos'), list) and len(e['pos']) == 2:
        env.update(pos_x=e['pos'][0], pos_y=e['pos'][1])
    out = {}
    for side, expr in model.items():
        try:
            out[side] = eval(str(expr), {'__builtins__': {}}, env)  # an expression over the event's own numbers, from the person's row
        except Exception as err:
            raise Refused(f"boxes {e.get('type')}.{side} = {expr!r} cannot be read for {e.get('id')}: {err}")
    return out


def bars_where_fill_fits(geometry, framing, timeline, max_scale=None):
    """(count, detail): bars for which the declared window/recording scope has a passing crop."""
    W, H = geometry['frame']['width'], geometry['frame']['height']
    scope = (framing.get('rule') or {}).get('scope', 'window')
    if scope not in ('window', 'recording'):
        raise Refused('bars_where_fill_fits needs the cutter\'s declared window or recording framing scope')
    groups = {}
    if scope == 'recording':
        for row in framing['clips']:
            if row.get('scope') != scope or not row.get('recording'):
                raise Refused('recording framing evidence must name the original recording on every span and hold')
            if 'candidates' in row:
                groups.setdefault(row['recording'], []).append(row)
        for recording, rows in groups.items():
            first = rows[0].get('candidates') or []
            if any(row.get('candidates', []) != first for row in rows) or any(candidate.get('pan') for candidate in first):
                raise Refused('recording framing evidence must contain the same constant candidate choices for every used span')

    def quality_passes(candidate, row):
        detail = candidate.get('detail')
        if not detail:
            return True
        if scope == 'window':
            return any(trial.get('passes') for trial in detail.get('tries', []))
        members = {member['id'] for member in groups[row['recording']]}
        measured = detail.get('by_clip') or {}
        if detail.get('scope') != 'recording' or set(measured) != members:
            raise Refused('a recording crop\'s quality evidence must cover every used span')
        passing = [set(trial.get('sharpen', 0.0) for trial in record.get('tries', []) if trial.get('passes'))
                   for record in measured.values()]
        shared = set.intersection(*passing) if passing else set()
        return any(trial.get('passes') and trial.get('sharpen', 0.0) in shared for trial in detail.get('tries', []))

    shown = {r['id']: r for r in geometry['clips']}
    start, t = {}, 0.0
    for seg in timeline:
        start[int(seg['seg'])] = (seg.get('start', t), seg.get('start', t) + seg.get('dur', 0))
        t = start[int(seg['seg'])][1]
    found = []
    for row in framing['clips']:
        g = shown.get(row['id'])
        cropped = g and g.get('source_width') and (g.get('crop') or {}).get('w', g['source_width']) < g['source_width'] - 1
        if not g or (g['output']['w'] >= W - 1 and g['output']['h'] >= H - 1) or cropped:
            continue
        # a crop that held the whole movement, within max_scale, and (when the cutter measured it) looked sharp enough; a
        # frame-shaped one first, since it shows no bars at all
        fits = [c for c in row.get('candidates', []) if c.get('window') and c.get('out_of_view_frames') == 0
                and (scope != 'recording' or c.get('fits') is True)
                and (max_scale is None or (c.get('zoom') or 0) <= max_scale + 1e-9)
                and quality_passes(c, row)]
        fill = sorted(fits, key=lambda c: abs((c['window'][2] / c['window'][3]) / (W / H) - 1) > 0.01)
        if not fill or not row.get('frames_measured'):
            continue
        seg = int(row['id'][:2]) if row['id'][:2].isdigit() else None
        at = start.get(seg, (None, None))
        found.append({'id': row['id'], 'start_s': at[0], 'end_s': at[1], 'source': row.get('source'), 'source_start_s': row.get('start_s'),
                      'source_end_s': row.get('end_s'), 'shown': g['output'], 'fill_layout': fill[0]['layout'], 'fill_zoom': fill[0].get('zoom')})
    return len(found), {'clips': found, 'max_scale': max_scale, 'frame': [W, H], 'scope': scope,
                        'why': 'a wide recording in a tall piece is cropped when the whole body, whole swing and quality fit the crop within its declared framing scope'}


def overlay_masks(events, boxes, t, width, height):
    """[[x0, y0, x1, y1]] as fractions of the frame: the box of every overlay event up at t whose type boxes names"""
    masks = []
    for e in events:
        model = boxes.get(e.get('type'))
        start = e.get('at', (e.get('times') or [None])[0])
        if not model or start is None or e.get('out') is None or not start <= t < e['out']:
            continue
        b = box_of(e, model)
        if 'top' not in b or 'bottom' not in b:
            continue
        masks.append([max(0.0, b.get('left', 0) / width), max(0.0, b['top'] / height), min(1.0, b.get('right', width) / width), min(1.0, b['bottom'] / height)])
    return masks


def picture_stats(url, frames, limits=None, person_reader=None, work=None):
    """the measure of frames of the cut by media-composition match-shots.mjs --stats: {stats, frames, outside?}. The limits are
    judged there (outsideLimits), the same judge the grade step refuses a clip by; with a person reader the skin is read inside
    the head boxes it finds"""
    if not PICTURES.is_file():
        raise Refused(f'span_picture measures through {PICTURES} (the Workshop tool media-composition, beside this tool)')
    ask = {'source': url, 'frames': frames, **({'limits': limits} if limits else {}),
           **({'person_reader': person_reader, 'work': str(work)} if person_reader and work else {})}
    r = subprocess.run([shutil.which('node') or 'node', str(PICTURES), '--stats', json.dumps(ask)], capture_output=True, text=True)
    if r.returncode:
        raise Refused(f'match-shots.mjs --stats could not measure the picture: {r.stderr.strip()[-300:]}')
    return json.loads(r.stdout.strip().splitlines()[-1])


def picture_boxes(geometry):
    """[(at, end, (x0, y0, x1, y1) as fractions of the frame)] of each clip whose picture is smaller than the frame and whose place
    on the spine geometry.json gives (clip_geometry.py at, secs); [] without geometry"""
    if not geometry:
        return []
    g = loaded(geometry, 'geometry') if isinstance(geometry, str) else geometry
    W, H = float(g['frame']['width']), float(g['frame']['height'])
    out = []
    for r in g.get('clips', []):
        o = r.get('output') or {}
        if r.get('at') is None or not r.get('secs') or (o.get('w', W) >= W - 1 and o.get('h', H) >= H - 1):
            continue
        out.append((float(r['at']), float(r['at']) + float(r['secs']),
                    (o['x'] / W, o['y'] / H, (o['x'] + o['w']) / W, (o['y'] + o['h']) / H)))
    return out


def outside_picture(placed, t):
    """the masks (fractions of the frame) that cover everything outside the picture box of the clip shown at t: its bars or fill are
    not the picture. Why (Dec 3 2026, short ep1 v20): a recording fitted over a dimmed blur fill was measured with its fill, median
    L* 28.5-31.5 and white 80.5-82, while its picture alone read 57 and 85.9; the grade step measures the picture alone."""
    for a, b, (x0, y0, x1, y1) in placed:
        if a <= t < b:
            return [m for m in ([0, 0, 1, y0], [0, y1, 1, 1], [0, y0, x0, y1], [x1, y0, 1, y1]) if m[2] > m[0] and m[3] > m[1]]
    return []


def span_picture(c, cut, ctx):
    """(count of timeline segments whose picture is outside the limits, detail with every segment's numbers)"""
    if not ctx['timeline']:
        raise Refused('span_picture needs the timeline: each segment is measured on its own')
    lim, boxes = c['limits'], c.get('boxes') or {}
    for key in ('median_L', 'clipped_share_max', 'cast_max'):
        if key not in lim:
            raise Refused(f'limits needs {key} (limits holds {sorted(lim)})')
    reader = c.get('person_reader')
    if (lim.get('skin_hue') is not None) and not reader:
        raise Refused('limits name skin_hue: the check needs person_reader {argv} to find the faces the skin is read on')
    samples, edge = int(c.get('samples', 3)), float(c.get('edge_s', 0.2))
    width, height = cut.probe()['width'], cut.probe()['height']
    placed = picture_boxes(ctx.get('geometry'))
    spans = []
    for s in ctx['timeline']:
        a, b = float(s['start']), float(s['start']) + float(s['dur'])
        inner = (a + edge, b - edge) if b - a > 2 * edge else ((a + b) / 2, (a + b) / 2)
        times = [inner[0] + (inner[1] - inner[0]) * k / max(1, samples - 1) for k in range(samples)] if samples > 1 else [(a + b) / 2]
        got = picture_stats(cut.url, [{'at': round(t, 3), 'mask': overlay_masks(ctx['events'], boxes, t, width, height) + outside_picture(placed, t)}
                                      for t in times],
                            lim, reader, Path(cut.work) / f"heads-{s.get('seg')}")
        st = got['stats']
        skin, foliage = st.get('skin') or {}, st.get('foliage') or {}
        spans.append({'seg': s.get('seg'), 'kind': s.get('kind'), 'start_s': round(a, 3), 'end_s': round(b, 3), 'median_L': st['median_L'],
                      'black_L': st.get('black_L'), 'white_L': st.get('white_L'), 'chroma': round(st['chroma'], 2) if st.get('chroma') is not None else None,
                      'std_L': round(st['std'][0], 2), 'clipped_share': round(st['clipped_share'], 4),
                      'cast': [round(x, 2) for x in st['cast']] if st['cast'] else None,
                      'skin_hue': round(skin['hue'], 1) if skin else None, 'heads': got.get('heads', 0),
                      'foliage_hue': round(foliage['hue'], 1) if foliage else None, 'foliage_chroma': round(foliage['chroma'], 1) if foliage else None,
                      'outside': got.get('outside', [])})
    return sum(1 for x in spans if x['outside']), {'spans': spans, 'limits': lim, 'samples': samples, 'by': 'media-composition match-shots.mjs --stats'}


def cut_picture_detail(c, url, framing, timeline, size, read=None):
    """(count of cropped clips softer than the floor, detail) from the cut's own pictures at the cutter's sample places"""
    import picture_detail
    perceptual = c.get('brisque_max') is not None
    read = read or (lambda t, w, h: picture_detail.frames(url, [t], f'scale={w}:{h}', w, h, colour=perceptual)[0])
    start = {int(s['seg']): float(s['start']) for s in timeline}
    rule = {'floor': c['floor'], **{k: c[k] for k in ('blockiness_max', 'brisque_max') if c.get(k) is not None}}
    band = float(c.get('band_from', 0.6))
    clips, unmeasured = [], []
    for row in framing['clips']:
        if not row.get('samples'):
            continue
        if not (len(row['id']) == 2 and row['id'].isdigit()) or int(row['id']) not in start:
            unmeasured.append(row['id'])
            continue
        t0 = start[int(row['id'])]
        values = [picture_detail.measure(read(t0 + s['at_in_clip'], *size), s['box'], band, perceptual) for s in row['samples']]
        ok, why = picture_detail.judged(values, rule)
        times = [round(t0 + s['at_in_clip'], 3) for s in row['samples']]
        clips.append({'id': row['id'], 'layout': row.get('layout'), 'start_s': min(times), 'end_s': max(times), 'passes': ok, 'why': why,
                      'hf_share': [v['hf_share'] for v in values], 'blockiness': [v['blockiness'] for v in values],
                      **({'brisque': [v['brisque'] for v in values]} if perceptual else {})})
    return sum(1 for x in clips if not x['passes']), {'clips': clips, 'not_measured': unmeasured, 'floor': c['floor'], 'band_from': band}


COLOURS = {'black': (0, 0, 0), 'white': (255, 255, 255)}


def bar_fill(c, url, geometry, timeline, read=None):
    """(count of clips whose bars are not the format's fill, detail): each clip shown with bars (its picture's box in geometry.json
    smaller than the frame) read at samples places in the cut; its bars (the frame outside the picture's box, 4 px clear of it) must
    be a blurred copy of the picture (fill blur: their grey varies by at least min_texture, default 4, and they are not one flat
    colour) or the fill's colour (fill a colour: their mean within tolerance, default 12, of it on every channel)"""
    import picture_detail
    import numpy as np
    W, H = geometry['frame']['width'], geometry['frame']['height']
    read = read or (lambda t: picture_detail.frames(url, [t], f'scale={W}:{H}', W, H, colour=True)[0])
    fill = c['fill'] if isinstance(c['fill'], dict) else {'fill_mode': c['fill']}
    mode = str(fill.get('fill_mode') or fill.get('mode'))
    want = None if mode == 'blur' else (COLOURS.get(mode) or tuple(int(mode.lstrip('#')[i:i + 2], 16) for i in (0, 2, 4)))
    start = {int(s['seg']): (float(s['start']), float(s['start']) + float(s.get('dur', 0))) for s in timeline}
    n, texture, tol = int(c.get('samples', 2)), float(c.get('min_texture', 4)), float(c.get('tolerance', 12))
    clips, unmeasured = [], []
    for g in geometry['clips']:
        o = g['output']
        if o['w'] >= W - 1 and o['h'] >= H - 1:
            continue
        if not (len(g['id']) == 2 and g['id'].isdigit()) or int(g['id']) not in start:
            unmeasured.append(g['id'])
            continue
        a, b = start[int(g['id'])]
        times = [round(a + (b - a) * (k + 1) / (n + 1), 3) for k in range(n)]
        found = []
        for t in times:
            pic = read(t)
            mask = np.ones((H, W), bool)
            mask[max(0, int(o['y']) - 4):int(o['y'] + o['h']) + 4, max(0, int(o['x']) - 4):int(o['x'] + o['w']) + 4] = False
            bars = pic[mask]
            if not len(bars):
                continue
            mean = bars.mean(axis=0)
            spread = float((bars[:, 0] * 0.299 + bars[:, 1] * 0.587 + bars[:, 2] * 0.114).std())
            ok = spread >= texture if want is None else all(abs(m - w) <= tol for m, w in zip(mean, want))
            found.append({'at': t, 'mean_rgb': [round(float(v), 1) for v in mean], 'grey_spread': round(spread, 2), 'matches': ok})
        clips.append({'id': g['id'], 'start_s': round(a, 3), 'end_s': round(b, 3), 'matches': all(f['matches'] for f in found), 'samples': found})
    return sum(1 for x in clips if not x['matches']), {'fill': fill, 'clips': clips, 'not_measured': unmeasured,
                                                        'why': 'the bars, when there are bars, are the format row\'s fill and nothing else (no colour chosen in code, none tinted by the grade)'}


def measure(c, cut, ctx):
    """(value, detail) of one check's measure"""
    kind = c['measure']
    if kind == 'bar_fill':
        if not ctx.get('geometry'):
            raise Refused('bar_fill reads the cutter\'s geometry beside the cut (where each clip\'s picture sits); the request gives none')
        return bar_fill(c, cut.url, loaded(ctx['geometry'], 'geometry'), ctx['timeline'])
    if kind == 'picture_detail':
        if not ctx.get('framing'):
            raise Refused('picture_detail reads the cutter\'s framing beside the cut (where it sampled each cropped clip); the request gives none')
        return cut_picture_detail(c, cut.url, loaded(ctx['framing'], 'framing'), ctx['timeline'], (cut.probe()['width'], cut.probe()['height']))
    if kind == 'bars_where_fill_fits':
        if not ctx.get('geometry') or not ctx.get('framing'):
            raise Refused('bars_where_fill_fits reads the cutter\'s geometry and framing beside the cut; the request gives '
                          + ' and '.join(k for k in ('geometry', 'framing') if not ctx.get(k)) + ' not')
        return bars_where_fill_fits(loaded(ctx['geometry'], 'geometry'), loaded(ctx['framing'], 'framing'), ctx['timeline'],
                                    c.get('max_scale'))
    if kind == 'loudness_lufs':
        return cut.ebur()['lufs'], {}
    if kind == 'true_peak_db':
        return cut.ebur()['true_peak_db'], {}
    if kind == 'loudness_range_lu':
        return cut.ebur()['lra'], {}
    if kind == 'longest_silence_s':
        runs = cut.silences(c['below_db'], c.get('min_s', 0.1))
        return (round(max(r[1] for r in runs), 3) if runs else 0.0), {'below_db': c['below_db'], 'runs': [[round(a, 3), round(b, 3)] for a, b in runs]}
    if kind == 'probe':
        return cut.probe()[c['field']], {'field': c['field']}
    if kind == 'frame_gaps':
        fps = cut.probe()['fps']
        if not fps:
            raise Refused('frame_gaps needs a picture with a frame rate')
        r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', cut.url],
                           capture_output=True, text=True)
        if r.returncode:
            raise Refused(f'ffprobe could not list the picture times: {r.stderr.strip()[-300:]}')
        times = sorted(float(x.strip(',')) for x in r.stdout.split() if x.strip(',') not in ('', 'N/A'))
        gaps = [[round(a, 3), round(b - a, 4)] for a, b in zip(times, times[1:]) if b - a > 1.5 / fps]
        return len(gaps), {'gaps': gaps[:40], 'frames': len(times), 'frames_held': round(cut.probe()['duration_s'] * fps),
                           'why': 'a step between picture times longer than 1.5 frames is a dropped frame, wherever it is in the cut'}
    if kind == 'room_join':
        tl = ctx['timeline']
        if not tl:
            raise Refused('room_join needs the timeline')
        reach, need = c.get('reach_s', 0.5), c.get('min_quiet_s', 0.05)
        below, tone = room_tone(cut, c, ctx['cut_words'])
        lv = cut.levels()
        middle = lambda xs: sorted(xs)[len(xs) // 2]
        joins = []
        for i, s in enumerate(tl[1:], 1):
            at = s['start']
            before = [db for t, db in lv if at - reach <= t < at and db <= below]
            after = [db for t, db in lv if at <= t < at + reach and db <= below]
            if len(before) * LEVEL_FRAME_S < need or len(after) * LEVEL_FRAME_S < need:
                joins.append([s.get('seg', i), None, None, 'not enough quiet to read the room on ' + ('either side' if not before and not after else 'the earlier side' if len(before) * LEVEL_FRAME_S < need else 'the later side')])
                continue
            joins.append([s.get('seg', i), round(abs(middle(before) - middle(after)), 2), [round(max(0.0, at - reach), 3), round(at + reach, 3)], round(middle(before), 2), round(middle(after), 2)])
        measured = [j[1] for j in joins if j[1] is not None]
        return (max(measured) if measured else None), {
            'joins': joins, 'below_db': below, 'room_tone': tone, 'reach_s': reach,
            'how': 'at each join, the middle level of the quiet frames in reach_s before it against the same after it'}
    if kind == 'breath_s' and c.get('by', 'sound') == 'sound':
        tl = ctx.get('audio_segments', ctx['timeline'])
        if not tl:
            raise Refused('breath_s needs the timeline')
        if 'below_db' in c:
            raise Refused('breath_s by sound reads its threshold from the cut\'s own room tone (room_tone {percentile, margin_db}), '
                          'not below_db: a fixed silence line counts a room as sound')
        reach = c.get('reach_s', 0.25)
        below, tone = room_tone(cut, c, ctx['cut_words'])
        tone['smooth_s'] = c.get('smooth_s', 0.05)
        lv = cut.levels()
        # the average blurs each edge of a pause by half its window: quiet_runs gives that back to every run found
        runs = room_and_quiet.quiet_runs([db for _, db in lv], LEVEL_FRAME_S, below, c.get('min_s', 0.01), tone['smooth_s'], lv[0][0])
        gaps = []
        for i, s in enumerate(tl[1:], 1):
            value, where = room_and_quiet.join_quiet(runs, s['start'], reach)
            gaps.append([s.get('seg', i), value, where])
        return (min(g[1] for g in gaps) if gaps else None), {
            'gaps': gaps, 'by': 'sound', 'below_db': below, 'room_tone': tone, 'reach_s': reach,
            'how': 'at each join, the longest run of the cut\'s sound under its room tone plus margin that holds the join (else the longest within reach_s of it)'}
    if kind == 'words_vs_script' and ctx.get('cut_words'):
        return said_vs_script(c, cut, ctx)
    if kind in ('breath_s', 'longest_pause_s', 'words_vs_script'):
        words = cut.words()
        if not words:
            raise Refused('no words were heard in the cut')
    if kind == 'breath_s':
        tl = ctx.get('audio_segments', ctx['timeline'])
        if not tl:
            raise Refused('breath_s needs the timeline')
        sw = segment_words(tl, words)
        gaps = [[tl[i + 1].get('seg', i + 1), round(sw[i + 1][0]['start'] - sw[i][-1]['end'], 3)] for i in range(len(tl) - 1) if sw[i] and sw[i + 1]]
        return (min(g for _, g in gaps) if gaps else None), {'gaps': gaps, 'by': 'words (fallback)', 'edges': cut.bounds}
    if kind == 'longest_pause_s':
        end = cut.probe()['duration_s']
        stretches = [(round(max(0.0, words[0]['start']), 3), 0.0, words[0]['start'], 'before the first word')]
        stretches += [(round(b['start'] - a['end'], 3), a['end'], b['start'], f"between {a.get('text', '').strip()!r} and {b.get('text', '').strip()!r}")
                      for a, b in zip(words, words[1:])]
        stretches.append((round(max(0.0, end - words[-1]['end']), 3), words[-1]['end'], end, 'after the last word'))
        longest = max(stretches, key=lambda x: x[0])
        return longest[0], {'lead_in': stretches[0][0], 'tail': stretches[-1][0], 'at': [round(longest[1], 3), round(longest[2], 3)],
                            'what': longest[3], 'edges': cut.bounds}
    if kind == 'words_vs_script':
        spoken = ctx['spoken_forms']
        script = ctx['script']
        if not script:
            raise Refused('words_vs_script needs the timeline (its spoken beats) or a script')
        want = norm_words(' '.join(script) if isinstance(script, list) else script, spoken)
        heard = norm_words(' '.join(w.get('text', w.get('word', '')) for w in words), spoken)
        spots = []
        dist, missing, extra = word_diff(want, heard, spots)
        value = round(dist / max(1, len(want)), 4) if c.get('per_word') else dist
        # each heard token's word, by the tokens each word gives alone (a spoken form that joins words shifts it a little: then the
        # token's share of the words)
        owner = [k for k, w in enumerate(words) for _ in norm_words(w.get('text', w.get('word', '')), {})]
        if len(owner) != len(heard):
            owner = [min(len(words) - 1, j * len(words) // max(1, len(heard))) for j in range(len(heard))]
        at = sorted({(round(words[owner[j]]['start'], 3), round(words[owner[j]]['end'], 3)) for j in spots if 0 <= j < len(owner)})
        return value, {'script_from': ctx['script_from'], 'script_words': len(want), 'heard_words': len(heard), 'distance': dist,
                       'missing': missing[:40], 'extra': extra[:40], 'at': [list(x) for x in at[:40]], 'model': (cut.timer or {}).get('model'),
                       'spoken_forms': len(spoken)}
    if kind == 'overlay_seconds':
        follows = c.get('follows_speech')
        if follows is not None and not isinstance(follows, bool):
            raise Refused('overlay_seconds follows_speech is true or false')
        shown = overlay_spans(ctx['events'], set(c.get('types') or []), follows)
        unmarked = [e.get('id') for e in ctx['events'] if not follows_speech(e)[1] and follows_speech(e)[0]]
        if not shown:
            return None, {'overlays': 0, **({'unmarked': unmarked} if unmarked else {})}
        least = min(x[1] for x in shown)
        limit = c.get('at_least')
        return least, {'overlays': len(shown), 'shorter': [[i, s, round(a, 3), round(b, 3)] for i, s, a, b in shown if limit is not None and s < limit],
                       **({'follows_speech': follows} if follows is not None else {}), **({'unmarked': unmarked} if unmarked else {})}
    if kind == 'caption_sync':
        logical_events, projection_detail = projected_caption_events(ctx, cut)
        events = [e for e in logical_events if follows_speech(e)[0] and e.get('times') and 'out' in e]
        if not events:
            return None, {'captions': 0}
        fps = cut.probe()['fps'] or 30
        tol = c.get('tolerance_s', round(1 / fps, 4))
        # the words a caption is held to: the edit's own kept word times (cut_words: each word's source times, bounded by its own
        # sound, mapped through the edit to the cut), so the verdict is the same on every read; a model hearing the cut again
        # drifts 0.13-0.48 s and hears other words on identical sound (Dec 2 2026), so it is the reference only when no cut_words
        # are given, labelled so
        words_from = 'the edit' if ctx.get('cut_words') else 'the word timer (no cut_words given)'
        heard = ctx['cut_words'] if ctx.get('cut_words') else cut.words()
        lv = cut.levels()
        line, _ = room_and_quiet.room_line([db for _, db in lv], LEVEL_FRAME_S, [(w['start'], w['end']) for w in heard], lv[0][0])
        t0 = lv[0][0]

        heard_slack = c.get('line_slack_db', 2.0)

        def sounds_at(word):
            """whether the cut's sound rises over the line the edit read this word's edges over (cut_words' line_db: the span's own room
            line at the cut's level, from one definition with the cutter's edges; heard_slack dB allows for the master's loudness
            pass and the encode) within 0.1 s from its start; a word that carries no line is held to the cut's own room line"""
            a = word['start']
            at = word['line_db'] - heard_slack if word.get('line_db') is not None else line
            k0, k1 = max(0, int((a - t0) / LEVEL_FRAME_S)), int((a + 0.1 - t0) / LEVEL_FRAME_S) + 1
            return any(db >= at for _, db in lv[k0:k1])
        problems, groups_seen = [], 0
        for e in events:
            t, ends = e['times'], e.get('ends') or []
            words = (e.get('text') or '').split()
            groups = [(a, b) for a, b in caption_groups(e) if a < len(t)]
            windows = [(t[a], t[groups[n + 1][0]] if n + 1 < len(groups) else e['out']) for n, (a, b) in enumerate(groups)]
            for (a, b), (w0, w1) in zip(groups, windows):
                groups_seen += 1
                name = f"{e.get('id')}#{groups.index((a, b))}"
                said = [h for h in heard if bare(h.get('text', h.get('word', ''))) == bare(words[a]) and abs(h['start'] - t[a]) <= 0.5]
                if said:
                    near = min(said, key=lambda h: abs(h['start'] - t[a]))
                    if ctx.get('cut_words') and not sounds_at(near):
                        problems.append({'group': name, 'at': round(near['start'], 3), 'problem': f"no sound in the cut where its first word "
                                         f"{words[a]!r} starts ({round(near['start'], 3)}): the word is not heard there"})
                    elif abs(near['start'] - w0) > tol:
                        problems.append({'group': name, 'at': round(w0, 3), 'problem': f"shows {round(w0 - near['start'], 3)} s from its first word "
                                         f"{words[a]!r} as heard at {round(near['start'], 3)}"})
                else:
                    problems.append({'group': name, 'at': round(w0, 3), 'problem': f"its first word {words[a]!r} is not heard within 0.5 s"})
                last_end = ends[b] if b < len(ends) else (t[b] if b < len(t) else w1)
                if w1 + tol < last_end:
                    problems.append({'group': name, 'at': round(w1, 3), 'problem': f'leaves at {round(w1, 3)} before its last word ends at {round(last_end, 3)}'})
            first, out = windows[0][0], e['out']
            for h in heard:
                if first <= h['start'] < out and not any(w0 - tol <= h['start'] < w1 + tol for w0, w1 in windows):
                    problems.append({'group': e.get('id'), 'at': round(h['start'], 3), 'problem': f"no caption shows while {h.get('text', '')!r} is said"})
        return len(problems), {'captions': len(events), 'groups': groups_seen, 'tolerance_s': tol, 'words_from': words_from,
                               'room_line_db': line, 'problems': problems[:40],
                               **({'display_projections': projection_detail} if projection_detail else {})}
    if kind == 'span_picture':
        return span_picture(c, cut, ctx)
    if kind == 'inside_zone':
        zone, boxes = c['zone'], c['boxes']
        if isinstance(zone, dict) and 'x0' in zone:  # a rect {x0, x1, y0, y1}, as a platform safe-zone row keeps it
            zone = {'left': zone['x0'], 'right': zone['x1'], 'top': zone['y0'], 'bottom': zone['y1']}
        outside, seen = [], 0
        for e in ctx['events']:
            model = boxes.get(e.get('type'))
            if not model:
                continue
            seen += 1
            b = box_of(e, model)
            off = [s for s in ('left', 'top') if s in b and b[s] < zone[s]] + [s for s in ('right', 'bottom') if s in b and b[s] > zone[s]]
            if off:
                outside.append({'id': e.get('id'), 'box': {k: round(v, 1) for k, v in b.items()}, 'sides': off,
                                **({'at': e['at']} if 'at' in e else {}), **({'out': e['out']} if 'out' in e else {})})
        return len(outside), {'boxes': seen, 'outside': outside, 'zone': zone,
                              'not_measured': sorted({s for m in boxes.values() for s in ('left', 'top', 'right', 'bottom') if s not in m})}
    raise Refused(f"measure {kind!r} is not one this program reads (see its usage)")


def said_vs_script(c, cut, ctx):
    """words_vs_script when the edit gives its own words (cut_words): the cut's words are known by construction, so the script is
    compared with them and each of them is found in the cut's sound by its energy, with no model hearing the cut again (Dec 2
    2026: two passes of a model on one plan gave 15 and 16, "pull" against "pulled" and short words dropped or added). The value
    counts only what is wrong: a script word the edit does not say (missing), a word the edit says with no sound under it in the
    cut (unheard), and each line-end tic the edit keeps (tics: the row's tic phrases, matched as tokens, after , . ? ! or ;)."""
    spoken, script = ctx['spoken_forms'], ctx['script']
    if not script:
        raise Refused('words_vs_script needs the timeline (its spoken beats) or a script')
    said = ctx['cut_words']
    want = norm_words(' '.join(script) if isinstance(script, list) else script, spoken)
    have = norm_words(' '.join(w.get('text', '') for w in said), spoken)
    dist, missing, extra = word_diff(want, have)
    lv = cut.levels()
    line, _ = room_and_quiet.room_line([db for _, db in lv], LEVEL_FRAME_S, [(w['start'], w['end']) for w in said], lv[0][0])
    t0 = lv[0][0]
    unheard = []
    for w in said:
        k0, k1 = max(0, int((w['start'] - t0) / LEVEL_FRAME_S)), int((w['end'] - t0) / LEVEL_FRAME_S) + 1
        if not any(db >= line for _, db in lv[k0:k1]):
            unheard.append({'word': w.get('text'), 'start': round(w['start'], 3), 'end': round(w['end'], 3)})
    tics = []
    phrases = [norm_words(t, {}) for t in (c.get('tics') or [])]
    toks = [norm_words(w.get('text', ''), {}) for w in said]
    for i in range(1, len(said)):
        before = (said[i - 1].get('text') or '').strip()
        if before[-1:] not in ',.?!;':
            continue
        for ph in phrases:
            got, j = [], i
            while j < len(said) and len(got) < len(ph):
                got += toks[j]
                j += 1
            nxt = (said[j].get('text') or '').strip() if j < len(said) else ''
            last = (said[j - 1].get('text') or '').strip()
            if got == ph and (not nxt or nxt[:1].isupper() or last[-1:] in ',.?!;'):
                tics.append({'tic': ' '.join(ph), 'start': round(said[i]['start'], 3), 'end': round(said[j - 1]['end'], 3)})
                break
    value = len(missing) + len(unheard) + len(tics)
    if c.get('per_word'):
        value = round(value / max(1, len(want)), 4)
    at = [[x['start'], x['end']] for x in unheard + tics]
    return value, {'script_from': ctx['script_from'], 'words_from': 'the edit', 'script_words': len(want), 'edit_words': len(have),
                   'missing': missing[:40], 'unheard': unheard[:40], 'tics': tics[:40], 'said_not_in_script': extra[:40],
                   'at': at[:40], 'room_line_db': line, 'spoken_forms': len(spoken),
                   'how': 'the script against the edit\'s own words; each of them found in the cut\'s sound by its energy; tics kept counted'}


def judged(value, relation, limit):
    if value is None or limit is None:
        return None
    if relation == 'at_least':
        return value >= limit
    if relation == 'at_most':
        return value <= limit
    if relation == 'equals':
        return value == limit
    if relation == 'one_of':
        return value in limit
    target, tol = limit
    return abs(value - target) <= tol + 1e-9


def load_check(raw, rows):
    """one check as it is measured: its fields read against its measure's, its rows read from the rows; the Refused saying why when it cannot be"""
    try:
        why = fields_problem(raw)
        if why:
            raise Refused(why)
        return {k: from_rows(v, rows) for k, v in raw.items()}
    except Refused as err:
        return err


def run(req, work):
    t0 = time.monotonic()
    rows = req.get('rows') or {}
    checks = req.get('checks')
    if not isinstance(checks, list) or not checks:
        raise Refused('the request needs checks: [{id, measure, <relation>: limit}]')
    timeline_data = loaded(req.get('timeline'), 'timeline') or []
    timeline = timeline_data.get('segments') if isinstance(timeline_data, dict) else timeline_data
    audio_segments = timeline_data.get('audio_segments', timeline) if isinstance(timeline_data, dict) else timeline
    if not isinstance(timeline, list) or any(not isinstance(s, dict) for s in timeline):
        raise Refused('timeline needs a segment list, or an object with a segments list')
    if not isinstance(audio_segments, list) or any(not isinstance(s, dict) for s in audio_segments):
        raise Refused('timeline.audio_segments needs a list of actual audio placement objects')
    spec = loaded(req.get('spec'), 'spec') or {}
    if timeline:
        # the cut's own beats: a timeline segment is a stretch of recording or a voiced line, so its text is spoken; a plan's
        # on-screen words (a pill, a card) never are, so a script given beside a timeline is not used
        script, script_from = [s.get('text', '') for s in timeline if s.get('spoken', True)], 'timeline'
    else:
        script, script_from = req.get('script'), 'script'
        if script is None:
            script, script_from = '', 'none'
    ctx = {'timeline': timeline, 'audio_segments': audio_segments, 'events': spec.get('events', []),
           'spec': spec, 'spec_input': req.get('spec'),
           'caption_stream_projections': timeline_data.get('caption_stream_projections') if isinstance(timeline_data, dict) else None,
           'timeline_base': Path(req['timeline']).parent if isinstance(req.get('timeline'), str) else None, 'script': script, 'script_from': script_from,
           'cut_words': (loaded(req.get('cut_words'), 'cut_words') or {}).get('words') if isinstance(loaded(req.get('cut_words'), 'cut_words'), dict)
           else loaded(req.get('cut_words'), 'cut_words'),
           'spoken_forms': from_rows(req.get('spoken_forms') or {}, rows), 'geometry': req.get('geometry'), 'framing': req.get('framing')}
    if 'words' in req:
        raise Refused('the request hands in words: the cut is always word-timed here (see word_timer), never by a word file')
    # every check is read before the cut is opened: its fields against its measure's, its rows from the rows, so a renamed key or a
    # missing row is named at load, for that check alone
    loaded_checks = {id(raw): load_check(raw, rows) for raw in checks if isinstance(raw, dict)}
    cut = Cut(req, work)
    out = []
    try:
        for raw in checks:
            started = time.monotonic()
            rel = [r for r in RELATIONS if isinstance(raw, dict) and r in raw]
            try:
                if not isinstance(raw, dict) or not raw.get('id') or not raw.get('measure') or len(rel) != 1:
                    raise Refused(f'the check needs id, measure and exactly one of {", ".join(RELATIONS)}: {json.dumps(raw)[:160]}')
                c = loaded_checks[id(raw)]
                if isinstance(c, Refused):
                    raise c
                if c[rel[0]] is None:
                    raise Refused('no limit set: the row holds no limit for this check')
                value, detail = measure(c, cut, ctx)
            except (Refused, KeyError, TypeError, ValueError, IndexError) as err:
                # one check that cannot be measured never stops the others
                why = str(err) if isinstance(err, Refused) else f'{type(err).__name__}: {err}'
                out.append({'id': raw.get('id') if isinstance(raw, dict) else None, 'measure': raw.get('measure') if isinstance(raw, dict) else None,
                            'value': None, 'relation': rel[0] if len(rel) == 1 else None, 'limit': None, 'passed': None,
                            'not_run': why, 'took_s': round(time.monotonic() - started, 3)})
                continue
            ok = judged(value, rel[0], c[rel[0]])
            out.append({'id': c['id'], 'measure': c['measure'], 'value': value, 'relation': rel[0], 'limit': c[rel[0]],
                        'passed': ok, 'detail': detail, 'took_s': round(time.monotonic() - started, 3),
                        **({'not_judged': 'nothing of this kind in the cut'} if ok is None else {})})
            if ok is False:
                # a failed check says where: the measure's own places, else the whole cut
                try:
                    length = cut.probe()['duration_s']
                except (Refused, KeyError, TypeError, ValueError):
                    length = None
                out[-1]['where'] = [{'what': w, 'start_s': a, 'end_s': b} for w, a, b in places(c['measure'], detail, length)]
        files = cut.files_bytes()
    finally:
        cut.close()
    not_run = [x['id'] for x in out if 'not_run' in x]
    return {'cut': req.get('cut'), 'passed': not not_run and all(x['passed'] is not False for x in out), 'checks': out, 'not_run': not_run,
            'took_s': round(time.monotonic() - t0, 3), **({'files': files} if files else {}), **({'word_timer': cut.timer} if cut.timer else {})}


# The measure's answers as a checker report, for a gate that takes a checker's report and nothing typed by hand. The report is
# {"_check": {check_pins: {check: pin}, config_overridden: false}, "<the cut's path>": {"<check id>": [{status, message, t?, t_end?, data?}]}}:
# a failed check is a FAIL finding (value, limit, and where in the cut when the measure knows), a check that did not run or had
# nothing to judge is a WARN finding with data.not_measured (the gate then lists its rule as unanswered, never as passed), a passed
# check is an INFO note. A check's pin is the BLAKE3 of its definition as the request gives it and with its rows read, the word
# timer's settings for a check that hears the cut, and the bytes of this program (and of the word timer for such a check), so a
# changed limit, a changed row or a changed measure gives a new pin.
META_KEY = '_check'
NEEDS_WORDS = ('breath_s', 'longest_pause_s', 'words_vs_script', 'caption_sync')
RELATION_WORDS = {'at_least': 'at least', 'at_most': 'at most', 'equals': 'equal to', 'one_of': 'one of', 'within': 'within [target, tolerance]'}


def blake3_hex(*parts):
    try:
        import blake3
    except ImportError:
        raise Refused('the check pins are BLAKE3: this python has no blake3 module (pip install blake3)')
    h = blake3.blake3()
    for part in parts:
        h.update(len(part).to_bytes(8, 'big'))
        h.update(part)
    return h.hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), default=str).encode()


def check_pins(req):
    """{check id: pin} for every check in the request: no cut is opened, nothing is measured"""
    checks = req.get('checks')
    if not isinstance(checks, list) or not checks:
        raise Refused('the request needs checks: [{id, measure, <relation>: limit}]')
    rows = req.get('rows') or {}
    code, timer_code = Path(__file__).read_bytes() + QUIET.read_bytes(), WORDTIME.read_bytes() if WORDTIME.is_file() else b''
    pins = {}
    for raw in checks:
        if not isinstance(raw, dict) or not raw.get('id'):
            continue
        if raw['id'] in pins:
            raise Refused(f'two checks are named {raw["id"]!r}: a check is told apart by its id')
        read = load_check(raw, rows)
        context = {}
        if raw.get('measure') in NEEDS_WORDS:
            try:
                timer = {k: from_rows(v, rows) for k, v in (req.get('word_timer') or {}).items() if k != 'python'}
                context['word_timer'] = {'model': DEFAULT_MODEL, **timer}
                if raw['measure'] == 'words_vs_script':
                    context['spoken_forms'] = from_rows(req.get('spoken_forms') or {}, rows)
            except Refused as err:
                context['unreadable'] = str(err)
        if raw.get('measure') == 'caption_sync':
            try:
                timeline = loaded(req.get('timeline'), 'timeline')
                entries = timeline.get('caption_stream_projections') if isinstance(timeline, dict) else None
                if entries is not None:
                    context['caption_stream_projections'] = [{k: v for k, v in e.items() if k not in ('projection', 'progression')}
                                                             for e in caption_projection_files(entries, Path(req['timeline']).parent if isinstance(req.get('timeline'), str) else None)]
            except Refused as err:
                context['caption_projection_unreadable'] = str(err)
        definition = {'as_given': raw, 'read': {'not_run': str(read)} if isinstance(read, Refused) else read, 'context': context}
        measured_by = timer_code if raw.get('measure') in NEEDS_WORDS else (PICTURES.read_bytes() if raw.get('measure') == 'span_picture' and PICTURES.is_file() else b'')
        pins[raw['id']] = blake3_hex(b'measure-a-cut check pin 1', canonical(definition), code, measured_by)
    return pins


def places(kind, detail, length=None):
    """[(what, t, t_end)] where a failed check's trouble is in the cut: the measure's own places, else (a measure of the whole cut:
    loudness, peak, a probe field) the whole cut, from 0 to its length"""
    found = places_of(kind, detail)
    if not found and length:
        return [('the whole cut', 0.0, round(length, 3))]
    return found


def places_of(kind, detail):
    try:
        if kind == 'longest_pause_s' and detail.get('at'):
            return [(f"{detail.get('what', 'a stretch')} without a word", detail['at'][0], detail['at'][1])]
        if kind == 'words_vs_script' and detail.get('at'):
            return [('a word differs from the script', a, b) for a, b in detail['at']]
        if kind == 'overlay_seconds' and detail.get('shorter'):
            return [(f'{x[0]} is up {x[1]} s', x[2], x[3]) for x in detail['shorter'] if len(x) > 3]
        if kind == 'inside_zone' and detail.get('outside'):
            return [(f"{x['id']} crosses the zone's {', '.join(x['sides'])}", x.get('at'), x.get('out')) for x in detail['outside']]
        if kind == 'span_picture':
            return [(f"segment {x['seg']}: {'; '.join(x['outside'])}", x['start_s'], x['end_s']) for x in detail.get('spans', []) if x['outside']]
        if kind == 'caption_sync':
            return [(f"{p.get('group')}: {p['problem']}", p['at'], None) for p in detail.get('problems', [])]
        if kind == 'bar_fill':
            return [(f"{x['id']}'s bars are not the fill: " + ', '.join(f"{s['mean_rgb']} spread {s['grey_spread']}" for s in x['samples'] if not s['matches']),
                     x['start_s'], x['end_s']) for x in detail.get('clips', []) if not x['matches']]
        if kind == 'picture_detail':
            return [(f"{x['id']} ({x['layout']}) looks soft: {x['why']}", x['start_s'], x['end_s']) for x in detail.get('clips', []) if not x['passes']]
        if kind == 'bars_where_fill_fits':
            return [(f"{x['id']} is shown with bars; {x['fill_layout']} holds the whole movement at {x['fill_zoom']}x", x['start_s'], x['end_s'])
                    for x in detail.get('clips', [])]
        if kind == 'frame_gaps':
            return [(f'the picture steps {d} s after {t} s', t, round(t + d, 4)) for t, d in detail.get('gaps', [])]
        if kind == 'longest_silence_s' and detail.get('runs'):
            a, d = max(detail['runs'], key=lambda r: r[1])
            return [(f'a silence of {d} s', a, round(a + d, 3))]
        if kind == 'room_join':
            spans = [j for j in detail.get('joins', []) if j[1] is not None]
            if spans:
                j = max(spans, key=lambda j: j[1])
                return [(f'the room level steps {j[1]} dB across the join of segment {j[0]}', j[2][0], j[2][1])]
        if kind == 'breath_s':
            spans = [g for g in detail.get('gaps', []) if len(g) > 2 and g[2]]
            if spans:
                g = min(spans, key=lambda g: g[1])
                return [(f'the join of segment {g[0]} has a breath of {g[1]} s', g[2][0], g[2][1])]
    except (KeyError, TypeError, ValueError, IndexError):
        pass
    return []


def checker_report(req, result, pins):
    """the measure's result as a checker report (see above)"""
    cut = req.get('cut')
    key = os.path.realpath(cut) if isinstance(cut, str) and not IDENTITY.match(cut) and Path(cut).is_file() else cut
    findings = {}
    for x in result['checks']:
        name = x.get('id')
        if not name:
            continue
        shown = f"{name}: {x['measure']} measured {x['value']}, limit {RELATION_WORDS.get(x['relation'], x['relation'])} {x['limit']}"
        base = {'check': name, 'measure': x['measure'], 'value': x['value'], 'limit': x['limit'], 'relation': x['relation']}
        if 'not_run' in x:
            out = [{'status': 'WARN', 'message': f"{name}: not measured: {x['not_run']}", 'data': {'not_measured': True, 'why': x['not_run'], **base}}]
        elif x['passed'] is None:
            why = x.get('not_judged', 'nothing was measured')
            out = [{'status': 'WARN', 'message': f'{name}: not measured: {why}', 'data': {'not_measured': True, 'not_judged': why, **base}}]
        elif x['passed']:
            out = [{'status': 'INFO', 'message': shown, 'data': base}]
        else:
            where = [(w['what'], w['start_s'], w['end_s']) for w in x['where']] if x.get('where') else places(x['measure'], x.get('detail') or {})
            t, t_end = (where[0][1], where[0][2]) if where else (None, None)
            out = [{'status': 'FAIL', 'message': shown + (f': {where[0][0]}' if len(where) == 1 else ''), 't': t, 't_end': t_end,
                    'data': {**base, 'detail': x.get('detail')}}]
            if len(where) > 1:
                out += [{'status': 'FAIL', 'message': f'{name}: {what}', 't': a, 't_end': b, 'data': base} for what, a, b in where]
        findings[name] = findings.get(name, []) + [{k: v for k, v in f.items() if v is not None} for f in out]
    return {META_KEY: {'check_pins': {n: pins[n] for n in findings if n in pins}, 'config_overridden': False}, key: findings}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('command', nargs='?', choices=['pins'], help='pins: print {check: pin} as one JSON line and measure nothing')
    ap.add_argument('--request', help='the request file (default: one JSON object on stdin)')
    ap.add_argument('--work', help='a folder for the word times (default: a temporary folder)')
    ap.add_argument('--checker-report', help='also write the result as a checker report (see check_pins) to this file')
    a = ap.parse_args(argv)
    if a.command == 'pins':
        try:
            print(json.dumps(check_pins(json.loads(Path(a.request).read_text() if a.request else sys.stdin.read()))))
        except (Refused, json.JSONDecodeError, KeyError, TypeError, OSError) as err:
            print(f'{type(err).__name__}: {err}', file=sys.stderr)
            return 2
        return 0
    try:
        req = json.loads(Path(a.request).read_text() if a.request else sys.stdin.read())
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(a.work or tmp)
            work.mkdir(parents=True, exist_ok=True)
            pins = check_pins(req) if a.checker_report else None
            result = run(req, work)
            if a.checker_report:
                Path(a.checker_report).write_text(json.dumps(checker_report(req, result, pins), indent=1))
    except (Refused, json.JSONDecodeError, KeyError, TypeError) as err:
        print(json.dumps({'result': {'error': f'{type(err).__name__}: {err}' if not isinstance(err, Refused) else str(err)}}))
        return 2
    for x in result['checks']:
        mark = 'PASS' if x['passed'] else ('NOT_RUN' if 'not_run' in x else 'NOT_JUDGED' if x['passed'] is None else 'FAIL')
        print(f"{mark:12} {x['id']}: {x['value']} ({x['relation']} {x['limit']})", file=sys.stderr)
    print(json.dumps({'result': result}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
