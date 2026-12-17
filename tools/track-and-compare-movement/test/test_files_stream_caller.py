"""The stream starts from the runner the job names (the placed copy; a scratch copy is refused) and counts this job's
reads under the job's caller label, so each lane's bytes show in the stream's status (callers)."""
import io
import json
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import files_stream as f  # noqa: E402


class StreamCallerAndRunner(unittest.TestCase):
    def start(self, job):
        seen = {}

        class Process:
            def __init__(self, cmd, **kw):
                seen["cmd"] = cmd
                self.stdin, self.stdout = io.StringIO(), io.StringIO("http://127.0.0.1:9/x/\n")

        saved = (f.subprocess.Popen, f.shutil.which, f.select.select)
        f.subprocess.Popen, f.shutil.which = Process, (lambda name: "/bin/cli")
        f.select.select = lambda r, w, x, t: (r, [], [])
        try:
            streams = f.FilesStreams(job, [{"path": "/a.mp4", "identity": "1f:a"}])
            streams.__enter__()
            seen["options"] = json.loads(streams.process.stdin.getvalue().splitlines()[0])
        finally:
            f.subprocess.Popen, f.shutil.which, f.select.select = saved
        return seen

    def test_the_named_runner_and_caller_are_used(self):
        got = self.start({"call": ["cli", "run-an-engine-operation"], "stream_runner": "/placed/files-stream.mjs",
                          "stream_caller": "nxn-library"})
        self.assertEqual(got["cmd"], ["node", "/placed/files-stream.mjs"])
        self.assertEqual(got["options"]["caller"], "nxn-library")

    def test_the_run_is_named_so_a_label_released_to_it_is_served(self):
        got = self.start({"call": ["cli", "run-an-engine-operation"], "stream_caller": "matched-1797522207-90428957748000",
                          "run": "1797522207-90428957748000-workflow_make-matched-movement-clips"})
        self.assertEqual(got["options"]["run"], "1797522207-90428957748000")
        self.assertNotIn("run", self.start({"call": ["cli", "run-an-engine-operation"], "stream_caller": "nxn-library"})["options"])

    def test_the_streams_own_read_cap_is_passed(self):
        got = self.start({"call": ["cli", "run-an-engine-operation"], "stream_caller": "nxn-library", "stream_read_cap_bytes": 12_000_000_000})
        self.assertEqual(got["options"]["read_cap_bytes"], 12_000_000_000)

    def test_explicit_zero_cap_denies_before_launching_a_files_reader(self):
        clips = [{"path": "/a.mp4", "identity": "1f:a"}]
        for field in ("read_cap_gb", "stream_read_cap_bytes"):
            with self.subTest(field=field), patch.object(f.subprocess, "Popen", side_effect=AssertionError("zero-byte job launched a Files reader")) as start:
                job = {"call": ["cli", "run-an-engine-operation"], "stream_media": True, field: 0}
                with patch.object(f.shutil, "which", return_value="/bin/cli"):
                    with self.assertRaisesRegex(f.ReadCapReached, "zero-byte Files allowance"):
                        with f.opened(job, clips):
                            self.fail("a job with zero allowance opened a Files reader")
                start.assert_not_called()

    def test_without_a_runner_the_sibling_runner_and_no_cap(self):
        got = self.start({"call": ["cli", "run-an-engine-operation"], "stream_caller": "nxn-library"})
        self.assertTrue(got["cmd"][1].endswith(os.path.join("live-namespace", "do-work", "files-stream.mjs")))
        self.assertNotIn("read_cap_bytes", got["options"])
        self.assertNotIn("release", got["options"])

    def test_a_job_that_names_no_label_is_refused_by_name_before_a_reader_starts(self):
        with patch.object(f.subprocess, "Popen", side_effect=AssertionError("a job with no label launched a Files reader")):
            with patch.object(f.shutil, "which", return_value="/bin/cli"):
                with self.assertRaisesRegex(f.StreamFailure, "caller_not_named"):
                    f.FilesStreams({"call": ["cli", "run-an-engine-operation"]}, []).__enter__()


if __name__ == "__main__":
    unittest.main()
