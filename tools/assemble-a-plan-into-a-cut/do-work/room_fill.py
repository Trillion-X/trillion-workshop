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
  fill(stretches, seconds, join_s)       [(at, from, to, room dB)]: the quietest stretch at least `seconds` long, cut to `seconds`; else
                                         distinct stretches, longest first, each placed once and overlapping the next by join_s (at least),
                                         until they add up to `seconds`; [] when they cannot (the stretch stays silent)
  placements(artifact, pieces, ...)      the narration rows that lay those pieces from `start`: each a plain slice of its file, faded in
                                         and out over its overlap with its neighbours (qsin, equal power), the first and last over head and tail
  relay(row, root, rules, recordings)    the rows that lay a row with an ffmpeg aloop again by this rule, from the row's own file, else from
                                         the whole recording it was cut from when the edit holds it; [] is silent

Command: python3 room_fill.py relay  (standard input {"rows": [narration rows], "root": the folder relative files are read from})
prints {"rows": [null for a row left as it is, else the rows that replace it], "relaid": [{row, seconds, sample_s, pieces, silent}]}.
"""
from __future__ import annotations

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
import wordtime  # noqa: E402  (the level meter the measure step reads)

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
            frames = sorted(db for i, db in enumerate(levels) if a <= offset + (i + 0.5) * step < b)
            if frames:
                out.append((round(a, 3), round(b, 3), round(frames[len(frames) // 2], 2)))
    return out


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
        row = {'artifact': artifact(a, b) if callable(artifact) else artifact, 'start': round(start + at, 4), 'in': a, 'out': b, 'name': name if n == 1 else f'{name}, piece {k + 1} of {n}',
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


def relay(row: dict, root: str, rules: dict, recordings: dict) -> list[dict]:
    """The rows that lay a looped row again by this rule: the stretch it filled (its atrim) from the room of its own file, at the level
    it had (its level, or its own gain moved by what each piece's room differs from the looped sample's); when its own file holds too
    little room, from the room of the whole recording it was cut from (`recordings`, by its ambient_from identity), each piece dialled
    to the room the looped sample was heard at; else [] (silent). Each piece's gain matches a level already heard, so it is not held to
    a speech gain's bounds. Words are not known here, so the room tone of a file is the 10th percentile of its levels."""
    filters = row['audio_filters']
    seconds = float(TRIM.search(filters).group(1)) if TRIM.search(filters) else float(row['out']) - float(row['in'])
    spec = rules['audio']['room_bed']
    own = _file(root, row['artifact'])
    levels = levels_of_file(own)
    sample = sorted(db for i, db in enumerate(levels) if row['in'] <= (i + 0.5) * STEP_S < row['out'])
    fade_in, fade_out = FADE_IN.search(filters), FADE_OUT.search(filters)
    head, tail = float(fade_in.group(1)) if fade_in else 0.0, float(fade_out.group(1)) if fade_out else 0.0
    curve, name = (fade_in and fade_in.group(2)) or 'tri', row.get('name') or 'room'
    gain = GAIN.search(filters)
    ambient = row.get('ambient_from')
    pieces = fill(stretches(levels, STEP_S, [], min_s=spec['min_gap_s'], clear_s=0.0, percentile_without_words=10), seconds, spec['join_s'])
    if pieces:
        return placements(row['artifact'], pieces, float(row['start']), head, tail, name, curve=curve, level=row.get('level'),
                          target_db=sample[len(sample) // 2] + float(gain.group(1)) if gain and sample else None,
                          ambient=(ambient['identity'], ambient['in'] - float(row['in'])) if ambient else None)
    recording = recordings.get(ambient['identity']) if ambient else None
    if not recording or _file(root, recording) == own or not sample:
        return []
    heard = float(gain.group(1)) if gain else heard_gain(own, row) if row.get('level') else 0.0
    if heard is None:
        return []
    found = stretches(levels_of_file(_file(root, recording)), STEP_S, [], min_s=spec['min_gap_s'], clear_s=0.0, percentile_without_words=10)
    pieces = fill(found, seconds, spec['join_s'])
    if not pieces:
        return []
    return placements(recording, pieces, float(row['start']), head, tail, name, curve=curve, target_db=sample[len(sample) // 2] + heard,
                      ambient=(ambient['identity'], 0.0))


def main(argv: list[str]) -> int:
    if argv != ['relay']:
        print('usage: room_fill.py relay < {"rows": [...], "root": DIR}', file=sys.stderr)
        return 2
    asked = json.loads(sys.stdin.read())
    rules = json.loads(RULES.read_text())
    rows, relaid, recordings = [], [], recordings_of(asked['rows'])
    for k, row in enumerate(asked['rows']):
        if not looped(row):
            rows.append(None)
            continue
        laid = relay(row, asked.get('root') or '.', rules, recordings)
        rows.append(laid)
        relaid.append({'row': k, 'seconds': float(TRIM.search(row['audio_filters']).group(1)) if TRIM.search(row['audio_filters']) else None,
                       'sample_s': round(int(LOOP.search(row['audio_filters']).group(1)) / 48000, 4), 'pieces': len(laid), 'silent': not laid})
    print(json.dumps({'rows': rows, 'relaid': relaid}))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
