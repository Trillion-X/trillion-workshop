"""A kept comparison clip's frames go into the person's picture index keyed by the clip's identity, and a refused
statement is an error, never a silent zero (dims is a generated column; the first try sent it and wrote nothing)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import make_matched_clips as m  # noqa: E402

BUILDER = r'''
import json, os, sys
import numpy as np
out = sys.argv[sys.argv.index("--out") + 1]
os.makedirs(out)
np.save(os.path.join(out, "frames.npy"), np.ones((2, 3), np.float16))
open(os.path.join(out, "frames.jsonl"), "w").write('{"t": 0.0}\n{"t": 1.0}\n')
'''


class IndexPictures(unittest.TestCase):
    def run_with(self, answer):
        sent = []
        with tempfile.TemporaryDirectory() as d:
            builder = os.path.join(d, "builder.py")
            open(builder, "w").write(BUILDER)
            clip = os.path.join(d, "clip.mp4")
            open(clip, "wb").write(b"x")
            real, saved = subprocess.run, (m.PICTURES, m.subprocess.run)
            m.PICTURES = builder

            def run(cmd, **kw):
                if cmd[0] == "sql":
                    sent.append(json.loads(kw["input"]))
                    return subprocess.CompletedProcess(cmd, 0, json.dumps(answer), "")
                return real(cmd, **kw)
            m.subprocess.run = run
            try:
                job = {"picture_index": {"sql": ["sql"], "credential_name": "rows", "every": 1}}
                return m.index_pictures(job, clip, "1f:" + "c" * 64), sent
            finally:
                m.PICTURES, m.subprocess.run = saved

    def test_frames_are_kept_under_the_clips_identity(self):
        got, sent = self.run_with({"exit_code": 0, "result": {"refused": 0, "rows": [{"statement": 0}]}})
        self.assertEqual(got, 2)
        statement = sent[0]["statements"][0]
        self.assertEqual(statement["params"][0], "1f:" + "c" * 64)
        self.assertEqual([f["t"] for f in json.loads(statement["params"][2])], [0.0, 1.0])
        self.assertNotIn("dims", statement["sql"])
        self.assertEqual((sent[0]["credential_name"], sent[0]["then"]), ("rows", "commit"))

    def test_a_refused_statement_is_an_error(self):
        with self.assertRaisesRegex(RuntimeError, "non-DEFAULT"):
            self.run_with({"exit_code": 0, "result": {"refused": 1, "rows": [
                {"statement": 0, "error": "cannot insert a non-DEFAULT value into column \"dims\""}]}})

    def test_no_index_named_writes_nothing(self):
        self.assertEqual(m.index_pictures({}, "/x.mp4", "1f:" + "c" * 64), 0)


class MatchedFrom(unittest.TestCase):
    def test_each_side_names_its_recording_and_window(self):
        got = m.matched_from({"padding_s": 2.5}, {"target_peak": 7.631, "reference_peak": 0.968},
                             {"identity": "1f:t", "name": "/t.mp4"}, {"identity": "1f:r", "name": "/r.mp4"})
        self.assertEqual(got["target"], {"identity": "1f:t", "name": "/t.mp4", "contact_s": 7.631, "window_s": [5.131, 10.131]})
        self.assertEqual(got["reference"]["window_s"], [0.0, 3.468])


if __name__ == "__main__":
    unittest.main()


class ClipFacts(unittest.TestCase):
    """A clip's row carries what its clean picture does not: each pass's speed and time, the whole-swing sync with its
    miss per landmark, whether the reference is mirrored and why, and the partner footage's source or "unknown"."""

    def test_speeds_sync_mirror_and_source_are_facts(self):
        import json
        import tempfile
        edit = tempfile.mktemp(suffix=".json")
        with open(edit, "w") as fh:
            json.dump({"spine": {"segments": [{"id": "full", "sources": [{"in": 1, "out": 3}, {"in": 10, "out": 12}]},
                                              {"id": "half-speed", "speed": 0.5, "sources": [{"in": 1, "out": 2}, {"in": 10, "out": 11}]},
                                              {"id": "contact-still", "still": 1.5, "sources": [{"in": 2}, {"in": 11}]}]}}, fh)
        steps = {"sync": {"landmark_misses_frames": {"L1": 0.4, "L2": 0.2, "L3": 0.0, "L4": 0.9}, "max_phase_error_frames": 0.9},
                 "mirror": {"flip": True, "target": {"hand": "left"}, "reference": {"hand": "right"}}}
        got = m.clip_facts({"edit": edit, "steps": steps}, {}, {"identity": "1f:r"})
        self.assertEqual([(p["id"], p["speed"], p["from_s"], p["to_s"]) for p in got["passes"]],
                         [("full", 1.0, 0.0, 2.0), ("half-speed", 0.5, 2.0, 4.0), ("contact-still", 1.0, 4.0, 5.5)])
        self.assertEqual((got["sync"]["aligned"], got["sync"]["max_phase_error_frames"]), ("whole swing", 0.9))
        self.assertTrue(got["mirrored"]["reference"])
        self.assertIn("reads backwards", got["mirrored"]["why"])
        self.assertEqual(got["partner_source"], "unknown")
        self.assertEqual(m.clip_facts({"steps": {}}, {}, {"source": "https://example.org/v"})["partner_source"],
                         "https://example.org/v")
