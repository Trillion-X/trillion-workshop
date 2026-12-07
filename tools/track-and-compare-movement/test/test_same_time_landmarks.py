import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "read-data"))
from same_time_landmarks import compare_landmarks


class LandmarkTests(unittest.TestCase):
    def setUp(self):
        self.a = {"video_digest": "source", "frames": [
            {"i": i, "points": {"grip": [20, 30], "tip": [60, 30], "ball": [75+i, 30]}}
            for i in range(4)], "events": {"contact": 2}}
        self.b = copy.deepcopy(self.a)
        self.b["video_digest"] = "derivative"
        self.policy = {"points": {"ball": {"frames": "all", "max_error_fraction": .02}},
            "axes": {"implement": {"start": "grip", "end": "tip", "frames": [1, 2],
                "max_error_degrees": 5, "min_length_fraction": .1}},
            "events": {"contact": {"max_error_frames": 0}}}
        self.options = dict(source_digest="source", derivative_digest="derivative",
                            frame_count=4, source_size=(100, 100), derivative_size=(100, 100),
                            policy=self.policy)

    def compare(self):
        return compare_landmarks(self.a, self.b, **self.options)

    def test_identical(self):
        self.assertTrue(self.compare()["passed"])

    def test_displaced_ball(self):
        self.b["frames"][2]["points"]["ball"] = [90, 30]
        self.assertIn("error:point:ball", self.compare()["reasons"])

    def test_reversed_implement(self):
        self.b["frames"][1]["points"]["tip"] = [0, 30]
        self.assertIn("error:axis:implement", self.compare()["reasons"])

    def test_contact_shift(self):
        self.b["events"]["contact"] = 3
        self.assertIn("error:event:contact", self.compare()["reasons"])

    def test_shared_missing_required_frame(self):
        for side in (self.a, self.b):
            side["frames"].pop(2)
        self.assertIn("missing:axis:implement", self.compare()["reasons"])

    def test_missing_event(self):
        del self.b["events"]["contact"]
        self.assertIn("missing:event:contact", self.compare()["reasons"])

    def test_short_axis(self):
        self.b["frames"][2]["points"]["tip"] = [21, 30]
        self.assertIn("missing:axis:implement", self.compare()["reasons"])

    def test_wrong_bytes(self):
        self.b["video_digest"] = "source"
        with self.assertRaisesRegex(ValueError, "exact video bytes"):
            self.compare()

    def test_out_of_frame(self):
        self.b["frames"][2]["points"]["ball"] = [101, 30]
        with self.assertRaises(ValueError):
            self.compare()

    def test_duplicate_frame(self):
        self.b["frames"].append(self.b["frames"][0])
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.compare()

    def test_same_geometry_at_different_resolution(self):
        self.options["derivative_size"] = (200, 200)
        for frame in self.b["frames"]:
            for key, value in frame["points"].items():
                frame["points"][key] = [v*2 for v in value]
        self.assertTrue(self.compare()["passed"])

    def test_empty_policy_refused(self):
        self.options["policy"] = {}
        with self.assertRaisesRegex(ValueError, "at least one"):
            self.compare()


    def test_contact_separation_passes(self):
        self.policy["separations"] = {"contact_gap": {"first": "tip", "second": "ball",
            "frames": [2], "max_error_fraction": .01, "max_distance_fraction": .18}}
        self.assertTrue(self.compare()["passed"])

    def test_equal_but_wrong_contact_gap_fails(self):
        self.policy["separations"] = {"contact_gap": {"first": "tip", "second": "ball",
            "frames": [2], "max_error_fraction": .01, "max_distance_fraction": .05}}
        self.assertIn("bounds:separation:contact_gap", self.compare()["reasons"])

    def test_contact_gap_changes_within_absolute_bound(self):
        self.policy["separations"] = {"contact_gap": {"first": "tip", "second": "ball",
            "frames": [2], "max_error_fraction": .005, "max_distance_fraction": .3}}
        self.b["frames"][2]["points"]["tip"] = [58, 30]
        self.assertIn("error:separation:contact_gap", self.compare()["reasons"])

    def test_missing_separation_mark_fails(self):
        self.policy["separations"] = {"contact_gap": {"first": "tip", "second": "ball",
            "frames": [2], "max_error_fraction": .01}}
        self.b["frames"][2]["points"]["tip"] = None
        self.assertIn("missing:separation:contact_gap", self.compare()["reasons"])

    def test_event_order_within_individual_tolerances(self):
        self.policy["events"] = {"prepare": {"max_error_frames": 2},
                                 "contact": {"max_error_frames": 2}}
        self.policy["event_order"] = ["prepare", "contact"]
        self.a["events"]["prepare"] = 1
        self.b["events"]["prepare"] = 3
        self.assertIn("error:event_order:derivative", self.compare()["reasons"])
        self.assertNotIn("error:event:prepare", self.compare()["reasons"])

    def test_ordered_events_pass(self):
        self.policy["events"]["prepare"] = {"max_error_frames": 0}
        self.policy["event_order"] = ["prepare", "contact"]
        self.a["events"]["prepare"] = self.b["events"]["prepare"] = 1
        self.assertTrue(self.compare()["passed"])

    def test_order_requires_declared_events(self):
        self.policy["event_order"] = ["prepare", "contact"]
        with self.assertRaisesRegex(ValueError, "distinct required events"):
            self.compare()


if __name__ == "__main__":
    unittest.main()
