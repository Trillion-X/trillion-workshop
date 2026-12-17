"""The words a made cut shows on screen, judged by patterns from the owner's rows: a part label that reads only "Part N", no long
title card or sentence before the piece starts, and no internal marker (a speed such as 0.5x, slow-mo, a frame counter, a debug
tag) in a cut headed for publishing.

Why (Dec 4 2026, about 12:40 PM CST, an owner watching a short-form cut): "The on-screen part label is Part 1 (Part N) only, never
the series full name or a sentence before the video starts" and "the 0.5x speed label on the [matched comparison] was an internal
marker". The second was burned into a comparison clip the cutter placed, so it was in no overlay spec: the words are read from the
cut's own frames as well as from the spec.

Where the words come from:
  spec    every overlay event with text ({type, id, text, at | times, out}); a caption that follows the spoken words (an event with
          times and group, or follows_speech true) is speech, not a label or a title
  frames  the cut's own picture every every_s (default 1 s, from 0 to its end), read by tesseract (the frame in grey, page mode 12: sparse text with
          orientation, which read a small boxed 0.5x on every frame where mode 11 on colour missed two in three; its TSV words at confidence of
          at least min_conf, default 60, grouped by line); a line whose words are at least 80% those of an overlay event up then
          is that event's, so what is left is text burned into the picture (a source's own label, a title card)

check fields (each optional, at least one of forbid, label, opening):
  forbid    [regex]  text that must never show (case-insensitive search), on any event or frame line, speech included
  label     {when: regex, must: regex}  a line that matches when (case-insensitive search) must match must in full (case-sensitive)
  opening   {within_s, max_words}  no text other than speech starts before within_s with more than max_words words
  allow     [regex]  a line that matches one in full is allowed (a format whose row allows a marker)
  read      ["spec", "frames"]  where words are read (default both); every_s, min_conf
  reader    "tesseract" (default) or "vision": the frames read by this computer's own text recognition (Vision, accurate, the
            reader of tools/track-and-compare-movement/do-work/read_text.swift, built once into the work folder); min_conf is then
            its confidence times 100. Why (Dec 16 2026): white words over a moving court in a 304 x 540 preview frame
            (a domain over an offer's call-to-action) were read by Vision and by tesseract in no grey, scale or threshold tried
value: how many problems; detail.problems lists each with its text, where it came from and when.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

def norm(word):
    return re.sub(r'[^0-9a-z]', '', str(word).lower())


def follows_speech(e):
    if 'follows_speech' in e:
        return bool(e['follows_speech'])
    return bool(e.get('times')) and isinstance(e.get('group'), dict)


def spec_items(events):
    out = []
    for e in events or []:
        text = str(e.get('text') or '').strip()
        if not text:
            continue
        start = e.get('at') if e.get('at') is not None else (e.get('times') or [None])[0]
        out.append({'from': 'spec', 'id': e.get('id'), 'type': e.get('type'), 'text': text, 'at': start, 'out': e.get('out'),
                    'speech': follows_speech(e)})
    return out


def ocr_frame(url, t, min_conf):
    """[line text] tesseract reads in the cut's frame at t (its TSV words at confidence >= min_conf, joined by line)"""
    pic = subprocess.run([FFMPEG, '-nostdin', '-v', 'error', '-ss', f'{t:.3f}', '-i', str(url), '-frames:v', '1', '-an', '-vf', 'format=gray',
                          '-f', 'image2pipe', '-c:v', 'png', '-'], capture_output=True)
    if pic.returncode or not pic.stdout:
        raise RuntimeError(f'no picture of the cut at {t:.3f} s: {pic.stderr.decode(errors="replace")[-200:]}')
    r = subprocess.run(['tesseract', 'stdin', 'stdout', '--psm', '12', 'tsv'], input=pic.stdout, capture_output=True)
    if r.returncode:
        raise RuntimeError(f'tesseract could not read the frame at {t:.3f} s: {r.stderr.decode(errors="replace")[-200:]}')
    lines = {}
    for row in r.stdout.decode(errors='replace').splitlines()[1:]:
        f = row.split('\t')
        if len(f) < 12 or not f[11].strip():
            continue
        try:
            conf = float(f[10])
        except ValueError:
            continue
        if conf < min_conf:
            continue
        lines.setdefault((f[2], f[3], f[4]), []).append(f[11].strip())
    return [' '.join(ws) for ws in lines.values()]


def vision_reader(work=None):
    """a read(url, t, min_conf) -> [line text] that reads the frame at t with this computer's Vision text recognition; the
    reader is the Workshop's one Vision reader (track-and-compare-movement read_text.swift), compiled once into work"""
    sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'track-and-compare-movement' / 'do-work'))
    import text_in_picture  # noqa: E402  the one place read_text.swift is built
    work = work or os.path.join(tempfile.gettempdir(), 'on-screen-text-vision')
    os.makedirs(work, exist_ok=True)
    program = text_in_picture.reader(work)

    def read(url, t, min_conf):
        with tempfile.TemporaryDirectory(dir=work) as folder:
            frame = os.path.join(folder, 'frame.png')
            pic = subprocess.run([FFMPEG, '-nostdin', '-v', 'error', '-ss', f'{t:.3f}', '-i', str(url), '-frames:v', '1', '-an', '-y', frame],
                                 capture_output=True)
            if pic.returncode or not os.path.exists(frame) or not os.path.getsize(frame):
                raise RuntimeError(f'no picture of the cut at {t:.3f} s: {pic.stderr.decode(errors="replace")[-200:]}')
            got = subprocess.run([program, frame], capture_output=True, text=True)
            lines = [line for line in got.stdout.splitlines() if line.strip()]
            answer = json.loads(lines[-1]) if lines else {'error': got.stderr[-200:]}
            if 'error' in answer:
                raise RuntimeError(f'the Vision reader could not read the frame at {t:.3f} s: {answer["error"]}')
            return [w['text'] for w in answer.get('words', []) if float(w.get('confidence', 0)) * 100 >= min_conf]
    return read


def frame_items(url, duration, events, every_s=1.0, min_conf=60, read=ocr_frame):
    """[{from: frames, text, at, out}] of the words burned into the picture: each frame's lines less the words of the overlay events
    up at that time, the same line on following frames joined into one item"""
    spec = spec_items(events)
    items, t, n = [], 0.0, 0
    while t < duration - 1e-6:
        up = set()
        for s in spec:
            if s['at'] is not None and s['out'] is not None and s['at'] - 0.05 <= t < s['out'] + 0.05:
                up.update(norm(w) for w in s['text'].split())
        try:
            lines = read(url, t, min_conf)
        except RuntimeError:
            # The container can run past the picture (its sound is longer: a picture of 18.5 s in a file of 18.517 s), so the last
            # sample may land after the last frame. Only that last sample is read again half a step earlier, so the final seconds,
            # where an end card would sit, are still read; a frame missing anywhere else stays a refusal (Dec 16 2026).
            if t < duration - every_s - 1e-6:
                raise
            lines = read(url, max(0.0, t - every_s / 2), min_conf)
        for line in lines:
            words = [w for w in line.split() if norm(w)]
            # a line the overlay up now shows (most of its words are that overlay's) is the overlay's; any other line is kept whole
            if not words or sum(norm(w) in up for w in words) >= 0.8 * len(words) or not any(len(norm(w)) >= 2 for w in words):
                continue
            text = ' '.join(words)
            last = next((x for x in reversed(items) if x['text'] == text), None)
            if last and abs(last['out'] - t) < 1e-6:
                last['out'] = round(t + every_s, 3)
            else:
                items.append({'from': 'frames', 'text': text, 'at': round(t, 3), 'out': round(t + every_s, 3), 'speech': False})
        n += 1
        t = n * every_s
    return items


def judge(c, items):
    """the problems of the items against the check's forbid, label, opening and allow"""
    forbid = [re.compile(p, re.I) for p in c.get('forbid') or []]
    allow = [re.compile(p) for p in c.get('allow') or []]
    label = c.get('label') or {}
    when = re.compile(label['when'], re.I) if label.get('when') else None
    must = re.compile(label['must']) if label.get('must') else None
    opening = c.get('opening') or {}
    problems = []
    for x in items:
        text = x['text']
        if any(a.fullmatch(text) for a in allow):
            continue
        where = {k: x.get(k) for k in ('from', 'id', 'type', 'at', 'out') if x.get(k) is not None}
        for p in forbid:
            m = p.search(text)
            if m:
                problems.append({**where, 'text': text, 'problem': f'shows {m.group(0)!r}, which matches {p.pattern!r}'})
        if x['speech']:
            continue
        if when and must and when.search(text) and not must.fullmatch(text.strip()):
            problems.append({**where, 'text': text, 'problem': f'a label must read {must.pattern!r} only'})
        if opening.get('within_s') is not None and x.get('at') is not None and float(x['at']) < float(opening['within_s']):
            words = len(text.split())
            if words > int(opening.get('max_words', 3)):
                problems.append({**where, 'text': text, 'problem': f'{words} words on screen in the first {opening["within_s"]} s '
                                                                   f'(at most {opening.get("max_words", 3)} outside the speech)'})
    return problems


def measure(c, url, duration, events, cache=None, read=None):
    """(count of problems, detail)"""
    sources = c.get('read') or ['spec', 'frames']
    items = spec_items(events) if 'spec' in sources else []
    reader = c.get('reader') or 'tesseract'
    if reader not in ('tesseract', 'vision'):
        raise RuntimeError(f'reader must be tesseract or vision, not {reader!r}')
    if 'frames' in sources:
        key = ('frames', reader, float(c.get('every_s', 1.0)), float(c.get('min_conf', 60)))
        if cache is not None and key in cache:
            burned = cache[key]
        else:
            read = read or (vision_reader() if reader == 'vision' else ocr_frame)
            burned = frame_items(url, duration, events, float(c.get('every_s', 1.0)), float(c.get('min_conf', 60)), read)
            if cache is not None:
                cache[key] = burned
        items = items + burned
    problems = judge(c, items)
    return len(problems), {'problems': problems[:60], 'read': sources, 'items': len(items),
                           'burned': [x for x in items if x['from'] == 'frames'][:60]}


def places(detail):
    return [(f"{p['text'][:60]!r}: {p['problem']}", p.get('at'), p.get('out')) for p in detail.get('problems', [])]
