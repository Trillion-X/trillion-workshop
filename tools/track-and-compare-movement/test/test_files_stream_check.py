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


if __name__ == "__main__":
    unittest.main()
