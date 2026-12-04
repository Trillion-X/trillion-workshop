"""keep answers one owner-thing item per kept clip, with its own made time, for workflow:keep-many-things."""
import json
import os
import sys
import tempfile
import types
import unittest

DO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work")
sys.path.insert(0, DO)
import make_matched_clips as m  # noqa: E402


class KeepThings(unittest.TestCase):
    def test_each_passed_clip_is_one_comparison_clip_item(self):
        with tempfile.TemporaryDirectory() as work:
            target = {"path": "/t.mp4", "identity": "1f:" + "c" * 64, "people": ["Ada Lane"], "date": "2026-09-10"}
            reference = {"path": "/r.mp4", "identity": "1f:" + "d" * 64, "people": ["Bo Reyes"], "year": "2019"}
            pair = {"target": m.key(target), "reference": m.key(reference), "target_peak": 8.0, "reference_peak": 1.4,
                    "choice": "best"}
            clip = os.path.join(work, "ada-vs-bo.9x16.mp4")
            open(clip, "wb").close()
            checked = [{"file": clip, "pair": pair, "format": "9x16", "steps": {}, "check": {"pass": True},
                        "render_s": 12.5, "check_s": 3.0, "rendered_at": "2026-11-29T10:00:00-06:00"},
                       {"file": clip, "pair": pair, "format": "16x9", "steps": {}, "check": {"pass": False}}]
            with open(os.path.join(work, "checked.json"), "w") as f:
                json.dump(checked, f)
            job = {"work": work, "call": ["x"], "keep_folder": "/Library", "targets": [target], "references": [reference],
                   "movement": "forehand", "view": "back", "thing_owner": "school",
                   "run": "run-7"}
            fake = types.ModuleType("files_road")
            fake.keep = lambda call, path, name, media: "1f:" + "e" * 64
            sys.modules["files_road"] = fake
            try:
                got = m.keep(job)
            finally:
                del sys.modules["files_road"]
        self.assertEqual(len(got["rows"]), 1)
        self.assertEqual(len(got["things"]), 1)
        thing = got["things"][0]
        self.assertEqual((thing["owner"], thing["kind"], thing["state"]), ("school", "comparison_clip", "working"))
        self.assertEqual(thing["id"], "thing:school:comparison_clip:" + "e" * 16)
        self.assertEqual(thing["identity"], "1f:" + "e" * 64)   # workflow:keep-many-things refuses a named item without it
        self.assertEqual(thing["name"], "/Library/ada-vs-bo.9x16.mp4")
        facts = thing["facts"]
        self.assertEqual(facts["group"], "ada-lane-vs-bo-reyes-forehand-back")
        self.assertEqual((facts["target_identity"], facts["reference_identity"]), (target["identity"], reference["identity"]))
        self.assertGreaterEqual(facts["made_in_seconds"], 15.5)
        self.assertEqual(facts["run"], "run-7")                             # the run that made it
        self.assertEqual(got["rows"][0]["extra"]["run"], "run-7")
        self.assertEqual(facts["made_at"], "2026-11-29T10:00:00-06:00")      # the render time, not the keep time
        self.assertEqual((facts["swing_at"], facts["partner"], facts["camera"], facts["aspect"]), (8, "best", "back", "9x16"))


if __name__ == "__main__":
    unittest.main()
