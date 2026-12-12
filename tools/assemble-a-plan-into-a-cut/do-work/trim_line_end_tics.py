#!/usr/bin/env python3
"""Trim the tics that end a spoken line ("right?", "okay?", "you know") out of a spans file, where the sound measures quiet.

usage: assemble.py trim-tics --request REQUEST.json      (or trim_line_end_tics.py --request REQUEST.json)

The request:
  spans      the spans file the sound step graded and the cutter reads: {"spans": [{clip, source, from, to, text, words, ...}]},
             or a plan whose "segments" are its spans (words: [{text, start, end}] in source seconds, from the word timer,
             whisper large-v3-turbo; a span without words takes its clip's words from the request's words file)
  tics       the tic phrases, a list (["okay?", "right?", "you know"]) or {"row": "piece_checks.no-verbal-tics-kept.bar.tics"}
             read from rows; never a list in this program
  floor_db   the level (dBFS, 5 ms RMS) under which the sound is quiet: a number or {"row": "loudness.silence_below_db"}
  rows       the person's rows the {"row": ...} fields are read from
  grades     optional: the grade file of the spans (grade-and-repair-speech-audio's grades.json, {handle_seconds, spans: {key:
             {audio, audio_from, audio_to, ...}}}); each new part gets its own graded file cut from its span's graded file at
             from - handle .. to + handle, and its row copied with derived_from
  words      optional: {clip: words file} the cutter reads a clip's word times from; a trimmed tic's words get their measured
             start and end there (the whisper times kept as start_heard / end_heard), so the cutter's edge room stops before it
  sound      optional: {clip: {"path": file, "starts_at": source second}}: where a clip's level map is read. Else the span's
             graded file when it holds the whole window, else the span's source
  options    optional numbers: room_margin_db (6: the floor is raised to the window's own room, its middle level outside the words,
             plus this, where that is louder than floor_db), max_offset_s (0.6, the most whisper's word edges are taken to be off), min_quiet_s (0.05, a quiet
             run shorter than this is not a pause), min_sound_s (0.03, a burst of sound shorter than this is a click),
             word_over_floor_db (6, a stretch whose loudest frame is within this of the floor is a breath, not a word), dip_db (12)
             and dip_reach_s (0.15: a dip between two words that run together has the level rise this much on both sides within
             this time), step_s (0.005)

A tic is a run of span words equal to a tic phrase, both matched as tokens: lower case, punctuation dropped ("okay?" = "Okay."),
and each spelling made one by spellings (read-data/tic-spellings.json: ok = okay, y'know = you know; a request's spellings, a
dict or {"row": ...}, replace it), so a row lists a tic once. It must close a clause: the word before
it ends with , . ? ! or ; and the tic is the span's last words, or the word after it starts a new sentence (a capital), or the tic
ends with its own , . ? ! ("the pole, okay, because").
For each, the level map is read from the word before it to the word after it (or 0.6 s past the tic when it ends the span), in 5 ms
steps, and cut into sound and quiet at floor_db. The word before and the tic are matched to the sound in that map whose edges are
nearest their whisper edges (whisper's edges are off by up to half a second): when a quiet run lies between them, the kept part ends
where the sound drops under the floor and the tic gets its measured start and end; when none does, the cut is at the level's
minimum between them. A tic that ends a span shortens the span; one inside it splits it at the quiet, the second part starting where
the next word's sound starts. Spans with no tic are left exactly as they were. The level map is read from the request's sound for the
clip, else from the span's graded file (as far as it reaches), else from the span's source.

Writes the spans file (and grades and words files) in place, keeping each first as <name>.before-tics.json once. The last line is
{"result": {"tics": [{clip, tic, kept_end, tic_start, tic_end, by}], "spans": n, "changed": [keys]}} or {"result": {"error": ...}}
with exit 2.
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'read-data'))
from fill import Refused  # noqa: E402
from spans import span_key  # noqa: E402

OPTIONS = {'max_offset_s': 0.6, 'min_quiet_s': 0.05, 'min_sound_s': 0.03, 'word_over_floor_db': 6, 'dip_db': 12, 'dip_reach_s': 0.15, 'room_margin_db': 6,
           'step_s': 0.005}


def from_rows(value, rows):
    if isinstance(value, dict) and set(value) == {'row'}:
        here = rows
        for part in value['row'].split('.'):
            if not isinstance(here, dict) or part not in here:
                raise Refused(f'rows has no {value["row"]} (stopped at {part!r})')
            here = here[part]
        if isinstance(here, str) and re.fullmatch(r'-?\d+(\.\d+)?', here.strip()):
            return float(here)
        return here
    return value


SPELLINGS = json.loads((HERE.parent / 'read-data' / 'tic-spellings.json').read_text())['spellings']


def token(word, spellings=None):
    """a word's tokens as matched: lower case, its punctuation dropped, its spelling made the one a tic list uses (ok = okay)"""
    t = re.sub(r"[.,!?;:\"“”()]+", '', word.lower().replace('’', "'")).strip().strip("'") or word.lower().strip()
    return (spellings if spellings is not None else SPELLINGS).get(t, t).split()


def levels(path, starts_at, a, b, step):
    """[(source second, dBFS)] of the sound at path (which holds source second starts_at at its 0) from a to b, in step-second frames"""
    rate = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate', '-of', 'csv=p=0', str(path)],
                          capture_output=True, text=True).stdout.strip()
    if not rate:
        raise Refused(f'{path} has no sound to read')
    n = max(1, round(int(rate) * step))
    r = subprocess.run([FFMPEG, '-nostdin', '-hide_banner', '-nostats', '-ss', f'{max(0.0, a - starts_at):.3f}', '-t', f'{b - a:.3f}',
                        '-i', str(path), '-af', f'aformat=channel_layouts=mono,asetnsamples=n={n}:p=0,astats=metadata=1:reset=1,'
                        'ametadata=print:key=lavfi.astats.Overall.RMS_level', '-f', 'null', '-'], capture_output=True, text=True)
    times = [float(x) for x in re.findall(r'pts_time:([\d.]+)', r.stderr)]
    values = [-120.0 if v in ('-inf', 'nan') else float(v) for v in re.findall(r'RMS_level=(-?[\d.]+|-inf|nan)', r.stderr)]
    if not times:
        raise Refused(f'no levels were read from {path} at {a:.2f}-{b:.2f} s: {r.stderr.strip()[-200:]}')
    base = max(a, starts_at)
    return [(round(base + t, 4), v) for t, v in zip(times, values)]


def islands(lv, floor, o):
    """[(start, end)] of the stretches of sound (at or over floor): a burst that is no word counted as quiet, then a quiet run shorter
    than min_quiet_s as sound"""
    step = o['step_s']
    runs, cur = [], None
    for t, v in lv:
        loud = v >= floor
        if cur and cur[0] == loud:
            cur[2] = t + step
        else:
            cur = [loud, t, t + step]
            runs.append(cur)
    # bursts first: a stretch whose loudest frame stays within word_over_floor_db of the floor (a breath, the room) or shorter than
    # min_sound_s (a click) is not a word; once it is quiet the pause around it is whole, and a quiet run shorter than min_quiet_s
    # (a word's own flicker) is sound
    for r in runs:
        if r[0]:
            peak = max(v for t, v in lv if r[1] <= t < r[2])
            if r[2] - r[1] < o['min_sound_s'] or peak < floor + o['word_over_floor_db']:
                r[0] = False
    runs = joined(runs)
    for r in runs:
        if not r[0] and r[2] - r[1] < o['min_quiet_s'] and r is not runs[0] and r is not runs[-1]:
            r[0] = True
    runs = joined(runs)
    return [(round(r[1], 4), round(r[2], 4)) for r in runs if r[0]]


def joined(runs):
    """runs with each next to one of its own kind made one"""
    out = []
    for r in runs:
        if out and out[-1][0] == r[0]:
            out[-1][2] = r[2]
        else:
            out.append(list(r))
    return out


def find_tics(words, tics, spellings=None):
    """[(first index, last index)] of the tic phrases in words that end a line; a phrase and the words are matched as tokens, case,
    punctuation and spelling aside (a word may give two tokens: y'know = you know)"""
    phrases = [sum((token(x, spellings) for x in t.split()), []) for t in tics]
    toks = [token(w['text'], spellings) for w in words]
    found = []
    for i in range(1, len(words)):
        for p in phrases:
            j, got = i, list(toks[i])
            while len(got) < len(p) and j + 1 < len(words):
                j += 1
                got += toks[j]
            if got != p:
                continue
            before = words[i - 1]['text'].strip()
            after = words[j + 1]['text'].strip() if j + 1 < len(words) else ''
            last = words[j]['text'].strip()
            # a tag between a clause and what follows: after a stop, and closing its own clause (the line's end, a capital
            # next, or its own , . ? !: "the pole, okay, because")
            if before[-1:] in ',.?!;' and (not after or after[:1].isupper() or last[-1:] in ',.?!;'):
                found.append((i, j))
                break
    return found


def place(lv, floor, prev, tic, nxt, o):
    """where the kept part ends, and the tic's start and end, from the level map: (kept_end, tic_start, tic_end, next_start, by)"""
    isl = islands(lv, floor, o)
    if not isl:
        raise Refused(f'no sound over {floor} dB near {prev["text"]!r} {tic[0]["text"]!r}')
    best = None
    for k in range(len(isl) - 1):  # the word before on one stretch of sound, the tic on the next
        cost = abs(isl[k][1] - prev['end']) + abs(isl[k + 1][0] - tic[0]['start'])
        theirs = nxt is not None and abs(isl[k + 1][0] - nxt['start']) < abs(isl[k + 1][0] - tic[0]['start'])
        if abs(isl[k][1] - prev['end']) <= o['max_offset_s'] and abs(isl[k + 1][0] - tic[0]['start']) <= o['max_offset_s'] \
                and not theirs and (best is None or cost < best[0]):
            best = (cost, isl[k][1], isl[k + 1][0], isl[k + 1][1], following(isl[k + 2:], nxt), 'quiet run')
    if best is not None:  # a quiet run between them is the cut; only without one is a dip looked for
        return ended(lv, best[1:], nxt, o)
    for k, (a, b) in enumerate(isl):  # both on one stretch: the cut is at the dip between two words nearest the tic's word time
        t = dip(lv, a, b, tic[0]['start'], o)
        if t is None:
            continue
        cost = abs(b - tic[-1]['end']) + abs(t - tic[0]['start'])
        if abs(b - tic[-1]['end']) <= o['max_offset_s'] and abs(t - tic[0]['start']) <= o['max_offset_s'] and (best is None or cost < best[0]):
            best = (cost, t, round(t + o['step_s'], 4), b, following(isl[k + 1:], nxt), 'level minimum')
    if best is None:
        raise Refused(f'the sound near {tic[0]["text"]!r} at {tic[0]["start"]:.2f} s matches neither a quiet run nor a dip within '
                      f'{o["max_offset_s"]} s of its word times')
    return ended(lv, best[1:], nxt, o)


def following(later, nxt):
    """where the next word's sound starts: the later stretch of sound nearest its word time (a click before it is not it), or the
    first later stretch when no next word is known"""
    if not later:
        return None
    return (min(later, key=lambda r: abs(r[0] - nxt['start'])) if nxt else later[0])[0]


def ended(lv, found, nxt, o):
    """found with the tic's end at the dip before the next word when the tic's sound runs on into it (no quiet between them):
    the stretch of sound is cut where the next word begins, never carried to its end"""
    kept_end, tic_start, tic_end, next_start, by = found
    if nxt is not None and tic_end > nxt['start'] + o['max_offset_s']:
        t = dip(lv, tic_start, tic_end, nxt['start'], o)
        if t is None:
            raise Refused(f'the tic at {tic_start:.2f} s runs into the next word with no quiet and no dip between them')
        tic_end, next_start, by = t, round(t + o['step_s'], 4), by + ', ended at the dip before the next word'
    return kept_end, tic_start, tic_end, next_start, by


def dip(lv, a, b, near, o):
    """the time of the dip between two words inside the sound a..b nearest `near`: a frame lowest within its own 25 ms either side,
    with the level rising dip_db above it within dip_reach_s on both sides (a dip inside a word's fade does not rise again)"""
    inside = [(t, v) for t, v in lv if a <= t < b]
    found = []
    for i, (t, v) in enumerate(inside):
        around = [x for s0, x in inside if abs(s0 - t) <= 0.025]
        if v > min(around):
            continue
        before = [x for s0, x in inside if t - o['dip_reach_s'] <= s0 < t]
        after = [x for s0, x in inside if t < s0 <= t + o['dip_reach_s']]
        if before and after and max(before) - v >= o['dip_db'] and max(after) - v >= o['dip_db']:
            found.append(t)
    # a flat bottom is one dip, cut at its middle
    groups = []
    for t in found:
        if groups and t - groups[-1][-1] <= o['step_s'] * 1.5:
            groups[-1].append(t)
        else:
            groups.append([t])
    middles = [round(g[len(g) // 2] if len(g) % 2 else (g[len(g) // 2 - 1] + g[len(g) // 2]) / 2, 4) for g in groups]
    return min(middles, key=lambda t: abs(t - near)) if middles else None


def cut_graded(src, row, a, b, out):
    subprocess.run([FFMPEG, '-nostdin', '-y', '-loglevel', 'error', '-ss', f'{a - row["audio_from"]:.3f}', '-t', f'{b - a:.3f}', '-i', str(src),
                    '-c:a', 'pcm_s24le', str(out)], check=True)


def keep_first(path):
    keep = path.with_name(path.stem + '.before-tics.json')
    if not keep.exists():
        shutil.copyfile(path, keep)


def split_text(text, phrase):
    """(before, after) of text around the line-end phrase, the before ended as a sentence"""
    words = [re.escape(w) for w in phrase.split()]
    m = re.search(r',?\s*' + r'\s+'.join(words) + r'(?=$|\s)', text, re.I)
    if not m:
        return text, ''
    before, after = text[:m.start()].rstrip(' ,;'), text[m.end():].strip()
    if before and before[-1] not in '.?!':
        before += '.'
    return before, after


def run(req):
    rows = req.get('rows') or {}
    tics = from_rows(req.get('tics'), rows)
    if not isinstance(tics, list) or not tics or not all(isinstance(t, str) for t in tics):
        raise Refused('the request needs tics: a list of phrases, or {"row": ...} naming one')
    spellings = from_rows(req['spellings'], rows) if 'spellings' in req else SPELLINGS
    if not isinstance(spellings, dict):
        raise Refused('spellings is {spelling: the words it is matched as}, or {"row": ...} naming one')
    spellings = {k.lower(): v.lower() for k, v in spellings.items()}
    floor = from_rows(req.get('floor_db'), rows)
    if not isinstance(floor, (int, float)):
        raise Refused('the request needs floor_db: a number, or {"row": ...} naming one')
    o = {**OPTIONS, **(req.get('options') or {})}
    spans_path = Path(req['spans'])
    spans = json.loads(spans_path.read_text())
    grades_path = Path(req['grades']) if req.get('grades') else None
    grades = json.loads(grades_path.read_text()) if grades_path else None
    words_files = {c: Path(p) for c, p in (req.get('words') or {}).items()}
    words_of = {c: json.loads(p.read_text()) for c, p in words_files.items()}
    sound = req.get('sound') or {}
    found, changed, out_spans = [], [], []
    key_of = 'spans' if 'spans' in spans else 'segments'  # a spans file, or a plan whose segments are its spans
    for s in spans[key_of]:
        ws = s.get('words') or [w for w in words_of.get(s.get('clip'), {}).get('words', [])
                                if s.get('from') is not None and s['from'] - 0.05 <= w['start'] < s['to']]
        hits = find_tics(ws, tics, spellings)
        if not hits or 'clip' not in s:
            out_spans.append(s)
            continue
        key = span_key(s)
        row = (grades or {}).get('spans', {}).get(key)
        parts, start, text = [], s['from'], s.get('text', '')
        for i, j in hits:
            prev, tic = ws[i - 1], ws[i:j + 1]
            nxt = ws[j + 1] if j + 1 < len(ws) else None
            if nxt is None:  # the word after the span, from the clip's own word times when the request gives them
                nxt = next((w for w in words_of.get(s['clip'], {}).get('words', []) if w['start'] > tic[-1]['start'] + 0.01), None)
            a, b = prev['start'], (nxt['end'] if nxt else tic[-1]['end'] + o['max_offset_s'])
            if s['clip'] in sound:
                lv = levels(sound[s['clip']]['path'], sound[s['clip']]['starts_at'], a, b, o['step_s'])
            elif row and row.get('audio') and (grades_path.parent / row['audio']).is_file():
                # the span's graded sound, as far as it reaches: a tic it holds is measured where it is heard in the cut
                lv = levels(grades_path.parent / row['audio'], row['audio_from'], max(a, row['audio_from']), min(b, row['audio_to']), o['step_s'])
            else:
                lv = levels(s['source'], 0.0, a, b, o['step_s'])
            # the floor is the row's, raised to this recording's own room plus a margin where the room is louder (a room at -45 dB
            # under a -50 floor is all sound): the middle level of the window outside the words heard
            heard = [(w['start'] - 0.03, w['end'] + 0.03) for w in ws + ([nxt] if nxt else [])]
            room = sorted(v for t0, v in lv if not any(x <= t0 <= y for x, y in heard))
            here = max(floor, room[len(room) // 2] + o['room_margin_db']) if room else floor
            kept_end, tic_start, tic_end, next_start, by = place(lv, here, prev, tic, nxt, o)
            phrase = ' '.join(w['text'] for w in tic)
            if j + 1 < len(ws) and next_start is None:
                raise Refused(f'{key}: the words after {phrase!r} at {tic[0]["start"]:.2f} s have no sound found to start the next part; '
                              f'nothing was changed')
            before, text = split_text(text, phrase)
            if not text and j + 1 < len(ws):  # the span's text does not hold the tic: its parts say their own words
                before, text = ' '.join(w['text'] for w in ws[:i] if w['start'] >= start - 0.05), ' '.join(w['text'] for w in ws[j + 1:])
                before = before.rstrip(' ,;') + ('' if before.rstrip(' ,;')[-1:] in '.?!' else '.')
            parts.append((start, round(kept_end, 3), before, [w for w in ws[:i] if w['start'] >= start - 0.05]))
            found.append({'clip': s['clip'], 'span': key, 'tic': phrase, 'kept_end': round(kept_end, 3), 'tic_start': round(tic_start, 3),
                          'tic_end': round(tic_end, 3), 'by': by, 'heard': [tic[0]['start'], tic[-1]['end']], 'floor_db': round(here, 1)})
            # the clip's word file: each tic word (the same word, heard within max_offset_s) gets the measured edges
            clip_words = words_of.get(s['clip'], {}).get('words', [])
            for n, t in enumerate(tic):
                near = [w for w in clip_words if token(w['text']) == token(t['text'])
                        and abs(w.get('start_heard', w['start']) - t['start']) <= o['max_offset_s']]
                if not near:
                    continue
                w = min(near, key=lambda w: abs(w.get('start_heard', w['start']) - t['start']))
                w.setdefault('start_heard', w['start'])
                w.setdefault('end_heard', w['end'])
                w.update(start=round(tic_start, 3) if n == 0 else w['start'], end=round(tic_end, 3) if n == len(tic) - 1 else w['end'],
                         edge_why=f'measured at the tic trim (trim_line_end_tics.py): {by}')
            start = round(next_start, 3) if (j + 1 < len(ws) and next_start is not None) else None
        if start is not None and start < s['to'] and text.strip():
            parts.append((start, s['to'], text, [w for w in ws if w['start'] >= start - 0.05]))
        new = [{**s, 'from': a0, 'to': b0, 'text': t0, **({'words': w0} if 'words' in s else {}),
                'tic_trimmed': [f['tic'] for f in found if f['span'] == key]} for a0, b0, t0, w0 in parts]
        for n, part in enumerate(new):
            if len(new) > 1 and part.get('beat'):
                part['beat'] = f"{s['beat']}{'abcdefghijklmnopqrstuvwxyz'[n]}"
            if row:
                h = grades['handle_seconds']
                k2 = span_key(part)
                af, at = round(part['from'] - h, 3), round(part['to'] + h, 3)
                audio = f'audio/{k2}.wav'
                cut_graded(grades_path.parent / row['audio'], row, af, at, grades_path.parent / audio)
                grades['spans'][k2] = {**row, 'audio': audio, 'audio_from': af, 'audio_to': at, 'text': part['text'],
                                       'derived_from': {'row': key, 'why': 'line-end tic trimmed at measured quiet (trim_line_end_tics.py)'}}
        out_spans.extend(new)
        changed.append(key)
    if changed:
        keep_first(spans_path)
        spans_path.write_text(json.dumps({**spans, key_of: out_spans}, indent=1))
        if grades_path:
            keep_first(grades_path)
            grades_path.write_text(json.dumps(grades, indent=1))
        for c, p in words_files.items():
            keep_first(p)
            p.write_text(json.dumps(words_of[c], indent=1))
    return {'tics': found, 'spans': len(out_spans), 'changed': changed, 'floor_db': floor}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--request', help='the request file (default: one JSON object on stdin)')
    a = ap.parse_args(argv)
    try:
        req = json.loads(Path(a.request).read_text() if a.request else sys.stdin.read())
        result = run(req)
    except (Refused, json.JSONDecodeError, KeyError, OSError, subprocess.CalledProcessError) as err:
        print(json.dumps({'result': {'error': str(err) if isinstance(err, Refused) else f'{type(err).__name__}: {err}'}}))
        return 2
    print(json.dumps({'result': result}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
