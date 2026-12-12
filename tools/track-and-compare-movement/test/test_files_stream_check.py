"""A recording's read failure fails the clip that was reading it, not every later clip of the same recording."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import files_stream as f  # noqa: E402


class CheckCountsFailures(unittest.TestCase):
    def test_only_a_new_failure_fails_a_clip(self):
        streams = f.FilesStreams({"call": ["x"]}, [{"path": "/a.mp4", "identity": "1f:a"}])
        replies = iter([{"error": None}, {"error": "read timed out", "failures": 1},
                        {"error": "read timed out", "failures": 1}, {"error": "read timed out", "failures": 2}])
        streams.status = lambda identity=None: next(replies)
        seen = []
        for _ in range(4):
            try:
                streams.check({"identity": "1f:a", "name": "/a.mp4"})
                seen.append("read")
            except f.StreamFailure:
                seen.append("failed")
        self.assertEqual(seen, ["read", "failed", "read", "failed"])

    def test_a_denied_byte_store_stops_the_run_and_is_no_clip_failure(self):
        streams = f.FilesStreams({"call": ["x"]}, [{"path": "/a.mp4", "identity": "1f:a"}])
        streams.status = lambda identity=None: {"error": "namespace_source_denied: the byte store refused", "failures": 1}
        with self.assertRaises(f.SourceDenied):
            streams.check({"identity": "1f:a", "name": "/a.mp4"})
        self.assertFalse(issubclass(f.SourceDenied, (f.StreamFailure, RuntimeError, OSError)))

    def test_a_run_past_its_read_cap_stops_counting_earlier_stages(self):
        import json as j
        import tempfile
        with tempfile.TemporaryDirectory() as work:
            j.dump({"read_bytes": 4_000_000_000}, open(os.path.join(work, "stream-read-bytes.json"), "w"))
            streams = f.FilesStreams({"call": ["x"], "work": work, "read_cap_gb": 5},
                                     [{"path": "/a.mp4", "identity": "1f:a"}])
            replies = {None: {"read_bytes": 900_000_000}, "1f:a": {"error": None}}
            streams.status = lambda identity=None: replies[identity]
            streams.check({"identity": "1f:a", "name": "/a.mp4"})          # 4.9 GB: under the cap
            replies[None] = {"read_bytes": 1_100_000_000}
            with self.assertRaises(f.ReadCapReached):                          # 5.1 GB: over it
                streams.check({"identity": "1f:a", "name": "/a.mp4"})
        self.assertFalse(issubclass(f.ReadCapReached, (f.StreamFailure, RuntimeError, OSError)))

    def test_an_earlier_runs_bytes_do_not_count_against_this_run(self):
        import json as j
        import tempfile
        with tempfile.TemporaryDirectory() as work:
            j.dump({"run": "run-1", "read_bytes": 6_050_000_000}, open(os.path.join(work, "stream-read-bytes.json"), "w"))
            streams = f.FilesStreams({"call": ["x"], "work": work, "read_cap_gb": 6, "run": "run-2"},
                                     [{"path": "/a.mp4", "identity": "1f:a"}])
            streams.status = lambda identity=None: {"error": None} if identity else {"read_bytes": 1_000}
            streams.check({"identity": "1f:a", "name": "a.mp4"})      # no cap reached: run-1's bytes are not this run's
            self.assertEqual(streams.before, 0)

    def test_the_streams_read_cap_reached_is_final(self):
        streams = f.FilesStreams({"call": ["x"]}, [{"path": "/a.mp4", "identity": "1f:a"}])
        streams.status = lambda identity=None: {"error": "Files refused (read_cap_reached)", "failures": 1}
        with self.assertRaises(f.ReadCapReached):
            streams.check({"identity": "1f:a", "name": "/a.mp4"})

    def test_the_streams_cap_flag_stops_the_run_though_no_byte_passed_it(self):
        streams = f.FilesStreams({"call": ["x"], "stream_read_cap_bytes": 100}, [{"path": "/a.mp4", "identity": "1f:a"}])
        streams.status = lambda identity=None: {"error": None} if identity else \
            {"read_bytes": 99, "callers": {"nxn": {"read_bytes": 99, "read_cap_bytes": 100, "read_cap_reached": True}}}
        with self.assertRaises(f.ReadCapReached):
            streams.check({"identity": "1f:" + "a" * 64, "name": "a.mp4"})

    def test_no_cap_reads_no_totals(self):
        streams = f.FilesStreams({"call": ["x"]}, [{"path": "/a.mp4", "identity": "1f:a"}])
        streams.status = lambda identity=None: {"error": None} if identity else self.fail("read the totals")
        streams.check({"identity": "1f:a", "name": "/a.mp4"})


class StatusWaitsOutABusyStream(unittest.TestCase):
    """Dec 9 2026: the caller book every stream shares was locked while other streams wrote, a status read threw, and the whole
    stream ended. The stream now answers 503 (stream_busy) and keeps serving; the reader asks again instead of calling it stopped."""

    def serving(self, codes):
        import http.server
        import threading
        asked = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                code = codes[min(len(asked), len(codes) - 1)]
                asked.append(code)
                body = b'{"read_bytes": 7}' if code == 200 else b'{"code": "stream_busy", "error": "database is locked"}'
                self.send_response(code)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass
        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        streams = f.FilesStreams({"call": ["x"]}, [])
        streams.base = f"http://127.0.0.1:{server.server_address[1]}/route/"
        return streams, asked

    def test_a_busy_answer_is_asked_again(self):
        streams, asked = self.serving([503, 503, 200])
        self.assertEqual(streams.status(), {"read_bytes": 7})
        self.assertEqual(asked, [503, 503, 200])

    def test_a_stream_busy_too_long_fails_with_its_reason(self):
        streams, asked = self.serving([503])
        with self.assertRaises(f.StreamFailure) as caught:
            streams.status(busy_waits=2)
        self.assertIn("database is locked", str(caught.exception))
        self.assertEqual(len(asked), 3)

    def test_a_stream_that_does_not_answer_has_stopped(self):
        streams = f.FilesStreams({"call": ["x"]}, [])
        streams.base = "http://127.0.0.1:9/route/"
        with self.assertRaises(f.StreamFailure) as caught:
            streams.status()
        self.assertIn("stopped", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
