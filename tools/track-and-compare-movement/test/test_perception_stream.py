"""Check the same video at a path and a seekable address, including a broken stream after decoding starts."""
import contextlib
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np

WORKSHOP_TOOLS = Path(__file__).resolve().parents[2]
MOVEMENT_WORK = WORKSHOP_TOOLS / "track-and-compare-movement/do-work"
sys.path.insert(0, str(MOVEMENT_WORK))
sys.path.insert(0, str(MOVEMENT_WORK / "process-scripts/perception"))
from contact_moment import contact
from pose_estimate_onnx import _iter_frames, _probe_video
from window_frames import StreamLimits, read_frames, stream_video_info


@contextlib.contextmanager
def serve_video(source, *, break_at=None):
    size = source.stat().st_size

    class Video(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            match = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
            start = int(match[1]) if match else 0
            if start >= size:
                self.send_error(416)
                return
            end = min(size - 1, int(match[2])) if match and match[2] else size - 1
            self.send_response(206 if match else 200)
            self.send_header("Content-Length", str(end - start + 1))
            self.send_header("Accept-Ranges", "bytes")
            if match:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            limit = min(end + 1, break_at) if break_at is not None else end + 1
            with source.open("rb") as handle:
                handle.seek(start)
                with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                    self.wfile.write(handle.read(max(0, limit - start)))

    with ThreadingHTTPServer(("127.0.0.1", 0), Video) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/recording"
        finally:
            server.shutdown()
            worker.join()


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg and ffprobe required")
class PerceptionStreamTest(unittest.TestCase):
    limits = StreamLimits(
        max_width=128, max_height=96, max_fps=24, max_seconds=2, max_frames=48, probe_timeout_seconds=5,
    )

    @classmethod
    def setUpClass(cls):
        workspace = tempfile.TemporaryDirectory()
        cls.addClassCleanup(workspace.cleanup)
        cls.video = Path(workspace.name) / "fixture.mp4"
        subprocess.run([
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=24:duration=2",
            "-c:v", "libx264", "-movflags", "+faststart", str(cls.video),
        ], check=True)

    def test_stream_and_local_frames_match(self):
        width, height, fps = _probe_video("ffmpeg", str(self.video))
        with serve_video(self.video) as url:
            self.assertEqual(stream_video_info(url), (width, height, fps, 48))
            local_pose = list(_iter_frames("ffmpeg", str(self.video), width, height, max_frames=5))
            stream_pose = list(_iter_frames("ffmpeg", url, width, height, streamed=True,
                                           max_frames=5, expected_frames=5))
            self.assertEqual(len(stream_pose), 5)
            for (local_i, local_pixels), (stream_i, stream_pixels) in zip(local_pose, stream_pose):
                self.assertEqual(local_i, stream_i)
                np.testing.assert_array_equal(local_pixels, stream_pixels)
            selection = [18, 23, 29]
            local_window = read_frames(str(self.video), selection, fps=fps)
            stream_window = read_frames(url, selection, fps=fps, strict=True)
            for local_pixels, stream_pixels in zip(local_window, stream_window):
                np.testing.assert_array_equal(local_pixels, stream_pixels)

    def test_stream_truncation_after_first_frames_fails(self):
        width, height, _ = _probe_video("ffmpeg", str(self.video))
        with serve_video(self.video, break_at=self.video.stat().st_size // 2) as url:
            decoded = []
            with self.assertRaisesRegex(RuntimeError, "stream decode failed"):
                for index, _ in _iter_frames("ffmpeg", url, width, height, streamed=True, expected_frames=48):
                    decoded.append(index)
            self.assertGreater(len(decoded), 0)
            self.assertLess(len(decoded), 48)

    def test_bounded_stream_accepts_the_limit_and_rejects_excess_metadata(self):
        with serve_video(self.video) as url:
            self.assertEqual(stream_video_info(url, self.limits), (128, 96, 24.0, 48))
            variations = [
                {"max_width": 127}, {"max_height": 95}, {"max_fps": 23.99},
                {"max_seconds": 1.99}, {"max_frames": 47},
            ]
            for override in variations:
                with self.subTest(override=override):
                    with self.assertRaisesRegex(RuntimeError, "exceeds the configured video limits"):
                        stream_video_info(url, replace(self.limits, **override))
            frames = _iter_frames("ffmpeg", url, 128, 96, streamed=True, limits=self.limits)
            self.assertEqual(sum(1 for _ in frames), 48)

    def test_bounded_stream_refuses_a_local_path_or_remote_url(self):
        for source in (str(self.video), "https://example.com/clip.mp4"):
            with self.subTest(source=source):
                with self.assertRaisesRegex(RuntimeError, "failed to read valid video metadata"):
                    stream_video_info(source, self.limits)

    @unittest.skipUnless(shutil.which("node"), "Node required for action moments")
    def test_bounded_contact_reads_the_same_hit_and_refuses_a_local_path(self):
        with tempfile.TemporaryDirectory() as stage:
            video = Path(stage) / "contact.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-i", str(self.video), "-f", "lavfi", "-i",
                "aevalsrc=exprs=if(between(t\\,0.95\\,0.97)\\,0.5*sin(2*PI*1000*t)\\,0):duration=2",
                "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-movflags", "+faststart", str(video),
            ], check=True)
            media = WORKSHOP_TOOLS / "media-composition"
            with serve_video(video) as url:
                expected = contact(str(video), 0.5, 1.5, 0.95, media)
                observed = contact(url, 0.5, 1.5, 0.95, media, limits=self.limits)
                self.assertEqual(expected["source"], "hit")
                self.assertEqual(observed, expected)
            with self.assertRaisesRegex(RuntimeError, "could not read the bounded recording"):
                contact(str(video), 0.5, 1.5, 0.95, media, limits=self.limits)

    def test_decode_frame_limit_still_applies_when_the_probe_is_wrong(self):
        with serve_video(self.video) as url:
            frames = _iter_frames("ffmpeg", url, 128, 96, streamed=True, expected_frames=1,
                                  limits=replace(self.limits, max_frames=3))
            self.assertEqual([next(frames)[0] for _ in range(3)], [0, 1, 2])
            with self.assertRaisesRegex(RuntimeError, "exceeds the configured frame limit"):
                next(frames)


if __name__ == "__main__":
    unittest.main()
