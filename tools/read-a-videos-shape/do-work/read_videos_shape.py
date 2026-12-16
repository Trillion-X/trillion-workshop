#!/usr/bin/env python3
"""read_videos_shape.py <video file>: a video's width, height, frame rate and duration, one JSON line.

    python3 -I tools/read-a-videos-shape/do-work/read_videos_shape.py clip.mp4

Reads the container and the first video stream with ffprobe (no decode). The last line is {"result": {"width", "height",
"fps", "duration_s"}} or {"error": "what to change"}. A file with no video stream, or a frame rate that is not a number, is
an error: the caller then records the check as not measured.
"""
import json
import math
import os
import subprocess
import sys


class Refusal(Exception):
    pass


def probe(path):
    if not os.path.isfile(path):
        raise Refusal(f'{path} is not there: pass the local file a span read wrote')
    try:
        out = subprocess.run(
            ['ffprobe', '-v', 'error', '-select_streams', 'v:0',
             '-show_entries', 'stream=width,height,avg_frame_rate:format=duration', '-of', 'json', path],
            check=True, capture_output=True, text=True).stdout
    except FileNotFoundError:
        raise Refusal('ffprobe is missing: install ffmpeg (brew install ffmpeg)')
    except subprocess.CalledProcessError as e:
        raise Refusal(f'ffprobe could not read {path}: {e.stderr.strip()[:200]}')
    data = json.loads(out)
    streams = data.get('streams') or []
    if not streams:
        raise Refusal(f'{path} has no video stream')
    s = streams[0]
    num, _, den = (s.get('avg_frame_rate') or '0/0').partition('/')
    if not den or float(den or 0) == 0 or float(num or 0) == 0:
        raise Refusal(f'{path} has no usable frame rate: {s.get("avg_frame_rate")!r}')
    return {'width': int(s['width']), 'height': int(s['height']), 'fps': round(float(num) / float(den), 3),
            'duration_s': round(float(data['format']['duration']), 3)}


def probe_frame_grid(path, tolerance_s):
    """Read actual decoded presentation timestamps for a complete, constant-rate clip.

    Distinct from probe(), which deliberately reads only container metadata.
    Normalizes the returned frame grid to zero, never retimes or fills frames. Also retains the original video and
    container origins so a writer can preserve the video/audio relationship when replacing decoded video frames.
    """
    if (isinstance(tolerance_s, bool) or not isinstance(tolerance_s, (int, float))
            or not math.isfinite(tolerance_s) or tolerance_s < 0):
        raise Refusal("frame grid tolerance must be a finite nonnegative number")
    if not os.path.isfile(path):
        raise Refusal(f'{path} is not there: pass the local video file')
    try:
        result = subprocess.run(
            ['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_frames',
             '-show_streams', '-show_format', '-show_entries',
             'stream=width,height,avg_frame_rate:frame=best_effort_timestamp_time:format=start_time',
             '-of', 'json', path], check=True, capture_output=True, text=True,
            timeout=120)
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        raise Refusal(f'could not decode the frame grid: {error}') from error
    if result.stderr.strip():
        raise Refusal('ffprobe reported decode errors: ' + result.stderr.strip()[:200])
    try:
        data = json.loads(result.stdout)
        stream, = data['streams']
        num, den = map(int, stream['avg_frame_rate'].split('/'))
        if num <= 0 or den <= 0:
            raise ValueError('invalid rate')
        fps = num / den
        width, height = int(stream['width']), int(stream['height'])
        stamps = [float(frame['best_effort_timestamp_time']) for frame in data['frames']]
    except (KeyError, TypeError, ValueError, ZeroDivisionError) as error:
        raise Refusal('video has no complete usable frame timestamps and stream metadata') from error
    if width <= 0 or height <= 0 or not stamps or not all(math.isfinite(t) for t in stamps):
        raise Refusal('video has no complete usable frame timestamps and stream metadata')
    if tolerance_s >= .5 / fps:
        raise Refusal('frame grid tolerance must be smaller than half a frame')
    relative = [t - stamps[0] for t in stamps]
    if any(b <= a for a, b in zip(relative, relative[1:])):
        raise Refusal('decoded presentation timestamps are not strictly increasing')
    if any(abs(t - i / fps) > tolerance_s for i, t in enumerate(relative)):
        raise Refusal('video is not on the required constant-rate frame grid; do not silently retime it')
    try:
        container_start = float(data['format']['start_time'])
        if not math.isfinite(container_start):
            container_start = None
    except (KeyError, TypeError, ValueError):
        container_start = None
    return {'width': width, 'height': height, 'fps': fps,
            'frames': len(relative), 'timestamps_s': relative,
            'fps_numerator': num, 'fps_denominator': den,
            'first_timestamp_s': stamps[0], 'container_start_s': container_start}


def main(argv):
    if len(argv) != 1:
        print(json.dumps({'error': 'usage: read_videos_shape.py <video file>'}))
        return 2
    try:
        print(json.dumps({'result': probe(argv[0])}))
        return 0
    except Refusal as e:
        print(json.dumps({'error': str(e)}))
        return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
