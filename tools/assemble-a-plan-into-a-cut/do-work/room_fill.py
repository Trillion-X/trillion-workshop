"""How a stretch of a cut is filled with recorded room, one owner for every maker of a cut: the cutter's room under a voiced line, its
bridges between recorded spans and its lift under a quiet span (cut.py), and a carried edit's room rows (continue-an-existing-cut lays a
row an older cutter wrote again through `relay`).

Room is never looped. A stretch is filled from recorded room at least as long as it, or from distinct stretches of the same recording
joined by equal-power crossfades, each played once; when the recording has not enough room, the stretch stays silent. Why (a person's
correction, Dec 9 2026: "the 'hh hh hh hh hhh hh hh hh' is a thing happening at 17 second mark and 28 second mark"): the cutter took one 0.31 s room
sample and played it with ffmpeg aloop for 11.87 s under speech, so the room's own texture repeated about three times a second.

  stretches(levels, step, spoken, ...)   [(from, to, room dB)]: the runs clear of the spoken words (each widened by clear_s) and of
                                         digital silence whose every 10 ms level is under the room line (room_and_quiet.room_line: the
                                         room tone plus 6 dB)
  words_of_folder(folder)                {recording identity: [(start, end)]}: the saved words of each <clip>.words.json in a folder,
                                         read by the cutter's own reader (spans.clip_words, spans.source_for)
  fill(stretches, seconds, join_s)       [(at, from, to, room dB)]: the quietest stretch at least `seconds` long, cut to `seconds`; else
                                         distinct stretches, longest first, each placed once and overlapping the next by join_s (at least),
                                         until they add up to `seconds`; [] when they cannot (the stretch stays silent)
  placements(artifact, pieces, ...)      the narration rows that lay those pieces from `start`: each a plain slice of its file, faded in
                                         and out over its overlap with its neighbours (qsin, equal power), the first and last over head and tail
  Pool                                   the recorded room one cut has played, by recording, in that recording's seconds: every maker
                                         of the cut fills from what it has not played (Pool.fill), so no recorded second of room is
                                         heard twice in a cut, across all its room rows (Dec 9 2026: a carried edit laid three room
                                         rows each from the same ranked stretches, so the same order of room repeated at 0.00, 23.79
                                         and 28.93 s)
  relay_cut(rows, root, rules, length_s, words, untouched, base_length_s)
                                         the cut's narration rows with its quiet background between lines laid again by this rule.
                                         A row of it (role quiet-background-between-lines read through sound-roles.json, or an
                                         ffmpeg aloop) that `untouched` names keeps its bytes, unless the cut now ends before it
                                         where it did not before (base_length_s). Every other such row that loops, plays recorded
                                         seconds another row already plays, or runs past the cut's end is laid again from what the
                                         cut has not played (its own file, else the whole recording it was cut from), at most to the
                                         cut's end; a row wholly past the end is dropped. Refused (Short) naming the row and the
                                         seconds missing when what is left cannot fill it: never played twice, never silently
                                         dropped. A recording whose saved words are in `words` has its quiet level measured outside
                                         them (as the cutter's span room); one with none known, at the 10th percentile of its levels

Every row placements lays carries role quiet-background-between-lines (media-composition read-data/sound-roles.json; its older name
room reads as it) and, cut from a named recording, ambient_from (which recording, which seconds).

Command: python3 room_fill.py relay  (standard input {"rows": [narration rows], "root": the folder relative files are read from,
"length_s": the cut's length after its operations, "words_folder": optional, the folder of <clip>.words.json, "untouched": optional,
the indices of rows this edit's operations left as the prior edit had them, "base_length_s": the prior edit's length}) prints
{"rows": [null for a row left as it is, else the rows that replace it], "relaid": [{row, why, seconds, pieces}]}; exit 1 with
{"error"} when the quiet background left is short.
"""
from __future__ import annotations

import functools
import json
import math
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
RULES = HERE.parent / 'read-data' / 'cut-rules.json'
sys.path.insert(0, str(HERE.parents[1] / 'audio-transcription' / 'do-work'))
sys.path[:0] = [str(HERE), str(HERE.parent / 'read-data')]  # as assemble.py: run as a program under -I its own folder is not on the path
import media  # noqa: E402  (the cutter's loudness reader)
import room_and_quiet  # noqa: E402  (what counts as quiet: the measure step's breath check calls the same functions)
import spans  # noqa: E402  (the cutter's reader of a recording's saved words)
import wordtime  # noqa: E402  (the level meter the measure step reads)

SOUND_ROLES = json.loads((HERE.parents[1] / 'media-composition' / 'read-data' / 'sound-roles.json').read_text())['roles']
QUIET_BACKGROUND = 'quiet-background-between-lines'  # the role this module lays; its meaning and older names are in SOUND_ROLES
ROLE_NOW = {old: name for name, role in SOUND_ROLES.items() for old in [name, *role.get('older_names', [])]}

STEP_S = 0.01  # the 10 ms levels the measure step reads room on
SILENCE_DB = -120.0  # the level meter's digital silence


def levels_of_file(path: str, start: float = 0.0, seconds: float | None = None) -> list[float]:
    """10 ms dBFS levels of a file's sound (16 kHz mono, wordtime.levels_of, as the measure step reads room) from `start` for `seconds`
    (to its end when None)."""
    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / 'room.wav'
        span = ['-t', str(round(seconds, 3))] if seconds is not None else []
        reply = subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-ss', str(round(start, 3)), *span, '-i', str(path),
                                '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', str(wav)], capture_output=True, text=True)
        if reply.returncode or not wav.is_file():
            raise OSError(f'the sound of {path} could not be read: {reply.stderr.strip()[-250:]}')
        return wordtime.levels_of(str(wav), STEP_S)[0]


def _outside(a: float, b: float, guards: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """[a, b] with every guard interval (sorted by start) taken out"""
    out, at = [], a
    for lo, hi in guards:
        if hi <= at or lo >= b:
            continue
        if lo > at:
            out.append((at, lo))
        at = max(at, hi)
    if at < b:
        out.append((at, b))
    return out


def stretches(levels: list[float], step: float, spoken: list[tuple[float, float]], offset: float = 0.0, min_s: float = 0.25,
              clear_s: float = 0.05, within: tuple[float, float] | None = None, percentile_without_words: float = 50
              ) -> list[tuple[float, float, float]]:
    """The recorded room in these levels, as [(from, to, room dB)] on the levels' clock. `percentile_without_words` is the room tone's
    percentile when no words are given: 50 for a region already clear of words, 10 for a whole file whose words are not known."""
    if not levels:
        return []
    line, _ = room_and_quiet.room_line(levels, step, spoken, offset=offset, percentile_without_words=percentile_without_words)
    # digital silence (the meter's floor) is never room: a quiet run is cut where it falls to it
    silent, at = [], None
    for i, db in enumerate(levels + [0.0]):
        if db <= SILENCE_DB and at is None:
            at = offset + i * step
        elif db > SILENCE_DB and at is not None:
            silent.append((at, offset + i * step))
            at = None
    guards = sorted([(a - clear_s, b + clear_s) for a, b in spoken] + silent)
    lo, hi = within or (-math.inf, math.inf)
    out = []
    for start, seconds in room_and_quiet.quiet_runs(levels, step, line, min_s, offset=offset):
        for a, b in _outside(max(start, lo), min(start + seconds, hi), guards):
            if b - a < min_s - 1e-9:
                continue
            frames = sorted(levels[i] for i in range(max(0, math.floor((a - offset) / step)), min(len(levels), math.ceil((b - offset) / step)))
                            if a <= offset + (i + 0.5) * step < b)
            if frames:
                out.append((round(a, 3), round(b, 3), round(frames[len(frames) // 2], 2)))
    return out


def words_of_folder(folder: str | None) -> dict[str, list[tuple[float, float]]]:
    """{recording identity: [(start, end)] of its saved words, in its own seconds} for each <clip>.words.json in `folder` that names
    its recording (source), read by the cutter's own reader; {} for no folder"""
    if not folder:
        return {}
    out: dict[str, list[tuple[float, float]]] = {}
    for path in sorted(Path(folder).glob('*.words.json')):
        clip = path.name[:-len('.words.json')]
        try:
            source = spans.source_for(clip, {}, folder)
        except KeyError:
            continue  # a words file that names no recording (a made voice's) holds no recording's room
        out.setdefault(source, []).extend((float(w['start']), float(w['end'])) for w in spans.clip_words(clip, folder))
    return {identity: sorted(said) for identity, said in out.items()}


def fill(found: list[tuple[float, float, float]], seconds: float, join_s: float) -> list[tuple[float, float, float, float]]:
    """[(at, from, to, room dB)]: where each piece plays in the filled stretch (at, seconds from its start) and what of the recording
    it plays (from, to); [] when the room cannot fill `seconds` without playing a stretch twice."""
    if seconds <= 0:
        return []
    whole = [s for s in found if s[1] - s[0] >= seconds - 1e-6]
    if whole:
        a, _, db = min(whole, key=lambda s: (s[2], s[0] - s[1]))
        return [(0.0, a, round(a + seconds, 3), db)]
    pieces, end = [], 0.0
    for a, b, db in sorted((s for s in found if s[1] - s[0] >= 2 * join_s), key=lambda s: (s[0] - s[1], s[0])):
        at = end - join_s if pieces else 0.0
        take = min(b - a, seconds - at)
        if take < 2 * join_s:
            # what is left is shorter than two joins: this piece starts earlier, overlapping the last by more than a join (never
            # reaching back into the join before it)
            at = max(seconds - 2 * join_s, pieces[-1][0] + join_s)
            take = seconds - at
        pieces.append((round(at, 4), a, round(a + take, 3), db))
        end = at + take
        if end >= seconds - 1e-6:
            return pieces
    return []


class Pool:
    """The recorded room one cut has played: {source: [(from, to)]} in the source's own seconds, a source being a recording's
    identity (its files placed by an offset: source second = file second + offset) or, for a file not cut from a named recording,
    the file. Every room row of a cut is filled through one Pool, so a recorded second of room plays at most once in the cut."""

    def __init__(self):
        self.played: dict[str, list[tuple[float, float]]] = {}

    def left(self, source: str, found: list[tuple[float, float, float]], offset: float = 0.0) -> list[tuple[float, float, float]]:
        """`found` (on the file's clock) without what the cut has played of the source"""
        guards = sorted((a - offset, b - offset) for a, b in self.played.get(source, []))
        return [(round(a, 3), round(b, 3), db) for lo, hi, db in found for a, b in _outside(lo, hi, guards) if b - a > 1e-6]

    def plays(self, source: str, a: float, b: float, offset: float = 0.0) -> bool:
        """whether the cut already plays any of the source's [a, b] (file clock)"""
        return any(lo < b + offset - 1e-6 and hi > a + offset + 1e-6 for lo, hi in self.played.get(source, []))

    def take(self, source: str, a: float, b: float, offset: float = 0.0) -> None:
        self.played.setdefault(source, []).append((round(a + offset, 3), round(b + offset, 3)))

    def fill(self, source: str, found: list[tuple[float, float, float]], seconds: float, join_s: float,
             offset: float = 0.0) -> list[tuple[float, float, float, float]]:
        """fill() from the room of `found` the cut has not played, and keep what it takes as played; [] when that cannot fill"""
        pieces = fill(self.left(source, found, offset), seconds, join_s)
        for _, a, b, _ in pieces:
            self.take(source, a, b, offset)
        return pieces

    def seconds_left(self, source: str, found: list[tuple[float, float, float]], join_s: float, offset: float = 0.0) -> float:
        """the seconds of room of `found` not yet played that fill could use (stretches at least two joins long)"""
        return round(float(sum(b - a for a, b, _ in self.left(source, found, offset) if b - a >= 2 * join_s)), 3)


def placements(artifact, pieces: list[tuple[float, float, float, float]], start: float, head: float, tail: float, name: str,
               curve: str = 'qsin', level: dict | None = None, target_db: float | None = None,
               gain_db: tuple[float, float] = (-math.inf, math.inf), ambient: tuple[str, float] | None = None) -> list[dict]:
    """The narration rows that play `pieces` (from fill) of `artifact` from cut second `start`: a file, or a function of a piece's
    (from, to) that gives the file serving it (a recording served by byte range, streams.exact_sound). A row is brought to the level of the
    span it sits beside with `level` (the compositor's level with its like), or (target_db) to that room level by its own gain, held
    to gain_db. `ambient` is (the recording's identity, recording second minus file second) for files cut from a recording."""
    rows, n = [], len(pieces)
    for k, (at, a, b, db) in enumerate(pieces):
        length = b - a
        before = pieces[k - 1][0] + pieces[k - 1][2] - pieces[k - 1][1] - at if k else None
        after = at + length - pieces[k + 1][0] if k + 1 < n else None
        fade_in = round(min(head, length) if before is None else before, 4)
        fade_out = round(min(tail, length - fade_in) if after is None else after, 4)
        filters = [] if target_db is None else [f'volume={round(min(gain_db[1], max(gain_db[0], target_db - db)), 3)}dB']
        if fade_in > 0:
            filters.append(f'afade=t=in:d={fade_in}:curve={curve if before is None else "qsin"}')
        if fade_out > 0:
            filters.append(f'afade=t=out:st={round(length - fade_out, 4)}:d={fade_out}:curve={curve if after is None else "qsin"}')
        row = {'artifact': artifact(a, b) if callable(artifact) else artifact, 'start': round(start + at, 4), 'in': a, 'out': b, 'name': name if n == 1 else f'{name}, piece {k + 1} of {n}', 'role': QUIET_BACKGROUND,
               **({'level': level} if level is not None else {}), 'audio_filters': ','.join(filters)}
        if ambient:
            row['ambient_from'] = {'identity': ambient[0], 'in': round(a + ambient[1], 3), 'out': round(b + ambient[1], 3)}
        rows.append(row)
    return rows


LOOP = re.compile(r'aloop=loop=-1:size=(\d+)')
TRIM = re.compile(r'atrim=0:([0-9.]+)')
GAIN = re.compile(r'^volume=(-?[0-9.]+)dB,')
FADE_IN = re.compile(r'afade=t=in:d=([0-9.]+)(?::curve=(\w+))?')
FADE_OUT = re.compile(r'afade=t=out:st=[0-9.]+:d=([0-9.]+)(?::curve=(\w+))?')
FADE_OUT_CLAUSE = re.compile(r',?afade=t=out:st=[0-9.]+:d=[0-9.]+(?::curve=\w+)?')


def looped(row: dict) -> bool:
    return bool(LOOP.search(row.get('audio_filters') or ''))


def _file(root: str, artifact: str) -> str:
    return artifact if re.match(r'^[a-z]+://', artifact) or Path(artifact).is_absolute() else str(Path(root) / artifact)


def recordings_of(rows: list[dict]) -> dict:
    """{recording identity: a file of the edit on that recording's own clock}: a row whose ambient_from or recording names a
    recording at the same seconds as the row's own in"""
    out = {}
    for row in rows:
        for named in (row.get('ambient_from'), row.get('recording')):
            if isinstance(named, dict) and named.get('identity') and abs(float(named.get('in', -1)) - float(row.get('in', 0))) < 1e-3:
                out.setdefault(named['identity'], row['artifact'])
    return out


def heard_gain(path: str, row: dict) -> float | None:
    """the gain (dB) the compositor gives a row by its level (lufs, gain_db, like): its like stretch heard on 2 channels brought to
    lufs, held to gain_db; None for a level whose floor_db also holds the gain (the compositor's own floor reading decides that one)"""
    level = row['level']
    if 'floor_db' in level:
        return None
    like = level.get('like') or {'in': row['in'], 'out': row['out']}
    loud = media.lufs(path, like['in'], like['out'] - like['in'], channels=2)
    lo, hi = level['gain_db']
    return hi if loud is None else min(hi, max(lo, level['lufs'] - loud))


class Short(Exception):
    """The room a cut has not yet played cannot fill a room row: refused, never played twice and never silently dropped."""


@functools.lru_cache(maxsize=None)
def _levels(path: str) -> tuple[float, ...]:
    """a whole file's 10 ms levels, read once per file however many room rows are laid from it"""
    return tuple(levels_of_file(path))


def _room(path: str, spec: dict, said: list[tuple[float, float]] | None, offset: float = 0.0) -> list[tuple[float, float, float]]:
    """a whole file's room on its own clock. When its recording's saved words are known (`said`, in the recording's seconds, the file
    placed `offset` into it), the room is judged as the cutter judges a span's room: the room tone is the median of the levels outside
    the words, and the room is what is under it plus 6 dB, clear of every word by clear_s. Not everything outside the words is room
    (Dec 9 2026, C2979: outside the words held raw-ASR word tails and 20 ms hits at -28 dBFS on a -76 dB room, which a +28 dB room gain
    would play at about 0 dBFS). With no words known, the room tone is the 10th percentile of the file's levels."""
    if said is not None:
        return stretches(list(_levels(path)), STEP_S, [(a - offset, b - offset) for a, b in said], min_s=spec['min_gap_s'], clear_s=spec['clear_s'])
    return stretches(list(_levels(path)), STEP_S, [], min_s=spec['min_gap_s'], clear_s=0.0, percentile_without_words=10)


def role_of(row: dict) -> str | None:
    """what a placement is for, by its current name (sound-roles.json; the editor's layers read it the same way): its own role, an
    older name read as the current one; else the role its fields say it is; else None"""
    if isinstance(row.get('role'), str):
        return ROLE_NOW.get(row['role'], row['role'])
    return next((name for name, role in SOUND_ROLES.items() if role.get('unnamed_when') and row.get(role['unnamed_when']) is not None), None)


def room_row(row: dict) -> bool:
    """a narration row that plays the quiet background between lines (its role, read through sound-roles.json), or a looped sample"""
    return role_of(row) == QUIET_BACKGROUND or looped(row)


def _source(row: dict, root: str) -> tuple[str, float]:
    """(the pool source a room row plays, source second minus file second): its recording by ambient_from, else its file"""
    ambient = row.get('ambient_from')
    if ambient:
        return ambient['identity'], float(ambient['in']) - float(row['in'])
    return _file(root, row['artifact']), 0.0


def _seconds(row: dict) -> float:
    """how long a room row plays: its atrim when it loops a sample, else out minus in"""
    trim = TRIM.search(row.get('audio_filters') or '')
    return float(trim.group(1)) if trim else float(row['out']) - float(row['in'])


def clipped(row: dict, seconds: float, tail_s: float) -> dict:
    """a plain room row cut to its first `seconds`, fading out over tail_s (at most what its fade-in leaves) to the cut's end"""
    filters = FADE_OUT_CLAUSE.sub('', row.get('audio_filters') or '').strip(',')
    fade_in, fade_out = FADE_IN.search(filters), FADE_OUT.search(row.get('audio_filters') or '')
    tail = round(max(0.0, min(tail_s, seconds - (float(fade_in.group(1)) if fade_in else 0.0))), 4)
    out = {**row, 'out': round(float(row['in']) + seconds, 3)}
    if tail > 0:
        out['audio_filters'] = ','.join(filter(None, [filters, f'afade=t=out:st={round(seconds - tail, 4)}:d={tail}:curve={(fade_out and fade_out.group(2)) or "qsin"}']))
    if row.get('ambient_from'):
        out['ambient_from'] = {**row['ambient_from'], 'out': round(float(row['ambient_from']['in']) + seconds, 3)}
    return out


def relay(row: dict, root: str, rules: dict, recordings: dict, pool: Pool, seconds: float, tail_s: float | None = None,
          words: dict | None = None) -> list[dict]:
    """The rows that lay a room row again by this rule, for its first `seconds`, from the room of the cut `pool` has not played: from
    its own file, at the level it had (its level, or its own gain moved by what each piece's room differs from the row's own sample);
    when its own file holds too little, from the whole recording it was cut from (`recordings`, by its ambient_from identity), each
    piece dialled to the room the row was heard at. Each piece's gain matches a level already heard, so it is not held to a speech
    gain's bounds. The last piece fades out over tail_s when given (the cut's end), else over the row's own fade-out. A recording
    whose saved words are in `words` (by identity) gives its room outside them. Short when neither holds room enough."""
    words = words or {}
    filters = row['audio_filters'] or ''
    spec = rules['audio']['room_bed']
    own = _file(root, row['artifact'])
    sample = sorted(db for i, db in enumerate(_levels(own)) if row['in'] <= (i + 0.5) * STEP_S < row['out'])
    fade_in, fade_out = FADE_IN.search(filters), FADE_OUT.search(filters)
    head = float(fade_in.group(1)) if fade_in else 0.0
    tail = tail_s if tail_s is not None else float(fade_out.group(1)) if fade_out else 0.0
    curve, name, start = (fade_in and fade_in.group(2)) or 'tri', row.get('name') or 'room', float(row['start'])
    gain = GAIN.search(filters)
    ambient = row.get('ambient_from')
    source, offset = _source(row, root)
    found = _room(own, spec, words.get(source), offset)
    pieces = pool.fill(source, found, seconds, spec['join_s'], offset)
    if pieces:
        return placements(row['artifact'], pieces, start, head, tail, name, curve=curve, level=row.get('level'),
                          target_db=sample[len(sample) // 2] + float(gain.group(1)) if gain and sample else None,
                          ambient=(ambient['identity'], offset) if ambient else None)
    left = {row['artifact']: pool.seconds_left(source, found, spec['join_s'], offset)}
    recording = recordings.get(ambient['identity']) if ambient else None
    if recording and _file(root, recording) != own and sample:
        heard = float(gain.group(1)) if gain else heard_gain(own, row) if row.get('level') else 0.0
        if heard is None:
            raise Short(f"the quiet background between lines '{name}' at {start} s: its own file holds {left[row['artifact']]} s of quiet "
                        f"background this cut has not played, short of {round(seconds, 3)} s, and its level holds a floor_db, so the "
                        f"quiet background of {recording} cannot be brought to its level")
        whole = _room(_file(root, recording), spec, words.get(ambient['identity']))
        pieces = pool.fill(ambient['identity'], whole, seconds, spec['join_s'])
        if pieces:
            return placements(recording, pieces, start, head, tail, name, curve=curve, target_db=sample[len(sample) // 2] + heard,
                              ambient=(ambient['identity'], 0.0))
        left[recording] = pool.seconds_left(ambient['identity'], whole, spec['join_s'])
    held = '; '.join(f'{file} {seconds_left} s' for file, seconds_left in left.items())
    raise Short(f"the quiet background between lines '{name}' at {start} s needs {round(seconds, 3)} s of its recording's quiet "
                f"background, and what this cut has not yet played is short of it ({held}, in stretches of at least {2 * spec['join_s']} s): "
                f"refused rather than playing the same background twice or leaving the gap silent")


def relay_cut(rows: list[dict], root: str, rules: dict, length_s: float, words: dict | None = None, untouched: set | None = None,
              base_length_s: float | None = None) -> tuple[list, list[dict]]:
    """([null for a row left as it is, else the rows that replace it], [{row, why, seconds, pieces}]): the cut's quiet background
    between lines laid so no recorded second of it plays twice and none plays past length_s.

    A row in `untouched` (the edit's operations left it as the prior edit had it) keeps its bytes exactly and holds the recorded
    seconds it plays, whatever it plays: what a person approved is never laid again by a change elsewhere (Dec 9 2026: a revision of
    three named things must not re-lay approved background). Only when the cut now ends before that row where the prior cut
    (base_length_s) did not, is it treated as touched. Every other row is taken in the order it starts: the first to play a stretch
    keeps it, so a later row that plays it again, or that loops a sample, is laid again from what the cut has not played (relay). A
    row starting at or past the cut's end is dropped; one running past it is cut to it, fading out over the edge. `words`
    ({recording identity: [(start, end)]}, words_of_folder) is what each recording's quiet background is judged against when known.
    With no `untouched` given every row is open to change."""
    tail_s = rules['audio']['edge_fade_s']['tail']
    recordings, pool = recordings_of(rows), Pool()
    out, relaid, again = [None] * len(rows), [], []
    room = sorted((k for k, row in enumerate(rows) if room_row(row)), key=lambda k: (float(rows[k]['start']), k))

    def ends(row):
        return float(row['start']) + _seconds(row)

    kept = {k for k in room if k in (untouched or set())
            and not (ends(rows[k]) > length_s + 1e-6 and (base_length_s is None or ends(rows[k]) <= base_length_s + 1e-6))}
    for k in sorted(kept):
        if not looped(rows[k]):
            source, offset = _source(rows[k], root)
            pool.take(source, float(rows[k]['in']), float(rows[k]['out']), offset)
    for k in (k for k in room if k not in kept):
        row = rows[k]
        start = float(row['start'])
        seconds = round(min(_seconds(row), length_s - start), 4)
        if seconds <= 1e-6:
            out[k] = []
            relaid.append({'row': k, 'why': 'starts at or past the cut end', 'seconds': 0.0, 'pieces': 0})
            continue
        if looped(row):
            again.append((k, 'loops a sample', seconds))
            continue
        source, offset = _source(row, root)
        a = float(row['in'])
        if pool.plays(source, a, a + seconds, offset):
            again.append((k, 'plays background the cut already plays', seconds))
            continue
        pool.take(source, a, a + seconds, offset)
        if seconds < _seconds(row) - 1e-6:
            out[k] = [clipped(row, seconds, tail_s)]
            relaid.append({'row': k, 'why': 'runs past the cut end', 'seconds': seconds, 'pieces': 1})
    for k, why, seconds in again:
        row = rows[k]
        laid = relay(row, root, rules, recordings, pool, seconds, tail_s if seconds < _seconds(row) - 1e-6 else None, words)
        out[k] = laid
        relaid.append({'row': k, 'why': why, 'seconds': seconds, 'pieces': len(laid)})
    return out, sorted(relaid, key=lambda item: item['row'])


def main(argv: list[str]) -> int:
    if argv != ['relay']:
        print('usage: room_fill.py relay < {"rows": [...], "root": DIR, "length_s": the cut\'s length}', file=sys.stderr)
        return 2
    asked = json.loads(sys.stdin.read())
    if not isinstance(asked.get('length_s'), (int, float)) or not asked['length_s'] > 0:
        print('room_fill.py relay needs length_s, the cut\'s length in seconds after its operations', file=sys.stderr)
        return 2
    try:
        untouched = set(asked['untouched']) if asked.get('untouched') is not None else None
        rows, relaid = relay_cut(asked['rows'], asked.get('root') or '.', json.loads(RULES.read_text()), float(asked['length_s']),
                                 words_of_folder(asked.get('words_folder')), untouched, asked.get('base_length_s'))
    except Short as short:
        print(str(short), file=sys.stderr)
        print(json.dumps({'error': str(short)}))
        return 1
    print(json.dumps({'rows': rows, 'relaid': relaid}))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
