"""The face in the picture, from the request's face reader: held frames with open eyes, and graphics kept clear of the face.

The face reader is a command (DATA: "face_reader": {"argv": [...]}) given picture files after its argv. It prints one line per file,
in order: `<name> eyes <open> ... mouth <open> box <x> <y> <w> <h>` (eye and mouth openness as height/width ratios, the face box
in pixels from the top left), or a line without "eyes" when it finds no face. Apple Vision's face landmarks give these numbers on a
Mac; any reader that prints the same line can stand in.
"""
import glob
import re
import shutil
import subprocess
import threading

import numpy as np
from PIL import Image

import media
from fill import Refused
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

EYES = re.compile(r'eyes ([\d.-]+) .*mouth ([\d.-]+)')
BOX = re.compile(r'box (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)')


class FaceReader:
    def __init__(self, reader):
        if not reader or not reader.get('argv'):
            raise Refused('this plan cuts recordings, so the request needs "face_reader": {"argv": [...]}, a command that prints one '
                          'eyes/mouth/box line per picture file (README: The face reader)')
        self.argv = [str(a) for a in reader['argv']]
        self.kept, self.ident = None, {}
        # boxes() calls between their start and their answer, and those whose frames are read and wait for the reader
        self._cv = threading.Condition()
        self._active, self._waiting = 0, []

    def keep_boxes(self, kept, ident):
        """read and keep each window's face boxes as a fact (kept_facts.Kept of fact faces), the recordings named by ident"""
        self.kept, self.ident = kept, ident or {}

    def lines(self, pngs):
        r = subprocess.run([*self.argv, *map(str, pngs)], capture_output=True, text=True)
        if r.returncode:
            raise Refused(f'the face reader failed ({r.returncode}): {r.stderr.strip()[-400:]}')
        return r.stdout.strip().splitlines()

    def box(self, png):
        """(x, y, w, h) of the face in one picture, or None"""
        m = BOX.search('\n'.join(self.lines([png])))
        return tuple(float(v) for v in m.groups()) if m else None

    def _flush_if_all_wait(self):
        """(the lock held) when every boxes() call under way is waiting for the reader, one reader run answers all of them; a run
        whose lines do not match its pictures one to one is run again for each call alone"""
        if not self._waiting or len(self._waiting) < self._active:
            return
        batch, self._waiting = self._waiting, []
        pictures = [png for job in batch for png in job[0]]
        try:
            said = self.lines(pictures) if pictures else []
            if len(said) == len(pictures):
                at = 0
                for job in batch:
                    job[1], at = said[at:at + len(job[0])], at + len(job[0])
            else:
                for job in batch:
                    job[1] = self.lines(job[0]) if job[0] else []
        except Exception as error:  # every waiting call is answered with the reader's refusal
            for job in batch:
                job[2] = error
        self._cv.notify_all()

    def _read_together(self, pngs):
        """the reader's lines for pngs, from one reader run shared with every other boxes() call waiting at the same moment (each
        run starts the reader's model again: 14 runs one after another were most of a long-form cut's 293 s of graphics, Dec 3 2026)"""
        job = [list(pngs), None, None]
        with self._cv:
            self._waiting.append(job)
            self._flush_if_all_wait()
            while job[1] is None and job[2] is None:
                self._cv.wait()
        if job[2] is not None:
            raise job[2]
        return job[1]

    def boxes(self, src, chain, t0, secs, work, name, count):
        """face boxes on up to count frames spread over source seconds t0 .. t0+secs; with keep_boxes, read from the kept fact of
        this window, look and count when there is one, else read and kept"""
        from kept_facts import Kept, part_of
        identity, part = self.ident.get(src), part_of(t0, secs) + '|' + Kept.short({'chain': chain, 'count': count})
        got = self.kept.get(identity, part) if self.kept is not None else None
        if got is not None:
            return [tuple(b) for b in got]
        d = work / 'faces' / name
        with self._cv:
            self._active += 1
        try:
            d.mkdir(parents=True, exist_ok=True)
            media.run(['-ss', f'{t0:.3f}', '-t', f'{secs:.3f}', '-i', src, '-an', '-vf', f'{chain},fps={count / max(secs, 0.5):.4f}', '-frames:v', str(count),
                       str(d / 'f%02d.png')])
            said = self._read_together(sorted(glob.glob(str(d / 'f*.png'))))
        finally:
            with self._cv:
                self._active -= 1
                self._flush_if_all_wait()
        found = [tuple(float(v) for v in m.groups()) for m in BOX.finditer('\n'.join(said))]
        shutil.rmtree(d, ignore_errors=True)
        if self.kept is not None:
            self.kept.put(identity, part, [list(b) for b in found])
        return found


def _small(png):
    return np.asarray(Image.open(png).convert('L').resize((240, 135)), dtype=np.float32)


def best_frame(reader, src, tc, work, tag, rules, match=True):
    """(time, eyes, mouth, ok, diff): an open-eyed frame (eyes >= eyes_open, mouth < mouth_max) within search_s of the source frame tc,
    the window widening by the rules' multiples. Of the open-eyed frames the one most like the frame at tc (mean grey difference) is
    taken, and the search widens past a window whose best still differs by more than match_diff (match False: it stops at the first
    window with one). With none, the frame with open eyes but an open mouth most like tc (ok False), else the most open eyes."""
    h = rules['hold']
    best, talking, rows = None, None, []
    for times in h['widen']:
        span = times * h['search_s']
        d = work / 'eyes' / f'{tag}-{span}'
        d.mkdir(parents=True, exist_ok=True)
        t0 = max(0.0, tc - span)
        media.run(['-ss', f'{t0:.3f}', '-t', f'{2 * span:.3f}', '-i', src, '-an', '-vf', f'fps={h["probe_fps"]},scale={h["probe_width"]}:-1', str(d / 'f%03d.png')])
        pngs = sorted(glob.glob(str(d / 'f*.png')))
        out = reader.lines(pngs)
        ref = _small(pngs[min(len(pngs) - 1, round((tc - t0) * h['probe_fps']))])
        rows = []
        for k, line in enumerate(out):
            m = EYES.search(line)
            if m:
                rows.append((t0 + k / h['probe_fps'], float(m[1]), float(m[2]), k))
        eyed = [(float(np.abs(_small(pngs[k]) - ref).mean()), (t, e, mo), mo < h['mouth_max']) for t, e, mo, k in rows if e >= h['eyes_open']]
        good = [g[:2] for g in eyed if g[2]]
        talking = min([*(g[:2] for g in eyed), *([talking] if talking else [])], default=None)
        if good:
            best = min([*good, *([best] if best else [])])
            if not match or best[0] <= h['match_diff']:
                break
    if best:
        return (*best[1], True, best[0])
    if talking:
        return (*talking[1], False, talking[0])
    if not rows:
        return (tc, -1.0, -1.0, False, None)
    return (*max(rows, key=lambda r: r[1] - 0.5 * r[2])[:3], False, None)


def away_left(reader, png, rules):
    """True when graphics go on the left: the face is in the right half of the frame, or no face is found"""
    face = reader.box(png)
    return face is None or face[0] + face[2] / 2 >= rules['frame']['width'] / 2


def calm_left(src, chain, t0, secs, band, rules):
    """True when the left probe box (rows band = (y0, y1) in frame pixels) moves no more than the right one over source seconds
    t0 .. t0+secs (a graphic never sits over the part of the picture where something is being shown or done)"""
    cp, W, H = rules['placement']['calm_probe'], rules['frame']['width'], rules['frame']['height']
    w, h = cp['width'], cp['height']
    raw = subprocess.run([FFMPEG, '-nostdin', '-v', 'error', '-ss', f'{t0:.3f}', '-t', f'{secs:.3f}', '-i', src, '-an', '-vf',
                          f'{chain},fps={cp["fps"]},scale={w}:{h},format=gray', '-f', 'rawvideo', '-'], capture_output=True, check=True).stdout
    f = np.frombuffer(raw, np.uint8).reshape(-1, h, w).astype(np.float32)
    if len(f) < 2:
        return True
    d = np.abs(np.diff(f, axis=0)).mean(axis=0)
    y0, y1, x = band[0] * h // H, band[1] * h // H, cp['x_px'] * w // W
    return float(d[y0:y1, :x].mean()) <= float(d[y0:y1, w - x:].mean())


def corner(reader, src, chain, t0, secs, size, inset, heights, calm, work, name, rules):
    """(left, y) of a side graphic of size (width, height): the face box on frames spread over t0 .. t0+secs, padded and raised by
    half its height for hair. The highest of heights where one side keeps clear of the face wins (both clear: the calmer side over
    calm = (seconds, band)); when no place is clear, the place that covers least of it."""
    width, height = size
    pad, W = rules['placement']['face_pad_px'], rules['frame']['width']
    boxes = reader.boxes(src, chain, t0, secs, work, name, rules['placement']['face_frames'])

    def covered(x0, y0):
        x1, y1 = x0 + width, y0 + height
        return sum(max(0.0, min(x1, fx + fw + pad) - max(x0, fx - pad)) * max(0.0, min(y1, fy + fh + pad) - max(y0, fy - fh / 2 - pad))
                   for fx, fy, fw, fh in boxes)
    places = [(covered(inset['left'], y), covered(W - inset['right'] - width, y), y) for y in heights]
    for left, right, y in places:
        if left == 0 and right == 0:
            return calm_left(src, chain, t0, min(secs, calm[0]), calm[1], rules), y
        if left == 0 or right == 0:
            return left == 0, y
    best = min((c, k, y) for k, (left, right, y) in enumerate(places) for c in (left, right))
    left, right, y = places[best[1]]
    return left <= right, y


HEAD = re.compile(r'head (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)')
LEGS = re.compile(r'legs (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)')


def people(reader, pictures):
    """{heads, legs}: [(x, y, w, h)] of every person's head and of every person's legs and feet (from the hips down) the request's
    person_reader finds in the pictures (DATA: "person_reader": {"argv"}, a command given picture files that prints one line per file
    holding " head x y w h" and " legs x y w h" for each person it finds them for; do-work/read_people.swift is one, on a Mac). The
    torso, between them, is the only part of a person a caption may cover."""
    if not pictures:
        return {'heads': [], 'legs': []}
    r = subprocess.run([*(str(a) for a in reader['argv']), *map(str, pictures)], capture_output=True, text=True)
    if r.returncode:
        raise Refused(f'the person reader failed ({r.returncode}): {r.stderr.strip()[-400:]}')
    return {name: [tuple(float(v) for v in m.groups()) for m in rx.finditer(r.stdout)] for name, rx in (('heads', HEAD), ('legs', LEGS))}


def heads(reader, pictures):
    """[(x, y, w, h)] of every person's head the person reader finds in the pictures (people(), heads only)"""
    return people(reader, pictures)['heads']


def frames_of(src, chain, t0, secs, folder, count):
    """count pictures spread over source seconds t0 .. t0+secs, in the clip's look and fitted to the frame"""
    folder.mkdir(parents=True, exist_ok=True)
    media.run(['-ss', f'{t0:.3f}', '-t', f'{secs:.3f}', '-i', src, '-an', '-vf', f'{chain},fps={count / max(secs, 0.5):.4f}', '-frames:v', str(count),
               str(folder / 'p%02d.png')])
    return sorted(folder.glob('p*.png'))


def clear_bottom(head_boxes, band, height, clear, head_rise, head_max_px=None, leg_boxes=()):
    """the lowest bottom line, inside band (top, bottom), for a box of this height that overlaps no head grown by clear on each side
    and head_rise of its own height upward (a pose's head points stop at the eyes and ears) and no person's legs or feet grown by
    clear (a caption covers the torso only); a box taller than head_max_px is not a head (a pose that joined two people) and is left
    out. When no line clears both, the line clear of every head that covers the fewest rows of legs (the lowest of equals); None when
    no line clears every head"""
    top, bottom = band
    heads = [(y - clear - h * head_rise, y + h + clear) for x, y, w, h in head_boxes if head_max_px is None or h <= head_max_px]
    legs = [(y - clear, y + h + clear) for x, y, w, h in leg_boxes]
    blocked = heads + legs
    lines = [bottom] + [a for a, _ in blocked] + [b + height for _, b in blocked]
    within = [c for c in lines if top + height <= c <= bottom and not any(a < c and c - height < b for a, b in heads)]
    over = lambda c: sum(max(0.0, min(c, b) - max(c - height, a)) for a, b in legs)
    clear_of_all = [c for c in within if over(c) == 0]
    if clear_of_all:
        return round(max(clear_of_all))
    return round(min(within, key=lambda c: (over(c), -c))) if within else None
