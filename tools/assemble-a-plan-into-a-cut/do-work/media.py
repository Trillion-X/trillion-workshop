"""Reading media with ffprobe and ffmpeg (lengths, streams, frames for analysis), and handing edits to the Workshop's
media-composition renderer. This file renders nothing itself: every cut, still and reel is an edit (media-composition's EDL)
rendered by tools/media-composition/do-work/render-an-edit.mjs, and the shot match is its match-shots.mjs.
"""
import json
import re
import shutil
import struct
import subprocess
import threading
import urllib.request
from pathlib import Path

from fill import Refused
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

FILTER_SPECIAL = set(":,;[]=\\")
COMPOSITION = Path(__file__).resolve().parents[2] / 'media-composition' / 'do-work'


def run(cmd):
    r = subprocess.run([FFMPEG, '-nostdin', '-y', '-hide_banner', '-loglevel', 'error', *cmd], capture_output=True, text=True)
    if r.returncode:
        raise Refused(f"ffmpeg failed ({r.returncode}): {r.stderr.strip()[-800:]}")


def lufs(path, start=None, seconds=None, channels=None):
    """the integrated loudness (ffmpeg ebur128) of a sound file, or of `seconds` of it from `start`, heard on `channels` channels when
    given (the compositor measures a placed stretch on 2); None when it has none"""
    span = (['-ss', str(round(start, 3))] if start is not None else []) + (['-t', str(round(seconds, 3))] if seconds is not None else [])
    layout = ['-ac', str(channels)] if channels else []
    err = subprocess.run([FFMPEG, '-nostdin', '-hide_banner', '-nostats', *span, '-i', str(path), *layout, '-af', 'ebur128', '-f', 'null', '-'],
                         capture_output=True, text=True).stderr
    m = re.search(r'I:\s+(-?[\d.]+) LUFS', err[err.rfind('Summary:'):])
    return float(m.group(1)) if m else None


def probe_dur(p):
    known = index_facts(p)
    if known:
        return known['seconds']
    return float(subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', str(p)],
                                capture_output=True, text=True, check=True).stdout)


# What a recording read over the Files stream holds (its length, whether it has pictures and sound), read from its sample
# index: an MP4 or QuickTime file keeps it in the moov box. Top-level box heads (16 bytes each) are read to find moov, then
# moov is read whole, each as one range with an end, which the stream reads as asked; ffprobe over the stream instead asks
# open ranges (bytes=N-), which the stream must read ahead for. Read once per recording. A file that is not MP4 or
# QuickTime, or whose index cannot be read, is probed with ffprobe as before.
_FACTS, _FACTS_LOCK = {}, threading.Lock()
_CONTAINERS = {b'ftyp', b'moov', b'mdat', b'free', b'skip', b'wide', b'uuid', b'pnot', b'meta'}


def _url_span(url):
    def read(offset, length):
        req = urllib.request.Request(url, headers={'Range': f'bytes={offset}-{offset + length - 1}'})
        with urllib.request.urlopen(req, timeout=60) as r:
            if r.status != 206:  # a server that ignores the range would send the whole file: never read it
                raise OSError(f'the stream answered {r.status} to a range')
            size = r.headers.get('Content-Range', '').rpartition('/')[2]
            return r.read(length + 1)[:length], int(size) if size.isdigit() else None
    return read


def _boxes(buf, start, end):
    at = start
    while at + 8 <= end:
        size, kind = struct.unpack('>I4s', buf[at:at + 8])
        head = 8
        if size == 1:
            size, head = struct.unpack('>Q', buf[at + 8:at + 16])[0], 16
        elif size == 0:
            size = end - at
        if size < head:
            return
        yield kind, at + head, min(at + size, end)
        at += size


def moov_facts(read_span):
    """{seconds, picture, sound, read_bytes} of an MP4 or QuickTime file read by read_span(offset, length) -> (bytes, file size),
    or None when the file is not one"""
    head, size = read_span(0, 16)
    read = len(head)
    at = 0
    while True:
        if len(head) < 8 or head[4:8] not in _CONTAINERS:
            return None
        box, kind = struct.unpack('>I', head[:4])[0], head[4:8]
        if box == 1:
            box = struct.unpack('>Q', head[8:16])[0]
        elif box == 0 and size:
            box = size - at
        if box < 8:
            return None
        if kind == b'moov':
            moov, _ = read_span(at, box)
            read += len(moov)
            break
        at += box
        if size is not None and at + 8 > size:
            return None
        head, _ = read_span(at, 16)
        read += len(head)
    mvhd = next((b for b in _boxes(moov, 8, len(moov)) if b[0] == b'mvhd'), None)
    if not mvhd:
        return None
    body = mvhd[1]
    if moov[body] == 1:
        scale, length = struct.unpack('>IQ', moov[body + 20:body + 32])
    else:
        scale, length = struct.unpack('>II', moov[body + 12:body + 20])
    kinds = set()
    for kind, b0, b1 in _boxes(moov, 8, len(moov)):
        if kind != b'trak':
            continue
        mdia = next((x for x in _boxes(moov, b0, b1) if x[0] == b'mdia'), None)
        hdlr = mdia and next((x for x in _boxes(moov, mdia[1], mdia[2]) if x[0] == b'hdlr'), None)
        if hdlr:
            kinds.add(moov[hdlr[1] + 8:hdlr[1] + 12])
    if not scale:
        return None
    return {'seconds': length / scale, 'picture': b'vide' in kinds, 'sound': b'soun' in kinds, 'read_bytes': read}


def index_facts(p):
    """moov_facts of a recording on the Files stream (an http URL), read once; None for a path or a file that is not MP4"""
    text = str(p)
    if not text.startswith('http://127.0.0.1:'):
        return None
    with _FACTS_LOCK:
        if text in _FACTS:
            return _FACTS[text]
    try:
        found = moov_facts(_url_span(text))
    except (OSError, ValueError, struct.error, IndexError):
        found = None
    with _FACTS_LOCK:
        _FACTS[text] = found
    return found


def stream_kinds(p):
    r = subprocess.run(['ffprobe', '-v', 'error', '-show_streams', '-show_format', '-of', 'json', str(p)], capture_output=True, text=True)
    if r.returncode:
        raise Refused(f'ffprobe failed for {p} ({r.returncode}): {r.stderr.strip()[-800:]}')
    return json.loads(r.stdout or '{}')


def has_picture(p):
    """True when the file has a video stream that is not a cover picture"""
    known = index_facts(p)
    if known:
        return known['picture']
    return any(s.get('codec_type') == 'video' and not s.get('disposition', {}).get('attached_pic') for s in stream_kinds(p).get('streams', []))


def has_sound(p):
    """True when the file has an audio stream"""
    known = index_facts(p)
    if known:
        return known['sound']
    return any(s.get('codec_type') == 'audio' for s in stream_kinds(p).get('streams', []))


def fps_text(rules):
    n, d = rules['frame']['fps']
    return f'{n}/{d}'


def frame_s(rules):
    n, d = rules['frame']['fps']
    return d / n


def frames(seconds, rules):
    n, d = rules['frame']['fps']
    return round(seconds * n / d)


def _option(v):
    text = str(v)
    if "'" in text:
        raise Refused(f"a look filter option holds a quote ({text}); rename the file or give the value without one")
    return f"'{text}'" if FILTER_SPECIAL & set(text) else text


def filter_chain(steps):
    """an ffmpeg filter chain from DATA steps [{"filter": name, "options": {key: value}}]: a look, as the edit's clip grade"""
    parts = []
    for step in steps:
        opts = step.get('options') or {}
        parts.append(step['filter'] + ('=' + ':'.join(f'{k}={_option(v)}' for k, v in opts.items()) if opts else ''))
    return ','.join(parts)


def fitted(look, rules):
    """the chain a frame is read through for analysis (face reading, calm sides): fitted inside the cut's frame with black bars,
    for analysis only (the edit draws its bars with the rules' fit, framing.fit_of), then the clip's look"""
    w, h = rules['frame']['width'], rules['frame']['height']
    chain = [f'scale={w}:{h}:force_original_aspect_ratio=decrease', f'pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black', 'setsar=1', 'format=yuv420p']
    return ','.join(chain + ([look] if look else []))


def _node():
    node = shutil.which('node')
    if not node:
        raise Refused('node is not on PATH: the cut is rendered by the Workshop tool media-composition, which runs on node 22 or later')
    return node


def _composition(tool, args):
    script = COMPOSITION / tool
    if not script.is_file():
        raise Refused(f'{script} is missing: this tool renders through the Workshop tool media-composition, beside it in tools/')
    r = subprocess.run([_node(), str(script), *args], capture_output=True, text=True)
    if r.returncode:
        raise Refused(f'media-composition {tool} refused: {r.stderr.strip()[-1200:]}')
    return json.loads(r.stdout.strip().splitlines()[-1])


def render(edl, out, workdir, preview=False):
    """render one edit to out with media-composition's render-an-edit, its pieces made in workdir; the measured result. preview: at
    the budget of grade_rule:previews-are-played-not-exported (540 rows, at most 2 Mbps), the one numbers render-an-edit keeps"""
    Path(workdir).mkdir(parents=True, exist_ok=True)
    return _composition('render-an-edit.mjs', ['--edl', json.dumps(edl), '--output', str(out), '--workdir', str(workdir), *(['--preview', 'true'] if preview else [])])['result']


def composition_code(tool):
    """the first 16 hex of the BLAKE3 identity of a media-composition program's bytes: in the key of a fact it measured, so a
    changed program never reuses an answer the old one gave"""
    import kept_facts
    return kept_facts.Kept.short((COMPOSITION / tool).read_text())


def match_shots(edl, folder, rules, known=None, colour=None, person_reader=None, known_before=None):
    """the edit with each clip that names shot_match graded toward one look (media-composition match-shots.mjs), its LUTs
    written to folder, measured by the rules' shot_match numbers; `colour` is the format's colour target row {target,
    tolerance?, clipped_share_max?, limits?} (without it the group's pooled look; its limits refuse a clip still outside them
    after its grade); `person_reader` ({argv}) finds the faces whose skin the white balance answers to; `known` ({key: stats}) are windows measured before,
    not read again; the answer's measured_stats holds every keyed window's stats and moves what each clip was moved by and why"""
    sm = rules['shot_match']
    extra = []
    if known:
        Path(folder).mkdir(parents=True, exist_ok=True)
        (Path(folder) / 'known.json').write_text(json.dumps(known))
        extra = ['--known', str(Path(folder) / 'known.json')]
    if known_before:
        # kept corrections before a look, by the clip's shot_match.before_key: not searched again
        Path(folder).mkdir(parents=True, exist_ok=True)
        (Path(folder) / 'known-before.json').write_text(json.dumps(known_before))
        extra += ['--known-before', str(Path(folder) / 'known-before.json')]
    colour = colour or {}
    if colour.get('target'):
        extra += ['--target', json.dumps(colour['target'])]
    if colour.get('tolerance'):
        extra += ['--tolerance', json.dumps(colour['tolerance'])]
    if colour.get('clipped_share_max') is not None:
        extra += ['--clipped-share-max', str(colour['clipped_share_max'])]
    if colour.get('limits'):
        extra += ['--limits', json.dumps(colour['limits'])]
    if person_reader and person_reader.get('argv'):
        extra += ['--person-reader', json.dumps({'argv': person_reader['argv']})]
    return _composition('match-shots.mjs', ['--edl', json.dumps(edl), '--folder', str(folder), '--samples', str(sm['samples']),
                                             '--edge-s', str(sm['edge_s']), '--min-span-s', str(sm['min_span_s']), '--strength', str(sm['strength']), *extra])


def picture_gaps(path, frame):
    """(frames, [[time, gap seconds]]) of a file's picture: each step between presentation times longer than 1.5 frames, from
    its packets' times (the container's index; no picture is decoded). A dropped frame anywhere in a cut shows as one."""
    r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', str(path)],
                       capture_output=True, text=True)
    if r.returncode:
        raise Refused(f'ffprobe could not list the picture times of {path}: {r.stderr.strip()[-300:]}')
    times = sorted(float(x.strip(',')) for x in r.stdout.split() if x.strip(',') not in ('', 'N/A'))
    return len(times), [[round(a, 3), round(b - a, 4)] for a, b in zip(times, times[1:]) if b - a > 1.5 * frame]


def wholeness(path, seconds, rules):
    """how a rendered cut's streams meet its seconds: {whole, picture_over_s, sound_over_s, picture_s, sound_s, why}. The picture
    must last the cut's seconds within rules.complete.picture_frames frames, and the sound must end within sound_frames AAC frames
    (1024 samples at its rate) of the cut's seconds or of the picture's end (the picture rounds to whole frames); each stream is judged on its own length, never the container's, which
    is the longer of the two"""
    p = stream_kinds(path)
    streams = p.get('streams', [])
    kinds = sorted(s['codec_type'] for s in streams)
    if kinds != ['audio', 'video']:
        return {'whole': False, 'why': f'streams {kinds}, not one video and one audio'}
    v = next(s for s in streams if s['codec_type'] == 'video')
    a = next(s for s in streams if s['codec_type'] == 'audio')
    container = float(p.get('format', {}).get('duration', 0))
    pic = float(v.get('duration') or container)
    snd = float(a.get('duration') or container)
    c = rules['complete']
    pic_room = c['picture_frames'] * frame_s(rules)
    snd_room = c['sound_frames'] * 1024 / float(a.get('sample_rate') or 48000)
    start = float(p.get('format', {}).get('start_time') or 0)
    picture_end = float(v.get('start_time') or 0) + pic - start
    out = {'picture_s': round(pic, 4), 'sound_s': round(snd, 4), 'picture_end_s': round(picture_end, 4),
           'picture_over_s': round(pic - seconds, 4), 'sound_over_s': round(snd - pic, 4)}
    bad = []
    fr = frame_s(rules)
    out['frames'], out['frame_gaps'] = picture_gaps(path, fr)
    out['frames_planned'] = round(seconds / fr)
    out['picture_whole'] = abs(pic - seconds) <= pic_room + 1e-6 and not out['frame_gaps'] \
        and abs(out['frames'] - out['frames_planned']) <= c['picture_frames']
    if out['frame_gaps']:
        bad.append('the picture skips frames at ' + ', '.join(f'{a:.3f} s ({g:.3f} s)' for a, g in out['frame_gaps'][:8]))
    if abs(out['frames'] - out['frames_planned']) > c['picture_frames']:
        bad.append(f'the picture has {out["frames"]} frames, not the {out["frames_planned"]} its {seconds:.3f} s hold')
    if abs(pic - seconds) > pic_room + 1e-6:
        bad.append(f'the picture lasts {pic:.3f} s, not {seconds:.3f} s within {c["picture_frames"]} frame(s)')
    if min(abs(snd - pic), abs(snd - seconds)) > snd_room + 1e-6:
        bad.append(f'the sound lasts {snd:.3f} s, not the cut\'s {seconds:.3f} s or the picture\'s {pic:.3f} s within {c["sound_frames"]} AAC frame(s) ({snd_room:.4f} s)')
    return {**out, 'whole': not bad, 'why': '; '.join(bad)}


def complete(path, seconds, rules):
    """the file has one video and one audio stream, each lasting the cut's seconds (see wholeness)"""
    return wholeness(path, seconds, rules)['whole']


def end_sound_with_picture(path, seconds, rules):
    """a render whose picture is whole and whose sound only runs past it is mended by a remux: the picture copied, the sound copied
    up to the picture's end (whole AAC packets, nothing encoded again); a render whose picture is wrong, or whose sound is short,
    is left as it is. Returns wholeness after, with mended true when the file was remuxed"""
    w = wholeness(path, seconds, rules)
    if w['whole'] or not w.get('picture_whole') or w['sound_over_s'] <= 0:
        return {**w, 'mended': False}
    path = Path(path)
    mended = path.with_name(path.stem + '.sound-ended' + path.suffix)
    run(['-i', str(path), '-map', '0', '-c', 'copy', '-t', str(w['picture_end_s']), '-movflags', '+faststart', str(mended)])
    after = wholeness(mended, seconds, rules)
    if not after['whole']:
        mended.unlink(missing_ok=True)
        return {**after, 'mended': False}
    mended.replace(path)
    return {**after, 'mended': True, 'sound_was_s': w['sound_s']}
