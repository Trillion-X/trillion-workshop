"""Pull only the audio of one time window, or one video frame, from an MP4 kept in cloud storage.

usage: python3 pull_window.py [--base FOLDER] < request.json           one JSON request (below)
       python3 pull_window.py --request <request.json>
       PULL_WINDOW_SETTINGS=<settings.json> python3 pull_window.py <identity> <from> <to> <out.wav>
       PULL_WINDOW_SETTINGS=<settings.json> python3 pull_window.py frame <identity> <second> <out.jpg>
The last two are the film tool's own command line; its store, account and reader are the settings file's.

The camera files run about 13 MB per second of footage and the link here is
about 50 KB/s, so whole-file pulls take hours. Audio is a small part of each
second. This reads the file's box headers and its moov by byte range, builds a
sparse local copy with the same layout, asks ffprobe which byte ranges hold the
audio packets inside [from, to], reads only those ranges, and decodes the audio
from the sparse copy. Video bytes are never fetched. The wav starts with
silence up to <from>, so second N of the wav is second N of the camera file and
plans can cut it in the camera file's seconds.

The request is one JSON object:
  mode        "window" (default): the audio of [from, to] seconds into <out>.wav
              "frame": the keyframe at or before <at> seconds into <out>.jpg, its one packet only
  identity    the stored file's identity as the store names it (a content hash or a file id)
  from, to    window seconds (window mode)          at   the second to take a frame at (frame mode)
  out         where to write the wav or the jpg (a relative path is written in --base, the folder the person let this
              tool change)
What belongs to the person's own storage is their settings: a list:settings row, read from the person's own store and
handed in as `settings_record` (the record itself, read here with request_settings), or the run's own `settings`; the same key at the top of the request wins:
  store       the store the reader is pointed at
  account     the storage account id the store keeps the file under
  reader      {argv, cwd?, env?, ok_marker?, retries?, retry_seconds?}: the command that reads one byte range of a stored
              file. argv is a template; {store} {account} {identity} {out} {offset} {length} are filled in. It writes the
              bytes to {out} and prints ok_marker (default "ok-range") on success.
  credentials names of environment variables the reader needs (a storage key's name in the person's vault); each must be
              set where this runs. Their values go to the reader and are never read, printed or kept here.
  gap         join audio ranges closer than this many bytes into one read (default 262144)

Moved from a film's tools folder (b2_audio_window.py): the algorithm is unchanged; the reader command, the store and the
account are the person's settings (or the request's), and the frame probe keeps the file's own key flags.
"""
import argparse
import hashlib
import json
import math
import os
import pathlib
import struct
import subprocess
import sys
import tempfile
import time
from fractions import Fraction
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / 'settings' / 'read-data'))
from settings import request_settings  # noqa: E402

FOLDER = 'pull-a-time-window-from-a-stored-camera-file'
TOOL = 'tool:pull-a-time-window-from-a-stored-camera-file'
DEFAULT_GAP = 256 * 1024
CONFIG_KEYS = ('store', 'account', 'reader', 'credentials', 'gap')
DEFAULTS = {'store': None, 'account': None, 'reader': None, 'credentials': [], 'gap': DEFAULT_GAP}
GAP = 256 * 1024  # join audio ranges closer than this into one read
READER = None  # the Reader the run is configured with


class Refusal(Exception):
    """A request that cannot be carried out; the message says what to change."""


class Reader:
    """Reads one byte range of a stored file through the person's reader command, counting what it fetched."""

    def __init__(self, request):
        spec = request.get('reader')
        if not isinstance(spec, dict) or not isinstance(spec.get('argv'), list) or not spec['argv']:
            raise Refusal('reader.argv is required: the command (a list of words, with {store} {account} {identity} {out} {offset} {length} where they go) that reads one byte range of a stored file')
        for key in ('store', 'account', 'identity'):
            if not request.get(key):
                raise Refusal(f'{key} is required' + (': the storage account id the file is kept under' if key == 'account' else ''))
        missing = [name for name in request.get('credentials') or [] if name not in os.environ]
        if missing:
            raise Refusal(f'the reader needs {", ".join(missing)} in the environment: set each from the person\'s vault before running this')
        self.spec, self.request = spec, request
        self.cwd = spec.get('cwd') or None
        self.marker = spec.get('ok_marker', 'ok-range')
        self.retries = int(spec.get('retries', 20))
        self.retry_seconds = float(spec.get('retry_seconds', 3))
        self.env = dict(os.environ, **{k: str(v) for k, v in (spec.get('env') or {}).items()})
        self.bytes_fetched = 0
        self.reads = 0
        self.max_bytes = None
        self.bytes_requested = 0

    def read(self, ident, offset, length, tmp):
        out = f'{tmp}/range.bin'
        fill = {'store': self.request['store'], 'account': self.request['account'], 'identity': ident,
                'out': out, 'offset': str(offset), 'length': str(length)}
        for _ in range(self.retries):
            if self.max_bytes is not None and self.bytes_requested + length > self.max_bytes:
                raise Refusal('read budget would be exceeded before fetching another range')
            self.bytes_requested += length
            # A successful marker must refer to this attempt, never an earlier range.
            pathlib.Path(out).unlink(missing_ok=True)
            run = subprocess.run([word.format(**fill) for word in self.spec['argv']], cwd=self.cwd, env=self.env, capture_output=True, text=True)
            if run.returncode == 0 and self.marker in run.stdout:
                if not pathlib.Path(out).is_file():
                    raise Refusal('storage reader reported success without writing a fresh range')
                data = pathlib.Path(out).read_bytes()
                if self.max_bytes is not None and len(data) != length:
                    raise Refusal('storage reader returned a short or oversized range')
                self.bytes_fetched += len(data)
                self.reads += 1
                return data
            time.sleep(self.retry_seconds)
        raise SystemExit(f'range read failed at {offset}+{length}: {run.stdout.strip()} {run.stderr.strip()}')


class CanonicalFilesReader:
    """Use only a Files door handed to the process by its trusted runner.

    The descriptor is never part of request JSON or storage settings. A denied
    read ends the operation; it cannot fall back to an older storage account.
    """
    def __init__(self, identity, descriptor, source_name=None):
        self.identity, self.descriptor = identity, descriptor
        self.source_name = source_name
        self.bytes_fetched = self.reads = self.bytes_requested = 0
        self.max_bytes = None

    def read(self, ident, offset, length, tmp):
        if ident != self.identity or offset < 0 or length <= 0:
            raise Refusal('invalid canonical Files range')
        if self.max_bytes is not None and self.bytes_requested + length > self.max_bytes:
            raise Refusal('read budget would be exceeded before fetching another range')
        self.bytes_requested += length
        try:
            proc = subprocess.run(
                ['node', str(pathlib.Path(__file__).with_name('read-files-range.mjs'))],
                input=json.dumps({'descriptor': self.descriptor, 'identity': ident,
                                  'source_name': self.source_name,
                                  'offset': offset, 'length': length}).encode(),
                capture_output=True, timeout=120)
        except (OSError, subprocess.TimeoutExpired):
            raise Refusal('canonical Files range reader unavailable') from None
        if proc.returncode != 0 or len(proc.stdout) != length:
            raise Refusal('canonical Files range refused or unverified')
        self.bytes_fetched += length
        self.reads += 1
        return proc.stdout


def read_range(ident, offset, length, tmp):
    return READER.read(ident, offset, length, tmp)


def walk_boxes(ident, tmp):
    """Return [(type, offset, size)] for the top-level boxes up to and including moov."""
    boxes, offset = [], 0
    while True:
        head = read_range(ident, offset, 16, tmp)
        size, kind = struct.unpack('>I4s', head[:8])
        if size == 1:
            size = struct.unpack('>Q', head[8:16])[0]
        boxes.append((kind.decode('latin-1'), offset, size))
        if kind == b'moov':
            return boxes
        if size == 0:
            raise SystemExit('a box runs to the end of the file before any moov')
        offset += size


def sparse_copy(ident, tmp, boxes=None):
    """A local file with the remote file's layout: every top-level box header and the whole moov, media bytes left as holes."""
    boxes = walk_boxes(ident, tmp) if boxes is None else boxes
    _, moov_at, moov_size = boxes[-1]
    sparse = f'{tmp}/sparse.mp4'
    with open(sparse, 'wb') as f:
        f.truncate(moov_at + moov_size)
        for kind, at, size in boxes:
            f.seek(at)
            f.write(read_range(ident, at, 16 if kind in ('mdat', 'free') else size, tmp))
    return sparse


def frame(ident, t, out):
    """The keyframe at or before second t, fetched as its one packet and decoded alone: no other video bytes are read."""
    with tempfile.TemporaryDirectory() as tmp:
        sparse = sparse_copy(ident, tmp)
        # +noparse keeps the key flags the file's own sample table gives: the sparse copy holds zeros where the video
        # is, and ffmpeg's H.264 parser would otherwise find no key frame in them and clear every flag.
        probe = subprocess.run(['ffprobe', '-v', 'error', '-fflags', '+noparse+nofillin', '-select_streams', 'v:0', '-read_intervals', f'{max(t - 10, 0):.2f}%{t + 0.1:.2f}',
                                '-show_entries', 'packet=pts_time,pos,size,flags', '-of', 'json', sparse], capture_output=True, text=True, check=True)
        keys = [p for p in json.loads(probe.stdout)['packets'] if 'K' in p.get('flags', '') and p.get('pos') and float(p['pts_time']) <= t + 0.05]
        if not keys:
            raise SystemExit(f'{ident}: no keyframe in the 10 s before {t}')
        key = keys[-1]
        with open(sparse, 'r+b') as f:
            f.seek(int(key['pos']))
            f.write(read_range(ident, int(key['pos']), int(key['size']), tmp))
        subprocess.run([FFMPEG, '-nostdin', '-loglevel', 'error', '-y', '-ss', key['pts_time'], '-i', sparse, '-frames:v', '1',
                        '-vf', 'scale=960:-2', out], check=True)
    print(f'{ident} frame at {key["pts_time"]} s (keyframe at or before {t}): {int(key["size"]) / 1e6:.2f} MB -> {out}')
    return {'mode': 'frame', 'identity': ident, 'frame_at': float(key['pts_time']), 'asked_at': t, 'packet_bytes': int(key['size']), 'out': out}


def join_ranges(packets, gap):
    """Sorted (pos, size) packets, joined into [pos, size] reads wherever the gap between two is at most `gap` bytes."""
    ranges = []
    for pos, size in sorted(packets):
        if ranges and pos - (ranges[-1][0] + ranges[-1][1]) <= gap:
            ranges[-1][1] = max(ranges[-1][1], pos + size - ranges[-1][0])
        else:
            ranges.append([pos, size])
    return ranges


def window(ident, start, end, out):
    """The audio of [start, end], from the audio packets alone (the film tool's main)."""
    with tempfile.TemporaryDirectory() as tmp:
        sparse = sparse_copy(ident, tmp)
        probe = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-read_intervals',
                                f'{max(start - 1, 0):.2f}%{end + 1:.2f}', '-show_entries', 'packet=pts_time,pos,size',
                                '-of', 'json', sparse], capture_output=True, text=True, check=True)
        packets = [(int(p['pos']), int(p['size'])) for p in json.loads(probe.stdout)['packets'] if p.get('pos')]
        ranges = join_ranges(packets, GAP)
        with open(sparse, 'r+b') as f:
            for pos, size in ranges:
                f.seek(pos)
                f.write(read_range(ident, pos, size, tmp))
        subprocess.run([FFMPEG, '-nostdin', '-loglevel', 'error', '-y', '-ss', f'{start:.2f}', '-to', f'{end:.2f}',
                        '-vn', '-i', sparse, '-map', '0:a:0', '-af', f'adelay={round(start * 1000)}:all=1',
                        '-ac', '1', '-ar', '48000', out], check=True)
    fetched = sum(size for _, size in ranges)
    print(f'{ident} {start}-{end}: {len(packets)} audio packets in {len(ranges)} reads, {fetched / 1e6:.1f} MB -> {out}')
    return {'mode': 'window', 'identity': ident, 'from': start, 'to': end, 'audio_packets': len(packets),
            'audio_reads': len(ranges), 'audio_bytes': fetched, 'out': out}



def video_packet_ranges(selected, boxes):
    """Return only disjoint picture packet spans wholly inside indexed media."""
    media = [(at, at+size) for kind,at,size in boxes if kind == "mdat"]
    ordered = sorted(selected)
    if any(size <= 0 or not any(a <= pos and pos+size <= b for a,b in media)
           for pos,size in ordered):
        raise Refusal("video packet byte range is outside the indexed media box")
    if any(pos + size > next_pos for (pos,size), (next_pos,_) in zip(ordered, ordered[1:])):
        raise Refusal("source picture packet byte ranges overlap")
    # Never merge across gaps containing interleaved audio or other tracks.
    return join_ranges(ordered, 0)


def verify_copied_packet(packet, data, size, pts, dts):
    """Require complete finite timing and exact bytes from the independent packet copy."""
    try:
        copied_pts, copied_dts = float(packet['pts_time']), float(packet['dts_time'])
        copied_size = int(packet['size'])
    except (KeyError, TypeError, ValueError, OverflowError):
        raise Refusal("copied packet has incomplete timing or size evidence") from None
    digest = 'sha256:' + hashlib.sha256(data).hexdigest()
    reported_hash = packet.get('data_hash')
    if (not all(math.isfinite(t) for t in (copied_pts, copied_dts, pts, dts))
            or not isinstance(reported_hash, str) or reported_hash.lower() != digest
            or len(data) != size or copied_size != size
            or abs(copied_pts - pts) > 1e-6 or abs(copied_dts - dts) > 1e-6):
        raise Refusal("copied packet differs from the indexed source bytes or timing")


def video_window(ident, start, end, out, max_bytes):
    """Extract an exact silent picture interval with original presentation timing.

    Read the source MP4 index, select packets from the preceding random-access
    point through the following GOP boundary, and decode only that range.
    The index supplies the expected displayed frames; the written video is
    independently probed. Never export audio, subtitle/data tracks or source
    metadata. This is extraction, not anonymization or a rights decision.
    """
    if not all(math.isfinite(t) for t in (start, end)) or not 0 <= start < end:
        raise Refusal("video interval must be finite and run forward")
    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes <= 0:
        raise Refusal("video mode requires a positive max_bytes read budget")
    target = pathlib.Path(out)
    if target.suffix.lower() != ".mp4":
        raise Refusal("video mode requires an .mp4 output")
    if target.exists():
        raise Refusal("output already exists; do not overwrite an existing clip")
    if not target.parent.is_dir():
        raise Refusal("output parent folder does not exist")
    # Include headers/index and every media range in the one read budget.
    READER.max_bytes = max_bytes
    # Keep large temporary video data on the explicitly selected output volume.
    # Do not fall back to the internal system temp directory.
    with tempfile.TemporaryDirectory(prefix=".video-window-", dir=target.parent) as tmp:
        # Restrict the sparse path to ordinary camera MP4s with an index
        # following the media. A fragmented file or early moov must use a
        # reader that can prove the full layout; never guess from holes.
        boxes = walk_boxes(ident, tmp)
        if not any(kind == "mdat" for kind, _, _ in boxes):
            raise Refusal("video mode needs a camera MP4 with media before moov")
        sparse = sparse_copy(ident, tmp, boxes)
        args = ['ffprobe', '-v', 'error', '-fflags', '+noparse+nofillin',
                '-select_streams', 'v:0', '-show_streams', '-show_packets',
                '-read_intervals', f'{max(0, start-30):.9f}%{end+30:.9f}',
                '-show_entries', 'stream=codec_name,start_time,width,height,r_frame_rate,time_base:packet=pts_time,dts_time,pos,size,flags',
                '-of', 'json', sparse]
        probe = subprocess.run(args, capture_output=True, text=True, check=True, timeout=120)
        data = json.loads(probe.stdout)
        streams = data.get('streams') or []
        if len(streams) != 1 or streams[0].get('codec_name') not in ('h264', 'hevc'):
            raise Refusal("video mode needs an indexed H.264 or HEVC picture stream")
        stream = streams[0]
        if abs(float(stream.get('start_time', 'nan'))) > 1e-6 or not math.isfinite(float(stream.get('start_time', 'nan'))):
            raise Refusal("nonzero stream start needs explicit source timeline mapping")
        # The packet copy is written with a movie timescale of one tick of the source's own clock: the muxer's default of
        # 1000 rounds the copy's start offset to a millisecond, so every copied time would differ from the index by a
        # fraction of a millisecond whenever a random-access frame does not fall on one (29.97 and 59.94 frame rates).
        time_base = Fraction(stream.get('time_base', '0'))
        if time_base <= 0 or (1 / time_base).denominator != 1:
            raise Refusal("source picture stream needs a time base of one over a whole number of ticks")
        timescale = int(1 / time_base)
        packets = data.get('packets') or []
        try:
            pts = [float(p['pts_time']) for p in packets]
            dts = [float(p['dts_time']) for p in packets]
            spans = [(int(p['pos']), int(p['size'])) for p in packets]
        except (KeyError, TypeError, ValueError) as error:
            raise Refusal("source index does not provide complete packet timing and byte ranges") from error
        if not pts or not all(math.isfinite(t) for t in pts+dts) or any(b <= a for a,b in zip(dts,dts[1:])):
            raise Refusal("source packet decode order is not established")
        keys = [i for i,p in enumerate(packets) if 'K' in p.get('flags', '')]
        before = [i for i in keys if pts[i] <= start]
        after = [i for i in keys if pts[i] >= end]
        if not before or not after or after[0] <= before[-1]:
            raise Refusal("could not establish both enclosing GOP boundaries; choose an interior interval")
        first, last = before[-1], after[0]
        # The following random-access packet is included as a decode boundary.
        selected = spans[first:last+1]
        times = sorted(t for t in pts[first:last+1] if start <= t < end)
        if not times or len(set(times)) != len(times):
            raise Refusal("source index does not establish unique frames in the requested interval")
        ranges = video_packet_ranges(selected, boxes)
        with open(sparse, 'r+b') as f:
            for pos, size in ranges:
                f.seek(pos)
                f.write(read_range(ident, pos, size, tmp))
        # A sparse container is not a decodable movie. Copy the exact fetched
        # compressed packets to an independent movie and prove every packet
        # agrees with the source index and stored bytes before decoding.
        packet_movie = str(pathlib.Path(tmp) / "packets.mp4")
        subprocess.run([FFMPEG, '-nostdin', '-v', 'error',
                        '-fflags', '+noparse+nofillin', '-analyzeduration', '0',
                        '-probesize', '32', '-copyts', '-ss', f'{pts[first]:.9f}',
                        '-i', sparse, '-map', '0:v:0', '-c:v', 'copy',
                        '-movie_timescale', str(timescale),
                        '-frames:v', str(len(selected)), '-an', '-sn', '-dn',
                        '-map_metadata', '-1', '-map_chapters', '-1',
                        '-avoid_negative_ts', 'disabled', packet_movie],
                       check=True, capture_output=True, text=True, timeout=120)
        packet_probe = subprocess.run(['ffprobe', '-v', 'error',
                                       '-fflags', '+noparse+nofillin',
                                       '-select_streams', 'v:0', '-show_packets',
                                       '-show_data_hash', 'sha256',
                                       '-show_entries', 'packet=pts_time,dts_time,size,data_hash',
                                       '-of', 'json', packet_movie],
                                      check=True, capture_output=True, text=True, timeout=120)
        copied = json.loads(packet_probe.stdout).get('packets', [])
        if packet_probe.stderr.strip() or len(copied) != len(selected):
            raise Refusal("could not establish a complete, error-free packet copy")
        with open(sparse, 'rb') as f:
            for i, ((pos, size), packet) in enumerate(zip(selected, copied)):
                f.seek(pos)
                verify_copied_packet(packet, f.read(size), size, pts[first+i], dts[first+i])
        # The first supported contract is a constant-frame-rate camera.
        # Refuse other timing rather than silently retime it.
        rate = Fraction(stream['r_frame_rate'])
        if rate <= 0 or any(abs(t - times[0] - i / float(rate)) > 1e-5
                             for i, t in enumerate(times)):
            raise Refusal("variable frame spacing requires an explicit VFR contract")
        trim = f'trim=start={start:.9f}:end={end:.9f},setpts=PTS-STARTPTS'
        fd, name = tempfile.mkstemp(prefix='.' + target.name + '.', suffix='.mp4',
                                    dir=target.parent)
        os.close(fd)
        partial = pathlib.Path(name)
        try:
            # Encode the proven grid without changing its rate. Verify the
            # decoded pixels as well as the frame timestamps, independently.
            cmd = [FFMPEG, '-nostdin', '-v', 'error', '-xerror',
                   '-err_detect', 'explode', '-copyts', '-i', packet_movie,
                   '-map', '0:v:0', '-an', '-sn', '-dn',
                   '-map_metadata', '-1', '-map_chapters', '-1', '-vf', trim,
                   '-r', str(rate), '-fps_mode', 'cfr', '-c:v', 'libx264',
                   '-crf', '0', '-preset', 'fast', '-use_editlist', '0',
                   '-movflags', '+faststart', '-y', str(partial)]
            subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=180)
            def frame_hashes(path, extra):
                proc = subprocess.run([FFMPEG, '-nostdin', '-v', 'error', '-xerror',
                                       '-err_detect', 'explode', *extra[:1],
                                       '-i', str(path), '-map', '0:v:0', '-an', '-sn', '-dn',
                                       *extra[1:], '-fps_mode', 'passthrough',
                                       '-f', 'framemd5', '-'],
                                      check=True, capture_output=True, text=True, timeout=180)
                return [line.rsplit(',', 1)[-1].strip() for line in proc.stdout.splitlines()
                        if line and not line.startswith('#')]
            expected_pixels = frame_hashes(packet_movie, ['-copyts', '-vf', trim])
            actual_pixels = frame_hashes(partial, ['-copyts'])
            if len(expected_pixels) != len(times) or expected_pixels != actual_pixels:
                raise Refusal("output pixels or frame count do not match the selected source frames")
            measured = subprocess.run(['ffprobe', '-v', 'error', '-show_frames', '-show_streams',
                                       '-show_entries', 'frame=best_effort_timestamp_time:stream=codec_type,width,height',
                                       '-of', 'json', str(partial)], capture_output=True, text=True, check=True, timeout=120)
            if measured.stderr.strip():
                raise Refusal("extracted clip has decode errors")
            decoded = json.loads(measured.stdout)
            actual = [float(f['best_effort_timestamp_time']) for f in decoded.get('frames', [])]
            expected = [t-times[0] for t in times]
            out_streams = decoded.get('streams', [])
            if (len(out_streams) != 1 or out_streams[0].get('codec_type') != 'video'
                    or out_streams[0].get('width') != stream.get('width')
                    or out_streams[0].get('height') != stream.get('height')
                    or len(actual) != len(expected)
                    or any(not math.isfinite(a) or abs(a-b) > 0.001 for a,b in zip(actual,expected))):
                raise Refusal("written clip does not match the source frame grid and single-video-stream contract")
            # Atomically link the new file; fails rather than replacing a
            # file another run has kept in the meantime.
            os.link(partial, target)
        finally:
            partial.unlink(missing_ok=True)
    return {'mode': 'video', 'identity': ident, 'from': start, 'to': end,
            'first_source_frame_s': times[0], 'last_source_frame_s': times[-1],
            'source_frame_times_s': times, 'video_frames': len(times),
            'video_packets': len(selected), 'video_reads': len(ranges),
            'video_bytes': sum(size for _,size in ranges), 'audio_removed': True,
            'bytes_requested': READER.bytes_requested, 'out': out}


def configured(request):
    """The request with the person's storage settings filled in: defaults < settings row < run settings < top-level keys."""
    settings = request_settings(request, DEFAULTS, folder=FOLDER, tool=TOOL)
    return {**request, **{key: request[key] if key in request else settings[key] for key in CONFIG_KEYS}}


def run(request, base=None, files_descriptor=None):
    """One request: check it, configure the reader and the gap, and run the window or the frame."""
    global READER, GAP
    request = configured(request)
    mode = request.get('mode', 'window')
    out = request.get('out')
    if not out:
        raise Refusal('out is required: where to write the audio (window) or the picture (frame)')
    if base and not pathlib.Path(out).is_absolute():
        out = str(pathlib.Path(base) / out)
    # A scoped name must never silently select the retired reader if the
    # runtime failed to provide its Files door.
    if 'source_name' in request and (files_descriptor is None or not isinstance(request['source_name'], str) or not request['source_name']):
        raise Refusal('source_name requires an inherited canonical Files door and a nonempty name')
    READER = (CanonicalFilesReader(request['identity'], files_descriptor, request.get('source_name'))
              if files_descriptor is not None else Reader(request))
    GAP = int(request['gap'])
    if mode == 'frame':
        if not isinstance(request.get('at'), (int, float)):
            raise Refusal('at is required in frame mode: the second to take the frame at')
        answer = frame(request['identity'], float(request['at']), out)
    elif mode == 'video':
        if not all(isinstance(request.get(k), (int, float)) and not isinstance(request[k], bool) for k in ('from', 'to')):
            raise Refusal('from and to are required in video mode')
        answer = video_window(request['identity'], float(request['from']), float(request['to']), out, request.get('max_bytes'))
    elif mode != 'window':
        raise Refusal('mode is "window", "frame" or "video"')
    elif not all(isinstance(request.get(k), (int, float)) for k in ('from', 'to')) or request['to'] <= request['from']:
        raise Refusal('from and to are required in window mode: seconds into the file, with to after from')
    else:
        answer = window(request['identity'], float(request['from']), float(request['to']), out)
    answer.update(bytes_fetched=READER.bytes_fetched, reads=READER.reads)
    return answer


def old_command_line():
    """The film tool's command line, its storage read from the settings file PULL_WINDOW_SETTINGS names."""
    global READER
    settings = configured({'settings_record': os.environ['PULL_WINDOW_SETTINGS']})
    if sys.argv[1] == 'frame':
        READER = Reader({**settings, 'identity': sys.argv[2]})
        return frame(sys.argv[2], float(sys.argv[3]), sys.argv[4]) and 0
    ident, start, end, out = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), sys.argv[4]
    READER = Reader({**settings, 'identity': ident})
    return window(ident, start, end, out) and 0


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--request', help='a JSON file holding the request (default: the request on standard input)')
    parser.add_argument('--base', help='the folder a relative out path is written in')
    parser.add_argument('--files-door-fd', type=int, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    try:
        request = json.loads(pathlib.Path(args.request).read_text() if args.request else (sys.stdin.read() or '{}'))
        if not isinstance(request, dict):
            raise Refusal('the request must be a JSON object')
        descriptor = None
        if args.files_door_fd is not None:
            # This argument belongs to the trusted invocation, not the request.
            # Fail closed on a missing or malformed inherited descriptor.
            try:
                with os.fdopen(args.files_door_fd, 'rb') as door:
                    descriptor = json.loads(door.readline(65537))
                if not isinstance(descriptor, dict):
                    raise ValueError('invalid descriptor')
            except (OSError, ValueError):
                raise Refusal('canonical Files door unavailable') from None
        answer = run(request, args.base, descriptor)
    except (Refusal, SystemExit) as problem:
        print(json.dumps({'error': str(problem.code if isinstance(problem, SystemExit) else problem)}))
        return 1
    except (subprocess.CalledProcessError, OSError, ValueError, KeyError) as problem:
        detail = getattr(problem, 'stderr', '') or ''
        print(json.dumps({'error': f'{type(problem).__name__}: {problem}', 'diagnostic': detail[-2000:]}))
        return 1
    if request.get('settings_from'):
        answer['settings_from'] = request['settings_from']
    print(json.dumps({'result': answer}))
    return 0


if __name__ == '__main__':
    if len(sys.argv) > 4 and not sys.argv[1].startswith('-'):
        sys.exit(old_command_line())
    sys.exit(main(sys.argv[1:]))
