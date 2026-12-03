"""Media goes into a cut only as Files identities, read as seekable bytes through the live-namespace stream.

A plan's `sources` entry (or the `source` its words file names) is a Files identity, never a path. The stream is the Workshop tool
live-namespace's do-work/files-stream.mjs, beside this tool in tools/: it serves each identity over HTTP ranges on this computer, so
ffprobe and ffmpeg read it and no media file is copied. The request's `files_stream` ({"argv": [...], "options": {...}}) names another
runner that speaks the same line protocol; without it the live-namespace runner is used, and `files_stream.shell` names the person's account shell command it reads Files through (the same command their other Files calls use).
"""
import atexit
import json
import os
import re
import select
import shutil
import subprocess
from pathlib import Path

from fill import Refused

IDENTITY_PATTERN = r'^1f:[0-9a-f]{64}$'
IDENTITY = re.compile(IDENTITY_PATTERN)
RUNNER = Path(__file__).resolve().parents[2] / 'live-namespace' / 'do-work' / 'files-stream.mjs'
_open = {}


def identity_of(value, where):
    """the Files identity a plan names for a recording; a path or any other text is refused naming the field and the pattern"""
    if not isinstance(value, str) or not IDENTITY.match(value):
        raise Refused(f'{where} must be a Files identity matching {IDENTITY_PATTERN}, not {json.dumps(value)[:90]}: '
                      'a cut opens media only through the Files stream, never by path')
    return value


def urls_for(req, identities):
    """{identity: http URL} of one running stream over these identities (started once per set, closed when this process ends)"""
    wanted = tuple(sorted(set(identities)))
    if wanted not in _open:
        spec = req.get('files_stream') or {}
        if spec.get('argv'):
            argv = [str(a) for a in spec['argv']]
        else:
            node = shutil.which('node')
            if not node or not RUNNER.is_file():
                raise Refused(f'the Files stream needs node and {RUNNER} (the Workshop tool live-namespace, beside this tool in tools/)')
            argv = [node, str(RUNNER)]
        shell = shutil.which(spec['shell']) if spec.get('shell') else None
        options = {'identities': list(wanted), 'waitSeconds': req.get('stream_retry_s', 300), **(spec.get('options') or {})}
        if shell and 'cli' not in options:
            options.update(cli=os.path.realpath(shell), invoked=os.path.basename(shell))
        process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            process.stdin.write(json.dumps(options) + '\n')
            process.stdin.flush()
            answer = process.stdout.readline().strip() if select.select([process.stdout], [], [], 45)[0] else ''
        except OSError:
            answer = ''
        if not (answer.startswith('http://127.0.0.1:') and answer.endswith('/')):
            process.kill()
            raise Refused('the local Files stream did not start')
        _open[wanted] = (process, answer)
    return {identity: _open[wanted][1] + identity for identity in wanted}


_sound = {}


def sound_only(url):
    """The address a span's sound is read from: the stream's sound-only file of the recording (<url>/audio, the sound track
    alone, on the recording's own timeline) when the stream serves one, else the recording itself (a local file, a recording
    with no sound track or no index, an older stream). Why (Dec 2 2026): every narration span of a 90 s long-form cut was read
    from its 4K recording, so a few seconds of sound pulled the picture's bytes too (17.7 GB read for one build)."""
    if not isinstance(url, str) or not url.startswith('http://127.0.0.1:') or not IDENTITY.match(url.rsplit('/', 1)[-1]):
        return url
    if url not in _sound:
        import urllib.error
        import urllib.request
        try:
            with urllib.request.urlopen(urllib.request.Request(url + '/audio', headers={'Range': 'bytes=0-0'}), timeout=60) as r:
                _sound[url] = url + '/audio' if r.status in (200, 206) else url
        except (urllib.error.URLError, OSError, ValueError):
            _sound[url] = url
    return _sound[url]


_held = []
_held_names = {}


def exact_sound(url, start_s, end_s):
    """The address a span's sound is read from, reading from Files only that span's sound bytes: the recording's sound-only file's
    index and the exact byte range of start_s..end_s (grade-and-repair-speech-audio read-data/sound_ranges.py, the grader's road),
    served to the render from this process's memory at their own offsets, so the render sees the whole sound-only file and every
    source second keeps its place. A recording the stream has no sound-only file of, or no index at its front, is read through
    sound_only (the recording itself). Measured Dec 2 2026 on two narration spans of a long-form cut: 1.2 MB and 1.6 MB this way,
    8.6 MB and 36.2 MB through the sound-only file's open range, 148 MB of a 9.4 s span through the 4K recording."""
    whole = sound_only(url)
    if not whole.endswith('/audio'):
        return whole
    import sys
    import urllib.request
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'grade-and-repair-speech-audio' / 'read-data'))
    import sound_ranges

    def read(address, first, last):
        with urllib.request.urlopen(urllib.request.Request(address, headers={'Range': f'bytes={first}-{last}'}), timeout=300) as reply:
            return reply.read(), int(reply.headers['Content-Range'].split('/')[1])
    key = (whole, round(start_s, 3), round(end_s, 3))
    if key not in _held_names:
        try:
            size, parts = sound_ranges.parts_of(whole, max(0.0, start_s), end_s, read)
        except (sound_ranges.NotIndexed, OSError, ValueError, KeyError, TypeError, AttributeError, IndexError):
            return whole
        if not _held:
            _held.append(sound_ranges.Held())
        identity = whole[:-len('/audio')].rsplit('/', 1)[-1]
        _held_names[key] = _held[0].add(f'span-{len(_held_names)}/{identity}/audio', size, parts)
    return _held_names[key]


def read_so_far():
    """{read, served, caller} of every stream this process opened: the bytes it asked Files for and the bytes it handed to its
    readers (each stream's status), summed; None when no stream was opened or none answered"""
    import urllib.request
    read = served = 0
    callers, answered = [], False
    for _, base in _open.values():
        try:
            with urllib.request.urlopen(base + 'status', timeout=10) as r:
                status = json.loads(r.read())
        except (OSError, ValueError):
            continue
        answered = True
        read += int(status.get('read_bytes') or 0)
        by = status.get('callers') or {}
        served += sum(int((v or {}).get('served_bytes') or 0) for v in by.values())
        callers += [c for c in by if c not in callers]
    if not answered:
        return None
    return {'read': read, 'served': served, 'caller': ','.join(callers) or None}


def close_all():
    for process, _ in _open.values():
        try:
            process.stdin.close()
            process.wait(timeout=3)
        except Exception:
            process.kill()
    _open.clear()


atexit.register(close_all)
