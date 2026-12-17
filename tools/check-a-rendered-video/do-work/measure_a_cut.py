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
  timeline     the cutter's timeline.json (a path or the list): [{seg, kind, text, start, dur}], seconds in the cut
  spec         the overlay spec the cutter wrote (a path or the object): {events: [{type, id, at, out, pos, height, bottom, times, group}]},
               or the overlay renderer's request that drew the cut's overlay ({spec: that spec or its path, settings, ...}); a spec in
               any other shape makes the checks that read overlays not run, named, never "nothing of this kind in the cut"
  cut_words    the edit's own words in the cut's seconds (a path or the JSON): [{text, start, end, line_db?}] or {words: [...]} (the
               cutter's words.json); read by caption_sync, breath_s and room_join. A word without text, start and end makes those
               checks not run, named
  files        the version's file map (its path or the JSON): read by grade_files_not_held_by_identity, else the <stem>.files.json beside <stem>.edit.json
  framing_reasons  [{segments: [span ids], why}]: the plan's reason a recording is shown at more than one framing (a wide then a close as a beat),
               read by same_recording_framing with each span's own `framing.why`
  version_plan the plan the version was cut from (its plan.json, the path or the JSON): each segment's `composition` is the reason its recording is
               shown at its framing, read by same_recording_framing
  timings      the run's timings.jsonl (its path, or the rows): read by render_seconds_per_second
  geometry, framing, edit  the cutter's geometry.json, framing.json and edit.json (paths or the JSON); framing and edit are read
               beside geometry.json when not given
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
  stage        optional: 'preview' (the cut the person looks at) or 'final' (the cut as delivered): only the checks rows.stages names for it,
               and those it names no stage for, run; the answer names the ones left for the other stage
  reuse        optional {folder}: where measured answers are kept and reused (default the run's work place, WF_WORK_PLACE, under
               .kept-results/measure-a-cut; with neither, nothing is kept). A check is reused while its pin, the cut's bytes and the
               inputs beside it are unchanged; span_picture reuses each segment whose recipe (its timeline entry, edit spine segments,
               encode, overlays and geometry in its window) is unchanged. A reused answer carries reused_from, its key (see Kept)
  checks       [{id, measure, <relation>: limit, ...the measure's own fields}]: the format's measurable checks, as DATA
               relation: at_least, at_most, equals, one_of, or within [target, tolerance];
               a limit (or any field) may be {"row": "loudness.true_peak_max_db"}: read from rows, so a number has one home
               (a number a row keeps as text, "0.3", is read as the number); a check whose limit is null is not run, "no
               limit set". Each check's fields are read at load against the fields its measure reads (FIELDS, one name each):
               a field it does not read, a field it needs, or a row the rows lack makes that check not run, named

Measures (the field each reads):
  render_seconds_per_second   (phase or step) seconds of render for each second of the piece: the ms of every timings phase whose `what` matches the
                       regular expression `phase`, over the cut's length (render_and_grade.py)
  edit_opens_as_tracks   (export?, source_metadata?) problems found reading the edit's OpenTimelineIO export back against the edit: its picture track by segment id and
                       length, each source in-point, and a track for each overlay, music bed and narration row that names a file; the export is made by
                       media-composition export-editor-timeline.mjs unless `export` names the .otio a version keeps (edit_tracks.py)
  grade_files_not_held_by_identity   (identity) grade files the edit opens that it does not hold by a Files identity matching `identity`
                       (render_and_grade.py)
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
  air_shortened_s      the most seconds any of the person's pauses is shorter in the cut than in the recording it was cut from
                       (air_kept.py): at each join of two of the edit's narration rows that play one file, or two files of one
                       recording, the gap between the two words as heard in the played file (the same word timer, its own sound
                       edges) less the same gap as heard in the cut. Reads edit (its audio_graph.narration rows; a row's artifact is
                       read where the edit names it, a relative name beside the edit file). edge_s (default 0.15) is how far a cut
                       word's edge may sit from the same word's edge in the file; named lists cut seconds of joins the person's own
                       words ask to close. A join whose recorded stretch holds a heard word (removed speech, judged by its own rule)
                       or lies outside the played files is listed in detail.removed_speech or detail.not_measured, never counted as
                       kept; a cut with no join inside one recording is the empty set. The person's air stays (Dec 11 2026: "not
                       cuting out every single second oor micro seondcond of air time")
  room_join            the biggest drop or rise in the room's own level across a join of timeline segments: at each join, the middle
                       (median) level of the cut's quiet frames (under its room tone plus margin, as breath_s reads it) in the reach_s
                       (default 0.5 s) before the join against the same after it; value is the largest difference in dB over the joins
                       measured (a join with fewer than min_quiet_s, default 0.05, of quiet on a side is listed, not measured)
  longest_pause_s      the longest stretch without a word: the lead-in, each pause between words, and the tail; detail.at is
                       where the longest is
  (every failed check carries where: [{what, start_s, end_s}], the places its measure found, else the whole cut)
  words_vs_script      what the cut says against what it was meant to say: the word edit distance between the script and the words
                       heard in the cut's final mix (always heard, cut_words or not: the edit's words say what was meant, not what
                       is there; Dec 9 2026, an edit's words built from its caption timings matched the script by construction),
                       listing missing and extra words and each line-end tic heard (tics: the row's phrases), both rewritten
                       by spoken_forms first (gonna = going to), then every number as digits on both sides (one = 1, first
                       = 1st = 1, twenty twenty six = two thousand twenty six = 2026, three point five = 3.5); detail.at holds each difference's time; per_word: true compares the distance divided by the script's word
                       count. The words are heard by the word timer's model (default auto, the model the
                       source recordings are timed with), named in detail.model. When every word heard in the cut is the
                       person's recorded voice (the edit's narration rows that name their recording, or play it with role
                       voice: said_words.py), the cut is held to what he said in the stretches it plays, heard by the same
                       timer, not to the outline: only a word the edit clipped, dropped or added differs (within
                       said_words.EDGE_S of a stretch's start or end, where it cuts; a word heard differently further
                       inside is the timer, in detail.heard_differently_inside_a_stretch), and the outline's
                       differences are listed in detail.outline, never counted (grade_rule:speech-the-person-said-stays-
                       unless-they-name-it; Dec 15 2026, an uncut take failed 8 for words he said); detail.against says which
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
  same_recording_framing  how many recordings are shown at more than one framing: every clip of one recording (an upscaled
                       stand-in counted as the recording it was made from, by the cutter's framing.json) must fill the same share
                       of the frame (geometry.json output box) within tolerance (default 0.02). Reads the request's geometry,
                       framing and edit (paths or the JSON; framing.json and edit.json beside geometry.json when not given).
                       same_recording.py. Why (Dec 4 2026, a short-form cut, v21): one recording was fitted with bars, cropped at
                       1.1x and filled at 1.78x in one cut
  same_recording_look  how many recordings are shown with more than one look: each moving clip of a recording read by
                       match-shots.mjs --stats inside its picture box (as span_picture reads), median L*, chroma and cast; the
                       clips' spread must stay within tolerance {median_L, chroma, cast}. same_recording.py. Why (the same cut):
                       a recording graded in one span showed ungraded after the cut
  text_on_screen       how many words on screen break the check's patterns: forbid [regex] (never shown), label {when, must}
                       (a part label reads only "Part N"), opening {within_s, max_words} (no title card before the piece
                       starts), allow [regex]; the words are the overlay spec's and the cut's own frames read by tesseract or, with reader vision, by the computer's Vision text recognition (so a
                       marker burned into a source clip is found). on_screen_text.py. Why (the same cut): a 0.5x speed label
                       burned into a matched comparison was published

Each check is measured on its own: a check that cannot be measured (a field it lacks, a row the rows do not hold, words never
heard) comes back with passed null and not_run naming why, and every other check is still measured (Dec 2 2026: one breath
check without a threshold refused a whole cut, loudness and true peak with it). A check whose kind the cut holds none of (no
timed overlay, no caption), its overlay spec read, is met: passed true, value null, and empty_set saying so (an empty set breaks
no limit); handed no spec, it is not run, because what the cut holds was never read. passed is true only when every check was
measured and none failed; not_run lists the checks that were not. Exit 0 whenever it measured the cut, whether the checks
passed or failed (a failed check is an answer about the cut, for the step after it to route); exit 2 only when it could not
measure the cut at all (a request it cannot read, a cut it cannot open, a stream that did not start). The last line is
{"result": {...}}: {passed, checks: [{id, measure, value, limit, relation, passed, detail | not_run}], not_run, took_s, cut},
or {"result": {"error": ...}} with exit 2.
"""
import argparse
import hashlib
import json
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
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = Path(__file__).resolve().parent
TOOLS = HERE.parents[1]
STREAM = TOOLS / 'live-namespace' / 'do-work' / 'files-stream.mjs'
WORDTIME = TOOLS / 'audio-transcription' / 'do-work' / 'wordtime.py'
PICTURES = TOOLS / 'media-composition' / 'do-work' / 'match-shots.mjs'
QUIET = TOOLS / 'audio-transcription' / 'do-work' / 'room_and_quiet.py'
sys.path.insert(0, str(QUIET.parent))
from tool_python import tool_python  # noqa: E402  (the hearing road's own Python)
import room_and_quiet  # noqa: E402  (what counts as quiet: one definition, the cutter's joins call it too)
from drawn_spec import NotASpec, drawn_spec, follows_speech  # noqa: E402  (the spec a cut's overlay was drawn with: one reader, the render check's too)
import cut_timeline  # noqa: E402  (the cutter's timeline and its joins: one reader, the render check's too)
from words_against_script import align, norm_words, word_diff  # noqa: E402  (what was said against what was meant: one comparison, the render check's too)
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
    'air_shortened_s': ((), ('edge_s', 'named')),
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
    'same_recording_framing': ((), ('tolerance',)),
    'same_recording_look': (('tolerance',), ('boxes', 'samples', 'edge_s', 'min_s')),
    'text_on_screen': ((), ('forbid', 'label', 'opening', 'allow', 'read', 'every_s', 'min_conf', 'reader')),
    'render_seconds_per_second': ((), ('phase', 'step')),
    'grade_files_not_held_by_identity': (('identity',), ()),
    'edit_opens_as_tracks': ((), ('export', 'source_metadata')),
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


# a measure's value when the cut holds nothing of the kind it measures, its spec read: the check is met with nothing to measure
NONE_OF_THIS_KIND = object()


def loaded(value, what):
    """a field given as a path or as the JSON itself"""
    if value is None or isinstance(value, (list, dict)):
        return value
    path = Path(value)
    if not path.is_file():
        raise Refused(f'{what} {value!r} is neither the JSON nor a file')
    return json.loads(path.read_text())


def overlay_events(value):
    """the overlay events the cut was drawn with, read by drawn_spec (the cutter's overlay spec or the overlay renderer's request that drew
    it); [] when no spec is handed. A spec in any other shape is refused by name, never read as a cut with nothing on it (Dec 9 2026: cut
    1f:a4f6a8bc's edit handed its renderer request, whose events sit under spec, and its 10 caption events (41 word groups) were read as
    "0 overlays / 0 captions found")"""
    if value is None:
        return []
    try:
        return drawn_spec(value)['events']
    except NotASpec as err:
        raise Refused(str(err))


def none_of_this_kind(ctx, detail):
    """the answer of a measure whose set is empty on this cut: met (an empty set breaks no limit), when the spec that would hold the set was
    read; a cut handed no spec has not shown that it holds none, so the check is not run (Dec 9 2026: a cut with no timed text overlay came
    back passed null, its verdict was written failed and the piece gate refused a cut that broke nothing)"""
    handed(ctx, 'events')
    if not ctx['spec_handed']:
        raise Refused('no overlay spec was handed, so what the cut holds on screen was not read')
    return NONE_OF_THIS_KIND, detail


def edit_words(value):
    """the edit's own words in the cut's seconds, [{text, start, end, line_db?}] (the cutter's words.json {words: [...]} or the list), or None
    when none are handed. Words in any other shape are refused by name, never read as no words (Dec 9 2026: cut 1f:a4f6a8bc's words.json
    held {word, start, end} and was read as 0 words)"""
    words = loaded(value, 'cut_words')
    if isinstance(words, dict):
        words = words.get('words')
    if words is None:
        return None
    number_ = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)  # noqa: E731
    bad = [w for w in words if not (isinstance(w, dict) and isinstance(w.get('text'), str) and number_(w.get('start')) and number_(w.get('end')))] \
        if isinstance(words, list) else [words]
    if bad:
        raise Refused(f"cut_words are the edit's words [{{text, start, end}}] in the cut's seconds; {len(bad)} are not, the first "
                      f'{json.dumps(bad[0])[:120]}')
    return words


def handed(ctx, key):
    """a part of the request a measure reads, or the Refused saying why it was handed in a shape this program does not read: only the
    checks that read it are not run"""
    if isinstance(ctx[key], Refused):
        raise ctx[key]
    return ctx[key]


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
        self.req, self.work, self.stream, self._recordings = req, work, None, {}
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
        self._levels, self._words_error, self._file_words = None, None, {}

    def sound(self):
        """the cut's sound as decoded samples (float wav at its own rate and channels), read from the cut once: every sound measure
        and the word timer read this, so a cut read over the Files stream is read one time, not once per measure"""
        if self._sound is None:
            out = self.work / 'cut-sound.wav'
            r = subprocess.run([FFMPEG, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', self.url, '-vn', '-map', '0:a:0',
                                '-c:a', 'pcm_f32le', str(out)], capture_output=True, text=True)
            if r.returncode or not out.is_file():
                raise Refused(f'the cut\'s sound could not be read: {r.stderr.strip()[-300:]}')
            self._sound = str(out)
        return self._sound

    def open_stream(self, identity):
        self.stream, self.base = self.start_stream(identity)
        return self.base + identity

    def start_stream(self, identity):
        """(process, base address) of a local Files stream serving one identity, under the request's files_stream caller"""
        spec = self.req.get('files_stream') or {}
        # a label is a lead's to release: a request that names none is refused, never given one of this tool's own
        if not (spec.get('options') or {}).get('caller'):
            raise Refused('caller_not_named: files_stream.options.caller is needed; a lead releases the label it reads under')
        argv = [str(a) for a in spec['argv']] if spec.get('argv') else [shutil.which('node') or 'node', str(STREAM)]
        if not spec.get('argv') and not STREAM.is_file():
            raise Refused(f'a Files identity is read through {STREAM} (the Workshop tool live-namespace, beside this tool)')
        env = {**os.environ, **{str(k): str(v) for k, v in (spec.get('env') or {}).items()}}
        stream = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env)
        named = spec.get('options') or {}
        stream.stdin.write(json.dumps({'identities': [identity], **named}) + '\n')
        stream.stdin.flush()
        answer = stream.stdout.readline().strip() if select.select([stream.stdout], [], [], 45)[0] else ''
        if not answer.startswith('http://127.0.0.1:'):
            self.end(stream)
            raise Refused('the local Files stream did not start')
        return stream, answer

    def heard_in_recording(self, identity, start, end):
        """the words heard in the recording `identity` (a Files identity) from its second start to end, in the recording's own seconds,
        read as byte ranges through a Files stream and timed by the same word timer as the cut's words; each stretch is heard once"""
        key = (identity, round(start, 3), round(end, 3))
        if key not in self._file_words:
            if identity not in self._recordings:
                self._recordings[identity] = self.start_stream(identity)
            name = hashlib.blake2b(repr(key).encode(), digest_size=8).hexdigest()
            sound = self.work / f'recording-{name}.wav'
            r = subprocess.run([FFMPEG, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-ss', f'{start:.3f}', '-t', f'{end - start:.3f}',
                                '-i', self._recordings[identity][1] + identity, '-vn', '-map', '0:a:0', '-ac', '1', '-c:a', 'pcm_f32le', str(sound)],
                               capture_output=True, text=True)
            if r.returncode or not sound.is_file():
                raise Refused(f'the recording {identity} could not be read from {start:.3f} s to {end:.3f} s: {r.stderr.strip()[-300:]}')
            words = self.run_timer(str(sound), self.work / f'recording-words-{name}.json', f'the recording {identity}')[0]['words']
            self._file_words[key] = [{**w, 'start': w['start'] + start, 'end': w['end'] + start} for w in words]
        return self._file_words[key]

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
        for stream in [self.stream] + [stream for stream, _ in self._recordings.values()]:
            if stream:
                self.end(stream)
        self.stream, self._recordings = None, {}

    @staticmethod
    def end(stream):
        try:
            stream.stdin.close()
            stream.wait(timeout=3)
        except Exception:
            stream.kill()

    def ebur(self):
        """{lufs, true_peak_db, lra} of the whole programme (one ebur128 pass)"""
        if self._ebur is None:
            err = subprocess.run([FFMPEG, '-nostdin', '-hide_banner', '-nostats', '-i', self.sound(), '-af', 'ebur128=peak=true',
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
        err = subprocess.run([FFMPEG, '-nostdin', '-hide_banner', '-nostats', '-i', self.sound(), '-af',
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
            r = subprocess.run([FFMPEG, '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', self.sound(), '-af',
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
        timed, body, python, started = self.run_timer(self.sound(), self.work / 'cut-words.json', 'the cut')
        # which engine timed the words and how long it took: the tool's own environment runs the hearing road; a python without
        # it falls to whichever Whisper engine imports
        self.timer = {'engine': timed.get('engine'), 'model': timed.get('model') or body['model'], 'seconds': round(time.monotonic() - started, 3),
                      'python': python}
        self.bounds = timed.get('bounds') or {'by': 'words (fallback): the word timer gave Whisper\'s times'}
        end = self.probe()['duration_s'] - 0.05
        return [w for w in timed['words'] if w['start'] < end]

    def heard_in_file(self, path):
        """the words heard in one file a narration row plays, in that file's own seconds, by the same word timer and settings as the
        cut's words (so both sides of a pause have the same sound edges); each file is heard once"""
        if path not in self._file_words:
            name = hashlib.blake2b(str(path).encode(), digest_size=8).hexdigest()
            self._file_words[path] = self.run_timer(str(path), self.work / f'file-words-{name}.json', f'the file {path}')[0]['words']
        return self._file_words[path]

    def run_timer(self, source, out, what):
        """(timed, body, python, started) of the word timer run on one source, with the request's word_timer settings read from its rows"""
        timer = {k: from_rows(v, self.req.get('rows') or {}) for k, v in (self.req.get('word_timer') or {}).items()}
        unknown = sorted(set(timer) - {'model', 'sound_floor_db', 'python'})
        if unknown:
            raise Refused(f'word_timer takes model, sound_floor_db and python, not {", ".join(unknown)}: the cut is always word-timed by wordtime.py')
        python = timer.get('python') or tool_python()
        if not shutil.which(python):
            raise Refused(f'word_timer.python {python!r} is not a program on this computer')
        body = {'source': source, 'out': str(out), 'model': timer.get('model', DEFAULT_MODEL),
                **({'sound_floor_db': timer['sound_floor_db']} if timer.get('sound_floor_db') is not None else {})}
        started = time.monotonic()
        r = subprocess.run([python, '-I', str(WORDTIME)], input=json.dumps(body), capture_output=True, text=True)
        if r.returncode or not out.is_file():
            raise Refused(f'the word timer failed on {what}: {(r.stderr or r.stdout).strip()[-400:]}')
        return json.loads(out.read_text()), body, python, started


def segment_words(timeline, words):
    starts = [s['start'] for s in timeline] + [timeline[-1]['start'] + timeline[-1]['dur']]
    return [[w for w in words if a - 0.01 <= w['start'] < b - 0.01] for a, b in zip(starts, starts[1:])]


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
    kept = ctx.get('kept')
    for s in ctx['timeline']:
        key = kept.segment_key(c, ctx, s) if kept else None
        reused = kept.segment(key) if key else None
        if reused is not None:
            spans.append(reused)
            continue
        a, b = float(s['start']), float(s['start']) + float(s['dur'])
        inner = (a + edge, b - edge) if b - a > 2 * edge else ((a + b) / 2, (a + b) / 2)
        times = [inner[0] + (inner[1] - inner[0]) * k / max(1, samples - 1) for k in range(samples)] if samples > 1 else [(a + b) / 2]
        got = picture_stats(cut.url, [{'at': round(t, 3), 'mask': overlay_masks(handed(ctx, 'events'), boxes, t, width, height) + outside_picture(placed, t)}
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
        if key:
            kept.keep_segment(key, spans[-1])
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


def version_files(ctx, edit_given):
    """the version's file map: the request's `files`, else the <stem>.files.json the player wrote beside <stem>.edit.json, else None"""
    if ctx.get('files') is not None:
        return loaded(ctx['files'], 'files')
    if isinstance(edit_given, str) and edit_given.endswith('.edit.json'):
        beside = Path(edit_given[:-len('.edit.json')] + '.files.json')
        if beside.is_file():
            return json.loads(beside.read_text())
    return None


def cutter_files(ctx):
    """{geometry, framing, edit}: the request's, else the cutter's framing.json and edit.json beside its geometry.json"""
    import same_recording
    g = ctx.get('geometry')
    return {'geometry': g, 'framing': ctx.get('framing') or same_recording.beside(g, 'framing.json'),
            'edit': ctx.get('edit') or same_recording.beside(g, 'edit.json')}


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


def narration_files(ctx):
    """(edit, resolve, hear_recording) of the request's edit: resolve(artifact) answers a narration file's path beside the edit or None;
    hear_recording is the cut's Files reader when the request names a files_stream caller, else None. (None, None, None) with no edit."""
    given = cutter_files(ctx)['edit']
    if given is None:
        return None, None, None
    edit = loaded(given, 'edit')
    base = Path(given).parent if isinstance(given, str) else None

    def resolve(artifact):
        path = Path(artifact)
        if not path.is_absolute():
            if base is None:
                return None
            path = base / path
        return str(path) if path.is_file() else None

    return edit, resolve, (ctx.get('files_stream') or {}).get('options', {}).get('caller')


def words_said(cut, ctx, words):
    """(words, detail) of what the person said in the recordings the cut plays (said_words.said_in_rows), or (None, {why})"""
    import said_words
    edit, resolve, caller = narration_files(ctx)
    if edit is None:
        return None, {'why': 'the request gives no edit, so which recordings the cut plays is not known'}
    try:
        return said_words.said_in_rows(words, edit, cut.heard_in_file, resolve, cut.heard_in_recording if caller else None)
    except Refused as err:
        return None, {'why': f'what the person said could not be heard: {err}'}


def air_shortened(c, cut, ctx):
    """(value, detail) of air_shortened_s: the edit's narration rows against the words heard in the cut and in each file they play"""
    import air_kept
    edit, resolve, caller = narration_files(ctx)
    if edit is None:
        raise Refused('air_shortened_s reads the edit (its narration rows: which file plays where); the request gives none')
    words = cut.words()
    if not words:
        raise Refused('no words were heard in the cut')
    hear_recording = cut.heard_in_recording if caller else None
    value, detail = air_kept.shortened_pauses(words, edit, cut.heard_in_file, resolve, c.get('edge_s', 0.15), c.get('named') or (), hear_recording)
    detail['edges'] = cut.bounds
    if value is None:
        if detail['not_measured']:
            raise Refused(f"no join of the person's pauses could be measured: {detail['not_measured'][0]['why']} "
                          f"({len(detail['not_measured'])} joins not measured)")
        return NONE_OF_THIS_KIND, detail
    return value, detail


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
        below, tone = room_tone(cut, c, handed(ctx, 'cut_words'))
        lv = cut.levels()
        middle = lambda xs: sorted(xs)[len(xs) // 2]
        joins = []
        for j in cut_timeline.joins(tl):
            at = j['t']
            before = [db for t, db in lv if at - reach <= t < at and db <= below]
            after = [db for t, db in lv if at <= t < at + reach and db <= below]
            if len(before) * LEVEL_FRAME_S < need or len(after) * LEVEL_FRAME_S < need:
                joins.append([j['seg'], None, None, 'not enough quiet to read the room on ' + ('either side' if not before and not after else 'the earlier side' if len(before) * LEVEL_FRAME_S < need else 'the later side')])
                continue
            joins.append([j['seg'], round(abs(middle(before) - middle(after)), 2), [round(max(0.0, at - reach), 3), round(at + reach, 3)], round(middle(before), 2), round(middle(after), 2)])
        measured = [j[1] for j in joins if j[1] is not None]
        return (max(measured) if measured else None), {
            'joins': joins, 'below_db': below, 'room_tone': tone, 'reach_s': reach,
            'how': 'at each join, the middle level of the quiet frames in reach_s before it against the same after it'}
    if kind == 'breath_s' and c.get('by', 'sound') == 'sound':
        tl = ctx['timeline']
        if not tl:
            raise Refused('breath_s needs the timeline')
        if 'below_db' in c:
            raise Refused('breath_s by sound reads its threshold from the cut\'s own room tone (room_tone {percentile, margin_db}), '
                          'not below_db: a fixed silence line counts a room as sound')
        reach = c.get('reach_s', 0.25)
        below, tone = room_tone(cut, c, handed(ctx, 'cut_words'))
        tone['smooth_s'] = c.get('smooth_s', 0.05)
        lv = cut.levels()
        # the average blurs each edge of a pause by half its window: quiet_runs gives that back to every run found
        runs = room_and_quiet.quiet_runs([db for _, db in lv], LEVEL_FRAME_S, below, c.get('min_s', 0.01), tone['smooth_s'], lv[0][0])
        gaps = []
        for j in cut_timeline.joins(tl):
            value, where = room_and_quiet.join_quiet(runs, j['t'], reach)
            gaps.append([j['seg'], value, where])
        return (min(g[1] for g in gaps) if gaps else None), {
            'gaps': gaps, 'by': 'sound', 'below_db': below, 'room_tone': tone, 'reach_s': reach,
            'how': 'at each join, the longest run of the cut\'s sound under its room tone plus margin that holds the join (else the longest within reach_s of it)'}
    if kind == 'air_shortened_s':
        return air_shortened(c, cut, ctx)
    if kind in ('breath_s', 'longest_pause_s', 'words_vs_script'):
        words = cut.words()
        if not words:
            raise Refused('no words were heard in the cut')
    if kind == 'breath_s':
        tl = ctx['timeline']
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
        heard = norm_words(' '.join(w['text'] for w in words), spoken)
        outline = norm_words(' '.join(script) if isinstance(script, list) else script, spoken) if script else None
        said, said_detail = words_said(cut, ctx, words)
        if said is None and outline is None:
            raise Refused('words_vs_script needs the timeline (its spoken beats) or a script: ' + said_detail['why'])
        if said is not None:
            # every word heard is the person's recorded voice: the cut is held to what he said there, so only what the edit changed
            # (a word clipped, dropped or added over his voice) differs; the outline's differences are listed, never counted
            want = norm_words(' '.join(str(w.get('text', '')) for w in said), spoken)
            against = {'against': 'what the person said in the recordings the cut plays', 'script_from': 'the recordings the cut plays', **said_detail}
            if outline is not None:
                _, o_missing, o_extra = word_diff(outline, heard)
                against['outline'] = {'script_from': ctx['script_from'], 'missing': o_missing[:40], 'extra': o_extra[:40],
                                      'why_not_counted': 'grade_rule:speech-the-person-said-stays-unless-they-name-it: his words stay'}
        else:
            want = outline
            against = {'against': 'the script', 'script_from': ctx['script_from'], 'why': said_detail['why']}
        # each heard token's word, by the tokens each word gives alone (a spoken form that joins words shifts it a little: then the
        # token's share of the words)
        owner = [k for k, w in enumerate(words) for _ in norm_words(w['text'], {})]
        if len(owner) != len(heard):
            owner = [min(len(words) - 1, j * len(words) // max(1, len(heard))) for j in range(len(heard))]
        differences = []
        for kind_, i, j in align(want, heard):
            if kind_ == 'same':
                continue
            spot = min(j, len(heard) - 1) if kind_ == 'missing' else j
            word = words[owner[spot]] if 0 <= spot < len(owner) else None
            differences.append({'kind': kind_, 'script_word': want[i] if i is not None else None,
                                'heard_word': heard[j] if kind_ != 'missing' else None,
                                'at': [round(word['start'], 3), round(word['end'], 3)] if word else None})
        unchanged = []
        if said is not None:
            import said_words
            # inside a stretch the cut plays as recorded, its samples are the recording's own: a word there that the timer hears
            # differently (the cut's mix against the recording alone) was not changed by the edit. Only a difference within
            # said_words.EDGE_S of a stretch's start or end, where the edit cuts, is the edit's (a clipped, dropped or added word).
            unchanged = [d for d in differences if not said_words.at_an_edge(d['at'], said_detail['edges'])]
            differences = [d for d in differences if said_words.at_an_edge(d['at'], said_detail['edges'])]
        dist = len(differences)
        value = round(dist / max(1, len(want)), 4) if c.get('per_word') else dist
        at = sorted({tuple(d['at']) for d in differences if d['at']})
        return value, {**against, 'words_from': 'heard in the cut', 'script_words': len(want), 'heard_words': len(heard),
                       'distance': dist, 'missing': [d['script_word'] for d in differences if d['kind'] != 'added'][:40],
                       'extra': [d['heard_word'] for d in differences if d['kind'] != 'missing'][:40],
                       **({'heard_differently_inside_a_stretch': unchanged[:40]} if said is not None else {}),
                       'tics': line_end_tics(words, c.get('tics'))[:40],
                       'at': [list(x) for x in at[:40]], 'model': (cut.timer or {}).get('model'), 'spoken_forms': len(spoken)}
    if kind == 'overlay_seconds':
        follows = c.get('follows_speech')
        if follows is not None and not isinstance(follows, bool):
            raise Refused('overlay_seconds follows_speech is true or false')
        events = handed(ctx, 'events')
        shown = overlay_spans(events, set(c.get('types') or []), follows)
        unmarked = [e.get('id') for e in events if not follows_speech(e)[1] and follows_speech(e)[0]]
        if not shown:
            # nothing of this kind: say what the spec did hold, so "no read text" is never mistaken for "no spec read"
            return none_of_this_kind(ctx, {'overlays': 0, 'events_in_spec': len(events), **({'follows_speech': follows} if follows is not None else {}),
                                           **({'unmarked': unmarked} if unmarked else {})})
        least = min(x[1] for x in shown)
        limit = c.get('at_least')
        return least, {'overlays': len(shown), 'shorter': [[i, s, round(a, 3), round(b, 3)] for i, s, a, b in shown if limit is not None and s < limit],
                       **({'follows_speech': follows} if follows is not None else {}), **({'unmarked': unmarked} if unmarked else {})}
    if kind == 'caption_sync':
        events = [e for e in handed(ctx, 'events') if follows_speech(e)[0] and e.get('times') and 'out' in e]
        if not events:
            return none_of_this_kind(ctx, {'captions': 0, 'events_in_spec': len(handed(ctx, 'events'))})
        fps = cut.probe()['fps'] or 30
        tol = c.get('tolerance_s', round(1 / fps, 4))
        # the words a caption is held to: the edit's own kept word times (cut_words: each word's source times, bounded by its own
        # sound, mapped through the edit to the cut), so the verdict is the same on every read; a model hearing the cut again
        # drifts 0.13-0.48 s and hears other words on identical sound (Dec 2 2026), so it is the reference only when no cut_words
        # are given, labelled so
        given = handed(ctx, 'cut_words')
        words_from = 'the edit' if given else 'the word timer (no cut_words given)'
        heard = given or cut.words()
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
                said = [h for h in heard if bare(h['text']) == bare(words[a]) and abs(h['start'] - t[a]) <= 0.5]
                if said:
                    near = min(said, key=lambda h: abs(h['start'] - t[a]))
                    if given and not sounds_at(near):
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
                               'room_line_db': line, 'problems': problems[:40]}
    if kind == 'span_picture':
        return span_picture(c, cut, ctx)
    if kind == 'render_seconds_per_second':
        import render_and_grade
        if ctx.get('timings') is None:
            raise Refused("render_seconds_per_second reads the run's timings.jsonl (the request's timings); the request gives none")
        try:
            return render_and_grade.render_seconds_per_second(c, render_and_grade.timing_rows(ctx['timings']), cut.probe()['duration_s'])
        except render_and_grade.Unmeasurable as err:
            raise Refused(str(err))
    if kind == 'grade_files_not_held_by_identity':
        import render_and_grade
        given = cutter_files(ctx)['edit']
        if not given:
            raise Refused('grade_files_not_held_by_identity reads the cut\'s edit (the request\'s edit, else edit.json beside its geometry.json); neither is given')
        return render_and_grade.grade_files(c, loaded(given, 'edit'), version_files(ctx, given))
    if kind == 'edit_opens_as_tracks':
        import edit_tracks
        given = cutter_files(ctx)['edit']
        if not given:
            raise Refused('edit_opens_as_tracks reads the cut\'s edit (the request\'s edit, else edit.json beside its geometry.json); neither is given')
        try:
            return edit_tracks.edit_opens_as_tracks(loaded(given, 'edit'), c.get('export'), c.get('source_metadata'))
        except edit_tracks.Unmeasurable as err:
            raise Refused(str(err))
    if kind in ('same_recording_framing', 'same_recording_look'):
        import same_recording
        cutter = cutter_files(ctx)
        try:
            if kind == 'same_recording_framing':
                return same_recording.framing(c, cutter['geometry'], cutter['framing'], cutter['edit'], ctx.get('framing_reasons'), ctx.get('version_plan'))
            width, height = cut.probe()['width'], cut.probe()['height']
            boxes = c.get('boxes') or {}
            return same_recording.look(c, cutter, lambda frames: picture_stats(cut.url, frames),
                                       lambda t: overlay_masks(handed(ctx, 'events'), boxes, t, width, height))
        except same_recording.Unmeasurable as err:
            raise Refused(str(err))
    if kind == 'text_on_screen':
        import on_screen_text
        if not any(c.get(k) for k in ('forbid', 'label', 'opening')):
            raise Refused('text_on_screen needs at least one of forbid, label and opening')
        duration = cut.probe()['duration_s'] if 'frames' in (c.get('read') or ['spec', 'frames']) else 0
        try:
            return on_screen_text.measure(c, cut.url, duration, handed(ctx, 'events'),ctx.setdefault('_text_cache', {}))
        except RuntimeError as err:
            raise Refused(str(err))
    if kind == 'inside_zone':
        zone, boxes = c['zone'], c['boxes']
        if isinstance(zone, dict) and 'x0' in zone:  # a rect {x0, x1, y0, y1}, as a platform safe-zone row keeps it
            zone = {'left': zone['x0'], 'right': zone['x1'], 'top': zone['y0'], 'bottom': zone['y1']}
        outside, seen = [], 0
        for e in handed(ctx, 'events'):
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


def line_end_tics(said, phrases):
    """[{tic, start, end}] of each tic phrase (the row's tics, matched as tokens) said right after a line ends (, . ? ! or ;) and itself
    ending a line or followed by a new sentence: the words heard in the cut, each a counted difference from the script already"""
    phrases = [norm_words(t, {}) for t in (phrases or [])]
    toks = [norm_words(w['text'], {}) for w in said]
    found = []
    for i in range(1, len(said)):
        if said[i - 1]['text'].strip()[-1:] not in ',.?!;':
            continue
        for ph in phrases:
            got, j = [], i
            while j < len(said) and len(got) < len(ph):
                got += toks[j]
                j += 1
            nxt = said[j]['text'].strip() if j < len(said) else ''
            if got == ph and (not nxt or nxt[:1].isupper() or said[j - 1]['text'].strip()[-1:] in ',.?!;'):
                found.append({'tic': ' '.join(ph), 'start': round(said[i]['start'], 3), 'end': round(said[j - 1]['end'], 3)})
                break
    return found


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


STAGES = ('preview', 'final')


def at_stage(checks, rows, stage):
    """The checks that run at `stage` and the ids left for the other. rows.stages is limits.stages of the format's render-check limits row
    ({check: 'preview' | 'final'}; the one home of the split, read by rendercheck's --stage too): 'preview' is the cut the person looks at (540
    rows at most; loudness, sound, timing and placement do not depend on the size), 'final' the cut as delivered (its encode, its size). A
    check the row names no stage for runs at both; with no stage asked every check runs."""
    if stage is None:
        return checks, []
    if stage not in STAGES:
        raise Refused(f'stage must be preview or final, not {stage!r}')
    stages = rows.get('stages') or {}
    if not isinstance(stages, dict) or any(value not in STAGES for value in stages.values()):
        raise Refused("rows.stages must be {check id: 'preview' or 'final'}")
    later = [raw.get('id') for raw in checks if isinstance(raw, dict) and stages.get(raw.get('id')) not in (None, stage)]
    return [raw for raw in checks if not (isinstance(raw, dict) and raw.get('id') in later)], later


def run(req, work):
    t0 = time.monotonic()
    rows = req.get('rows') or {}
    checks = req.get('checks')
    if not isinstance(checks, list) or not checks:
        raise Refused('the request needs checks: [{id, measure, <relation>: limit}]')
    checks, other_stage = at_stage(checks, rows, req.get('stage'))
    try:
        # the cutter's timeline: the list, or a continued cut's {segments, audio_segments, length_s?} (Dec 8 2026: handed whole, its keys
        # were read as segments and checks#measure failed on 'str' object has no attribute 'get'); one reader, the render check's too
        timeline = cut_timeline.segments(req['timeline']) if req.get('timeline') is not None else []
    except cut_timeline.NotATimeline as err:
        raise Refused(str(err))
    timeline_script = [s.get('text', '') for s in timeline if s.get('spoken', True)]
    if any(timeline_script):
        # the cut's own beats: a timeline segment is a stretch of recording or a voiced line, so its text is spoken; a plan's
        # on-screen words (a pill, a card) never are, so a script given beside a timeline that carries words is not used. A timeline that
        # carries no words (the timeline of a version's saved edit gives each segment's place and length, never what is said) says nothing
        # of the script, so the script given is the one the cut is held to (Dec 11 2026: 105 heard words all counted as extra against a script of 0 words).
        script, script_from = timeline_script, 'timeline'
    else:
        script, script_from = req.get('script'), 'script'
        if script is None:
            script, script_from = '', 'none'
    ctx = {'timeline': timeline, 'script': script, 'script_from': script_from,
           'spoken_forms': from_rows(req.get('spoken_forms') or {}, rows), 'geometry': req.get('geometry'), 'framing': req.get('framing'),
           'edit': req.get('edit'), 'timings': req.get('timings'), 'files': req.get('files'), 'framing_reasons': req.get('framing_reasons'), 'version_plan': req.get('version_plan'), 'spec_handed': req.get('spec') is not None, 'files_stream': req.get('files_stream')}
    for key, read in (('events', lambda: overlay_events(req.get('spec'))), ('cut_words', lambda: edit_words(req.get('cut_words')))):
        try:
            ctx[key] = read()
        except Refused as err:
            ctx[key] = err
    if 'words' in req:
        raise Refused('the request hands in words: the cut is always word-timed here (see word_timer), never by a word file')
    # every check is read before the cut is opened: its fields against its measure's, its rows from the rows, so a renamed key or a
    # missing row is named at load, for that check alone
    loaded_checks = {id(raw): load_check(raw, rows) for raw in checks if isinstance(raw, dict)}
    cut = Cut(req, work)
    kept = ctx['kept'] = Kept(req)
    out = []
    try:
        for raw in checks:
            started = time.monotonic()
            reused = kept.answer(raw)
            if reused is not None:
                out.append(dict(reused, took_s=round(time.monotonic() - started, 3)))
                continue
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
            empty = value is NONE_OF_THIS_KIND
            ok = True if empty else judged(value, rel[0], c[rel[0]])
            if ok is None:
                # a measure that gave no value measured nothing: not run, named, never counted as met
                out.append({'id': c['id'], 'measure': c['measure'], 'value': None, 'relation': rel[0], 'limit': c[rel[0]], 'passed': None,
                            'detail': detail, 'not_run': 'the measure gave no value for this cut', 'took_s': round(time.monotonic() - started, 3)})
                continue
            out.append({'id': c['id'], 'measure': c['measure'], 'value': None if empty else value, 'relation': rel[0], 'limit': c[rel[0]],
                        'passed': ok, 'detail': detail, 'took_s': round(time.monotonic() - started, 3),
                        **({'empty_set': 'nothing of this kind in the cut: met, with nothing to measure'} if empty else {})})
            if ok is False:
                # a failed check says where: the measure's own places, else the whole cut
                try:
                    length = cut.probe()['duration_s']
                except (Refused, KeyError, TypeError, ValueError):
                    length = None
                out[-1]['where'] = [{'what': w, 'start_s': a, 'end_s': b} for w, a, b in places(c['measure'], detail, length)]
            kept.keep(raw, out[-1])
        files = cut.files_bytes()
    finally:
        cut.close()
    not_run = [x['id'] for x in out if 'not_run' in x]
    return {'cut': req.get('cut'), 'passed': not not_run and all(x['passed'] is not False for x in out), 'checks': out, 'not_run': not_run,
            **({'stage': req['stage'], 'left_for_the_other_stage': other_stage} if req.get('stage') else {}),
            'took_s': round(time.monotonic() - t0, 3), **({'files': files} if files else {}), **({'word_timer': cut.timer} if cut.timer else {})}


# The measure's answers as a checker report, for a gate that takes a checker's report and nothing typed by hand. The report is
# {"_check": {check_pins: {check: pin}, config_overridden: false}, "<the cut's path>": {"<check id>": [{status, message, t?, t_end?, data?}]}}:
# a failed check is a FAIL finding (value, limit, and where in the cut when the measure knows), a check that did not run is a WARN
# finding with data.not_measured (the gate then lists its rule as unanswered, never as passed), a check with nothing of its kind in
# the cut is an INFO finding with data.empty_set (the gate passes it, as it does the render check's empty sets), a passed check is
# an INFO note. A check's pin is the BLAKE3 of its definition as the request gives it and with its rows read, the word
# timer's settings for a check that hears the cut, and the bytes of this program (and of the word timer for such a check), so a
# changed limit, a changed row or a changed measure gives a new pin.
META_KEY = '_check'
NEEDS_WORDS = ('breath_s', 'longest_pause_s', 'words_vs_script', 'caption_sync', 'air_shortened_s')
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


# A measured answer is kept by what it was measured from and reused while that is unchanged (Dec 9 2026: a correction of run 1796769923
# measured 95.6 s again on a cut whose captions were what changed). A whole check's key is its pin (check_pins: its definition, its rows,
# this program and what measures it), the BLAKE3 of the cut's own bytes (or its Files identity) and of every input the request hands
# beside it (KEPT_INPUTS); a segment's key, for a check that measures each timeline segment on its own (span_picture), is the check as
# read, this program and match-shots.mjs, and the segment's recipe: its timeline entry, its edit spine segments, the edit's encode, the
# overlay events up in its window and the geometry clips placed in it. So a whole-piece check runs again whenever the cut changed, and a
# segment check measures only the segments whose recipe changed. Kept in request.reuse.folder, else the run's work place
# (WF_WORK_PLACE, which wf gives the program of a step) under .kept-results/measure-a-cut; with neither nothing is kept or reused.
KEPT_KEY = b'measure-a-cut kept 1'
KEPT_INPUTS = ('timeline', 'spec', 'cut_words', 'geometry', 'framing', 'edit', 'timings', 'files', 'framing_reasons', 'version_plan', 'script', 'spoken_forms', 'stage', 'word_timer')


def content_identity(value):
    """the BLAKE3 of a file's bytes when value names a file, else of the JSON value itself"""
    if isinstance(value, str) and Path(value).is_file():
        import blake3
        h = blake3.blake3()
        with open(value, 'rb') as f:
            for chunk in iter(lambda: f.read(1 << 20), b''):
                h.update(chunk)
        return h.hexdigest()
    return blake3_hex(canonical(value))


def overlapping(a, b, start, end):
    """whether [a, b) (b None: to the end of the cut) meets [start, end)"""
    return a is not None and float(a) < end and (b is None or float(b) > start)


class Kept:
    """the measured answers kept by their keys (see KEPT_KEY): answer(raw) and keep(raw, entry) for a whole check, segment(key) and
    keep_segment(key, entry) for one segment of a segment check, segment_key(c, ctx, s) for that key"""

    def __init__(self, req):
        given = (req.get('reuse') or {}).get('folder')
        place = os.environ.get('WF_WORK_PLACE')
        self.folder = Path(given) if given else (Path(place) / '.kept-results' / 'measure-a-cut' if place else None)
        self.keys, self.code = {}, None
        if self.folder is None:
            return
        cut = req.get('cut')
        try:
            if isinstance(cut, str) and IDENTITY.match(cut):
                cut_identity = cut
            elif isinstance(cut, str) and Path(cut).is_file():
                cut_identity = content_identity(cut)
            else:
                return  # a URL names no bytes: nothing is kept for it
            pins = check_pins(req)
            inputs = blake3_hex(canonical({k: content_identity(req[k]) for k in KEPT_INPUTS if req.get(k) is not None}))
        except (Refused, OSError, ImportError):
            return
        for raw in req.get('checks') or []:
            if isinstance(raw, dict) and raw.get('id') in pins:
                self.keys[raw['id']] = '1f:' + blake3_hex(KEPT_KEY, pins[raw['id']].encode(), cut_identity.encode(), inputs.encode())
        self.code = blake3_hex(Path(__file__).read_bytes(), PICTURES.read_bytes() if PICTURES.is_file() else b'')

    def _read(self, key):
        if not key or self.folder is None:
            return None
        try:
            kept = json.loads((self.folder / (key.replace(':', '-') + '.json')).read_text())
        except (OSError, ValueError):
            return None
        return kept['entry'] if isinstance(kept, dict) and kept.get('key') == key else None

    def _write(self, key, entry):
        if not key or self.folder is None:
            return
        self.folder.mkdir(parents=True, exist_ok=True)
        path = self.folder / (key.replace(':', '-') + '.json')
        part = path.with_suffix('.part')
        part.write_text(json.dumps({'key': key, 'entry': entry}))
        os.replace(part, path)

    def answer(self, raw):
        key = self.keys.get(raw.get('id')) if isinstance(raw, dict) else None
        entry = self._read(key)
        return None if entry is None else dict(entry, reused_from=key)

    def keep(self, raw, entry):
        self._write(self.keys.get(raw.get('id')), {k: v for k, v in entry.items() if k != 'took_s'})

    def segment_key(self, c, ctx, s):
        """the key of one timeline segment's measure, or None when its recipe is not known (no edit, no spine segment for its span)"""
        if self.code is None or not s.get('span'):
            return None
        try:
            edit = loaded(cutter_files(ctx)['edit'], 'edit')
            geometry = loaded(ctx.get('geometry'), 'geometry') if ctx.get('geometry') else {}
        except (Refused, OSError, ValueError, ImportError):
            return None
        events = ctx.get('events')
        if not isinstance(edit, dict) or isinstance(events, Refused):
            return None
        start = float(s['start'])
        end = start + float(s['dur'])
        spine = [x for x in (edit.get('spine') or {}).get('segments') or []
                 if x.get('id') == s['span'] or x.get('stacked_on') == s['span'] or str(x.get('id', '')).startswith(s['span'] + ':')]
        if not spine:
            return None
        recipe = {'segment': s, 'spine': spine, 'encode': edit.get('encode'),
                  'events': [e for e in events or [] if overlapping(e.get('at'), e.get('out'), start, end)],
                  'geometry': {'frame': (geometry or {}).get('frame'),
                               'clips': [r for r in (geometry or {}).get('clips') or []
                                         if r.get('at') is not None and overlapping(r['at'], float(r['at']) + float(r.get('secs') or 0), start, end)]}}
        return '1f:' + blake3_hex(KEPT_KEY, b'segment', self.code.encode(), canonical(c), canonical(recipe))

    def segment(self, key):
        entry = self._read(key)
        return None if entry is None else dict(entry, reused_from=key)

    def keep_segment(self, key, entry):
        self._write(key, entry)


def check_pins(req):
    """{check id: pin} for every check in the request: no cut is opened, nothing is measured"""
    checks = req.get('checks')
    if not isinstance(checks, list) or not checks:
        raise Refused('the request needs checks: [{id, measure, <relation>: limit}]')
    rows = req.get('rows') or {}
    code, timer_code = Path(__file__).read_bytes() + QUIET.read_bytes() + (HERE / 'air_kept.py').read_bytes() + (HERE / 'said_words.py').read_bytes() + (HERE / 'render_and_grade.py').read_bytes() + (HERE / 'edit_tracks.py').read_bytes(), WORDTIME.read_bytes() if WORDTIME.is_file() else b''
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
        if kind in ('same_recording_framing', 'same_recording_look'):
            import same_recording
            return same_recording.places(kind, detail)
        if kind == 'text_on_screen':
            import on_screen_text
            return on_screen_text.places(detail)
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
        if kind == 'air_shortened_s':
            return [(f"the pause from {j['words']} plays {j['played_s']} s of its recorded {j['recorded_s']} s", j['at'], j['to'])
                    for j in detail.get('joins', []) if j['shortened_s'] > 0 and not j.get('named')]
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
        elif x.get('empty_set'):
            out = [{'status': 'INFO', 'message': f"{name}: {x['empty_set']}", 'data': {'empty_set': True, **base}}]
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
