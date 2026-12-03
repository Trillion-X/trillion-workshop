"""prepare leaves out a reference clip longer than reference_max_seconds and says which, with its length; a length it
probes is kept as a row, and a kept length rules a long reference out without fetching it."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

DO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work")
sys.path.insert(0, DO)
import make_matched_clips as m  # noqa: E402


def video(path, seconds):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc=size=64x64:rate=10:duration={seconds}", path], check=True)


class ReferenceLength(unittest.TestCase):
    def test_prepare_keeps_stream_sources_as_identities_without_copying(self):
        identity = "1f:" + "a" * 64
        with tempfile.TemporaryDirectory() as work:
            spec = {"work": work, "call": ["not-a-shell"], "models": [],
                    "targets": [{"identity": identity, "name": "/a.mp4"}], "references": []}
            got = m.prepare(spec)
            with open(got["job"]) as f:
                job = json.load(f)
            self.assertTrue(job["stream_media"])
            self.assertEqual(job["targets"][0]["identity"], identity)
            self.assertFalse(os.path.exists(job["targets"][0]["path"]))
            self.assertEqual(os.listdir(os.path.join(work, "media")), [])

    def test_a_long_reference_is_left_out_and_named(self):
        d = tempfile.mkdtemp()
        short, long_ = os.path.join(d, "short.mp4"), os.path.join(d, "long.mp4")
        video(short, 2)
        video(long_, 12)
        files = {"1f:" + "a" * 64: short, "1f:" + "b" * 64: long_, "1f:" + "c" * 64: short}

        class Road:
            @staticmethod
            def fetch(call, identity, path):
                with open(files[identity], "rb") as src, open(path, "wb") as dst:
                    dst.write(src.read())
        sys.modules["files_road"] = Road
        try:
            got = m.prepare({"stream_media": False, "work": d, "call": ["x"], "models": [], "reference_max_seconds": 8,
                             "targets": [{"name": "/t/one.mp4", "identity": "1f:" + "c" * 64}],
                             "references": [{"name": "/r/short.mp4", "identity": "1f:" + "a" * 64, "class": "forehand"},
                                            {"name": "/r/long practice.mp4", "identity": "1f:" + "b" * 64, "class": "backhand"}]})
        finally:
            sys.modules.pop("files_road", None)
        self.assertEqual(got["references"], 1)
        self.assertEqual([x["name"] for x in got["references_left_out"]], ["/r/long practice.mp4"])
        self.assertGreater(got["references_left_out"][0]["seconds"], 11)

    def test_a_kept_length_rules_a_reference_out_without_fetching_it(self):
        import measured_facts
        d = tempfile.mkdtemp()
        short = os.path.join(d, "short.mp4")
        video(short, 2)
        fetched, written = [], []

        class Road:
            @staticmethod
            def fetch(call, identity, path):
                fetched.append(identity)
                with open(short, "rb") as src, open(path, "wb") as dst:
                    dst.write(src.read())
        long_row = {"identity": "1f:" + "b" * 64, "fact": "length", "part": "", "fingerprint": "", "value": {"seconds": 640.0},
                    "measured_by": {}}
        saved = (measured_facts.read_rows, measured_facts.write_rows)
        measured_facts.read_rows = lambda facts, identities: [long_row]
        measured_facts.write_rows = lambda facts, rows: written.extend(rows) or len(rows)
        sys.modules["files_road"] = Road
        try:
            got = m.prepare({"stream_media": False, "work": d, "call": ["x"], "models": [], "reference_max_seconds": 8, "facts": {"table": "t"},
                             "targets": [], "references": [{"name": "/r/short.mp4", "identity": "1f:" + "a" * 64},
                                                           {"name": "/r/long.mov", "identity": "1f:" + "b" * 64}]})
        finally:
            sys.modules.pop("files_road", None)
            measured_facts.read_rows, measured_facts.write_rows = saved
        self.assertEqual(fetched, ["1f:" + "a" * 64])                  # the long one is known long: never fetched
        self.assertEqual([x["name"] for x in got["references_left_out"]], ["/r/long.mov"])
        self.assertEqual([(r["identity"], r["fact"]) for r in written], [("1f:" + "a" * 64, "length")])  # probed once, kept

    def test_files_are_fetched_several_at_once_and_one_that_fails_is_left_out(self):
        import threading
        import time
        d = tempfile.mkdtemp()
        short = os.path.join(d, "short.mp4")
        video(short, 2)
        live, most, lock = [0], [0], threading.Lock()

        class Road:
            @staticmethod
            def fetch(call, identity, path):
                with lock:
                    live[0] += 1
                    most[0] = max(most[0], live[0])
                time.sleep(0.2)
                with lock:
                    live[0] -= 1
                if identity.endswith("f" * 8):
                    raise RuntimeError("could not fetch it in 4 tries: curl exited 92")
                with open(short, "rb") as src, open(path, "wb") as dst:
                    dst.write(src.read())
        refs = [{"name": f"/r/{c}.mp4", "identity": "1f:" + c * 64, "class": "forehand"} for c in "abcdef"]
        sys.modules["files_road"] = Road
        try:
            got = m.prepare({"stream_media": False, "work": d, "call": ["x"], "models": [], "fetch_parallel": 3, "targets": [], "references": refs})
        finally:
            sys.modules.pop("files_road", None)
        self.assertEqual(most[0], 3)                                     # three transfers at once, never more
        self.assertEqual(got["references"], 5)
        self.assertEqual([x["name"] for x in got["references_left_out"]], ["/r/f.mp4"])
        self.assertIn("curl exited 92", got["references_left_out"][0]["why"])

    def test_an_unreadable_file_has_no_length(self):
        self.assertIsNone(m.duration("/no/such/file.mp4"))


if __name__ == "__main__":
    unittest.main()


class ReadRowsIsPaged(unittest.TestCase):
    def setUp(self):
        global measured_facts
        import measured_facts  # noqa: F401
    def test_no_page_asks_for_more_than_a_page_of_recordings(self):
        asked = []

        def run_sql(facts, sql, params):
            ids = json.loads(params[0])
            asked.append(len(ids))
            assert "measured_by" not in sql.split("from")[0]
            return [{"identity": i, "fact": "length", "part": "", "fingerprint": "f", "value": {}} for i in ids]
        saved = measured_facts.run_sql
        measured_facts.run_sql = run_sql
        try:
            rows = measured_facts.read_rows({"table": "t", "database": "d", "sql": ["x"]}, [f"1f:{n:03d}" for n in range(250)])
        finally:
            measured_facts.run_sql = saved
        self.assertEqual((asked, len(rows)), ([100, 100, 50], 250))

    def test_a_page_over_one_message_is_asked_in_halves(self):
        asked = []

        def run_sql(facts, sql, params):
            ids = json.loads(params[0])
            asked.append(len(ids))
            if len(ids) > 30:
                raise RuntimeError("facts store: reply_too_large")
            return [{"identity": i, "fact": "length", "part": "", "fingerprint": "f", "value": {}} for i in ids]
        saved = measured_facts.run_sql
        measured_facts.run_sql = run_sql
        try:
            rows = measured_facts.read_rows({"table": "t", "database": "d", "sql": ["x"]}, [f"1f:{n:03d}" for n in range(100)])
        finally:
            measured_facts.run_sql = saved
        self.assertEqual((len(rows), len({r["identity"] for r in rows})), (100, 100))
        self.assertEqual(asked, [100, 50, 25, 25, 50, 25, 25])        # refused pages, then their halves
