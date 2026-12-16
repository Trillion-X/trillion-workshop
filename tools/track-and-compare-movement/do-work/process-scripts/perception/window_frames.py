"""Frames of a clip at given frame numbers, read so memory stays bounded by the window, not by the clip.

WHY: heading_for_window and elevation_for_window each opened `cv2.VideoCapture`, seeked with `cap.set(POS_FRAMES)` and
read about 8 to 16 frames for EVERY window. Each seek-and-read keeps about half a megabyte of 1080p decoder memory that
`cap.release()` never returns (measured Nov 25 2026: 300 seek-reads grew the process 57 -> 708 MB, one read per
capture; model runs on the frames stayed flat). A long clip has thousands of windows, so the process grew without
bound (an 11-minute 1080p clip reached 85 GB). Here one short-lived ffmpeg process decodes a window's frames and exits,
so the operating system takes every byte back. The frame numbering and the picture are the same as cv2's: frame
`fi` is the frame at `fi / fps` (pixel-equal to cv2's seek-and-read, checked in test_window_frames.py).

clip_props(video) -> (fps, total_frames): cv2's own header read, cached per clip. Opening a capture only to read
properties does not grow (measured), and caching reads it once per clip rather than once per window.
"""
from __future__ import annotations
import json
import math
import subprocess
from dataclasses import dataclass
from functools import lru_cache
from fractions import Fraction
from urllib.parse import urlsplit

import numpy as np
import sys


@lru_cache(maxsize=1)
def _default_ffmpeg():
    """Resolve the canonical wrapper only for a reader that did not receive its decoder.

    The standalone perception archive imports the metadata helpers and supplies its mounted decoder explicitly.
    It does not carry the repository's provenance owner. Default readers still require that same owner; there is
    no fallback to an unrecorded executable when it is missing.
    """
    sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[4] / 'content-identity' / 'read-data'))
    from made_from import FFMPEG
    return FFMPEG


def __getattr__(name):
    if name == "FFMPEG":
        return _default_ffmpeg()
    raise AttributeError(name)


@lru_cache(maxsize=8)
def clip_props(video: str) -> tuple[float, int]:
    import cv2
    cap = cv2.VideoCapture(str(video))
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    tot = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 1
    cap.release()
    return fps, tot


@dataclass(frozen=True)
class StreamLimits:
    """Owner-supplied bounds for untrusted video behind the local Files range server."""

    max_width: int
    max_height: int
    max_fps: float
    max_seconds: float
    max_frames: int
    probe_timeout_seconds: float

    def __post_init__(self):
        for field in (self.max_width, self.max_height, self.max_frames):
            if type(field) is not int or field <= 0:
                raise ValueError("stream width, height and frame limits must be positive integers")
        for field in (self.max_fps, self.max_seconds, self.probe_timeout_seconds):
            if type(field) not in (int, float) or not math.isfinite(field) or field <= 0:
                raise ValueError("stream FPS, duration and probe timeout limits must be finite and positive")

    def input_args(self, video: str) -> list[str]:
        address = urlsplit(video)
        if (address.scheme != "http" or address.hostname != "127.0.0.1" or not address.port
                or address.username is not None or address.password is not None or address.fragment):
            raise ValueError("bounded media requires a local Files range address")
        # Disallow file, concat and other external-input protocols. Do not follow
        # MP4 data references to other resources.
        return ["-protocol_whitelist", "http,tcp", "-format_whitelist", "mov", "-enable_drefs", "0",
                "-max_pixels", str(self.decoder_max_pixels())]

    def decoder_max_pixels(self) -> int:
        # Video decoders may allocate whole 64-pixel blocks at the picture edges.
        block = 64
        coded_width = (self.max_width + block - 1) // block * block
        coded_height = (self.max_height + block - 1) // block * block
        return coded_width * coded_height


def _probe_stream(video: str, limits: StreamLimits | None = None):
    input_args = limits.input_args(video) if limits else []
    fields = "stream=width,height,avg_frame_rate,r_frame_rate,nb_frames:stream_side_data=rotation"
    if limits:
        fields += ":format=duration"
    ran = subprocess.run(["ffprobe", "-v", "error", *input_args, "-select_streams", "v:0", "-show_entries",
                          fields, "-of", "json", video],
                         capture_output=True, text=True, check=True,
                         timeout=limits.probe_timeout_seconds if limits else None)
    parsed = json.loads(ran.stdout)
    stream = parsed["streams"][0]
    width, height = int(stream["width"]), int(stream["height"])
    turns = [abs(int(float(side.get("rotation", 0)))) % 180 for side in stream.get("side_data_list", [])]
    if any(turn == 90 for turn in turns):
        width, height = height, width
    return width, height, stream, parsed.get("format", {})


@lru_cache(maxsize=8)
def _video_info(video: str):
    width, height, stream, _ = _probe_stream(video)
    return width, height, stream


def stream_video_info(video: str, limits: StreamLimits | None = None) -> tuple[int, int, float, int]:
    """Read the video header without hashing or copying the source. A missing frame count is allowed."""
    try:
        if limits:
            width, height, stream, container = _probe_stream(video, limits)
        else:
            width, height, stream = _video_info(video)
        rate = stream.get("avg_frame_rate") or "0/0"
        if rate == "0/0":
            rate = stream["r_frame_rate"]
        fps = float(Fraction(rate))
        if width <= 0 or height <= 0 or fps <= 0:
            raise ValueError("invalid stream geometry")
        count = stream.get("nb_frames") or ""
        count = int(count) if str(count).isdigit() else 0
        if limits:
            duration = float(container["duration"])
            if not math.isfinite(duration) or duration <= 0:
                raise ValueError("invalid stream duration")
    except (OSError, subprocess.SubprocessError, KeyError, IndexError, ValueError, ZeroDivisionError):
        raise RuntimeError("stream probe failed to read valid video metadata") from None
    if limits and (width > limits.max_width or height > limits.max_height or fps > limits.max_fps
                   or count > limits.max_frames or duration > limits.max_seconds):
        raise RuntimeError("stream exceeds the configured video limits")
    return width, height, fps, count


def _shape(video: str) -> tuple[int, int]:
    """(width, height) of the frames ffmpeg hands over, including clip rotation."""
    width, height, _ = _video_info(video)
    return width, height


def read_frames(video, frame_numbers, *, fps=None, ffmpeg=None, strict=False) -> list:
    """The BGR frame (H, W, 3 uint8) for each frame number, in the order asked; None where the clip has no such frame."""
    if ffmpeg is None:
        ffmpeg = _default_ffmpeg()
    video = str(video)
    if fps is None:
        fps, _ = clip_props(video)
    if strict:
        width, height, _, _ = stream_video_info(video)
    else:
        width, height = _shape(video)
    wanted = sorted({int(n) for n in frame_numbers})
    first = wanted[0]
    # Start half a frame early so the first decoded frame is exactly `first`; the filter then counts from it.
    start = max(0.0, (first - 0.5) / fps)
    pick = "+".join(f"eq(n\\,{n - first})" for n in wanted)
    size = width * height * 3
    # One buffer of exactly the size asked for, filled straight from the pipe (no growing list of chunks to join).
    buffer = np.empty(len(wanted) * size, np.uint8)
    argv = [ffmpeg, "-v", "error"]
    if strict:
        argv += ["-xerror"]
    argv += ["-ss", f"{start:.6f}", "-i", video, "-vf", f"select={pick}", "-vsync", "0",
             "-frames:v", str(len(wanted)), "-f", "rawvideo", "-pix_fmt", "bgr24", "-"]
    with subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as reader:
        filled = 0
        view = memoryview(buffer)
        while filled < len(buffer):
            count = reader.stdout.readinto(view[filled:])
            if not count:
                break
            filled += count
        view.release()
    if strict and (reader.returncode != 0 or filled != len(buffer)):
        raise RuntimeError("stream window decode failed to read all selected frames")
    got = {n: buffer[i * size:(i + 1) * size].reshape(height, width, 3)
           for i, n in enumerate(wanted) if (i + 1) * size <= filled}
    return [got.get(int(n)) for n in frame_numbers]


def window_numbers(t0, t1, samples, clip_properties) -> list:
    """The frame numbers a window of `samples` evenly spaced frames reads (the ONNX local readers' sampling)."""
    fps, total = clip_properties
    if total <= 0:
        return []
    first = max(0, int(t0 * fps)) if t1 > t0 else 0
    last = min(total - 1, int(t1 * fps)) if t1 > t0 else total - 1
    if last <= first:
        first, last = 0, total - 1
    return [int(first + (last - first) * (k + 0.5) / samples) for k in range(samples)]


class WindowsAhead:
    """Read each window's frames once, for every reader of that window, while the models work on the window before.

    describe read every window twice from the stream (16 frames for heading, 8 for elevation, two ffmpeg seeks over
    the same seconds), one after the other, with the models idle meanwhile: on a 7-window 120 fps recording, 14 reads
    took 236 of 341 s (Dec 2 2026). Here one thread reads the union of a window's frame numbers in one ffmpeg run, up
    to `depth` windows ahead, and stream_window_rgb takes its frames from it. A frame is decoded the same whichever
    keyframe decoding starts from, so the pictures are the ones a reader of its own gets. A read failure is raised in
    the reader that asks for that window, as before. Used as a context manager; one at a time per process."""

    def __init__(self, video, windows, sample_counts, clip_properties, ffmpeg=None, depth=2):
        import threading
        self.video, self.fps = str(video), clip_properties[0]
        self.plan = [sorted({n for count in sample_counts for n in window_numbers(t0, t1, count, clip_properties)})
                     for t0, t1 in windows]
        self.readers = len(sample_counts)
        self.ffmpeg, self.depth = _default_ffmpeg() if ffmpeg is None else ffmpeg, depth
        self.held, self.taken, self.next = {}, {}, 0
        self.lock = threading.Condition()
        self.stopped = False
        self.thread = threading.Thread(target=self._read_all, daemon=True)

    def __enter__(self):
        global _AHEAD
        _AHEAD = self
        self.thread.start()
        return self

    def __exit__(self, *_):
        global _AHEAD
        _AHEAD = None
        with self.lock:
            self.stopped = True
            self.held.clear()
            self.lock.notify_all()
        self.thread.join(timeout=30)

    def _read_all(self):
        for i, numbers in enumerate(self.plan):
            with self.lock:
                while not self.stopped and sum(1 for k in self.held if self.taken.get(k, 0) < self.readers) >= self.depth:
                    self.lock.wait()
                if self.stopped:
                    return
            try:
                got = dict(zip(numbers, read_frames(self.video, numbers, fps=self.fps, ffmpeg=self.ffmpeg, strict=True)))
            except Exception as error:              # handed to the reader that asks for this window
                got = error
            with self.lock:
                self.held[i] = got
                self.lock.notify_all()

    def take(self, video, numbers):
        """This window's frames (BGR) in the order asked, or None when no planned window holds them all."""
        if str(video) != self.video:
            return None
        wanted = set(numbers)
        with self.lock:
            for i, planned in enumerate(self.plan):
                if self.taken.get(i, 0) < self.readers and wanted <= set(planned):
                    break
            else:
                return None
            while i not in self.held and not self.stopped:
                self.lock.wait()
            got = self.held.get(i)
            self.taken[i] = self.taken.get(i, 0) + 1
            if self.taken[i] >= self.readers:
                self.held.pop(i, None)              # every reader of the window has it: let the next one be read
            self.lock.notify_all()
        if isinstance(got, Exception):
            raise got
        return [got[n] for n in numbers]


_AHEAD = None


def stream_window_rgb(video, t0, t1, samples, clip_properties, ffmpeg):
    """Sample the same window as the ONNX local readers, using a bounded, seekable stream read (or the frames a
    running WindowsAhead already read for this window)."""
    numbers = window_numbers(t0, t1, samples, clip_properties)
    if not numbers:
        return []
    ahead = _AHEAD
    frames = ahead.take(video, numbers) if ahead is not None else None
    if frames is None:
        frames = read_frames(video, numbers, fps=clip_properties[0], ffmpeg=ffmpeg, strict=True)
    return [frame[:, :, ::-1] for frame in frames]
