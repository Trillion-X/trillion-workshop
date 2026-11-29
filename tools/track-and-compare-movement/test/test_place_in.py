"""keep's place_in: a kept clip and its own edit files are copied into a caller's folder by name patterns."""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "do-work"))
import make_matched_clips as mmc  # noqa: E402


class PlaceIn(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.work = os.path.join(self.dir.name, "clips")
        self.into = os.path.join(self.dir.name, "project")
        os.makedirs(self.work)
        self.base = os.path.join(self.work, "a-2026-09-10-8s_vs_b-2019-abc123-0_forehand-back_camera")
        for suffix in ("16x9.mp4", "9x16.mp4", "spec.json", "sync.json", "edit.16x9.json", "edit.9x16.json",
                       "16x9.made.json", "9x16.made.json"):
            with open(f"{self.base}.{suffix}", "w") as f:
                f.write(suffix)
        self.pair = {"target_peak": 7.76, "choice": "camera"}
        self.t = {"date": "2026-09-10", "people": ["Some Player"]}
        self.r = {"year": "2019", "people": ["Other Player"]}
        self.job = {"movement": "forehand", "view": "back"}
        self.spec = {"folder": self.into,
                     "media_as": "assets/generated/{movement}/{date}/swing-at-{target_s}s/{partner}-partner_{reference_person}-{reference_year}.{shape}.mp4",
                     "recipe_as": "src/{movement}/{date}/swing-at-{target_s}s/{partner}-partner_{reference_person}-{reference_year}/{part}"}

    def tearDown(self):
        self.dir.cleanup()

    def item(self, shape):
        return {"file": f"{self.base}.{shape}.mp4", "format": shape}

    def test_the_clip_and_only_its_own_shapes_edit_files_are_placed_by_the_patterns(self):
        got = mmc.place(self.spec, self.item("16x9"), self.pair, self.t, self.r, self.job)
        clip = "assets/generated/forehand/2026-09-10/swing-at-8s/camera-partner_other-player-2019.16x9.mp4"
        recipe = "src/forehand/2026-09-10/swing-at-8s/camera-partner_other-player-2019/"
        self.assertEqual(got[0], clip)
        self.assertEqual(sorted(got[1:]), sorted(recipe + p for p in ("16x9.made.json", "edit.16x9.json", "spec.json", "sync.json")))
        with open(os.path.join(self.into, clip)) as f:
            self.assertEqual(f.read(), "16x9.mp4")

    def test_a_second_run_leaves_the_same_bytes_and_replaces_changed_ones(self):
        mmc.place(self.spec, self.item("9x16"), self.pair, self.t, self.r, self.job)
        dest = os.path.join(self.into, "assets/generated/forehand/2026-09-10/swing-at-8s/camera-partner_other-player-2019.9x16.mp4")
        before = os.stat(dest).st_mtime_ns
        mmc.place(self.spec, self.item("9x16"), self.pair, self.t, self.r, self.job)
        self.assertEqual(os.stat(dest).st_mtime_ns, before)
        with open(f"{self.base}.9x16.mp4", "w") as f:
            f.write("remade")
        mmc.place(self.spec, self.item("9x16"), self.pair, self.t, self.r, self.job)
        with open(dest) as f:
            self.assertEqual(f.read(), "remade")

    def test_no_spec_places_nothing_and_no_partner_choice_reads_matched(self):
        self.assertEqual(mmc.place(None, self.item("16x9"), self.pair, self.t, self.r, self.job), [])
        got = mmc.place({"folder": self.into}, self.item("16x9"), {"target_peak": 3.2}, {}, {}, {})
        self.assertEqual(got, [os.path.basename(self.base) + ".16x9.mp4"])
        spec = {"folder": self.into, "media_as": "{partner}/{date}/{reference_year}.mp4"}
        self.assertEqual(mmc.place(spec, self.item("16x9"), {"target_peak": 3.2}, {}, {}, {}),
                         ["matched/unknown-date/unknown-year.mp4"])

    def test_a_pattern_that_leaves_the_folder_is_refused(self):
        spec = {"folder": self.into, "media_as": "../{stem}.mp4"}
        with self.assertRaises(RuntimeError):
            mmc.place(spec, self.item("16x9"), self.pair, self.t, self.r, self.job)


if __name__ == "__main__":
    unittest.main()
