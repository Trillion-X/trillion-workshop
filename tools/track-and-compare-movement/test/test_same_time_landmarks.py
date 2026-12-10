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


    def event_gap(self):
        self.policy["separations"] = {"event_gap": {"first": "tip", "second": "ball",
            "event": "contact", "max_error_fraction": .01, "max_distance_fraction": .05}}
        self.policy["events"]["contact"]["max_error_frames"] = 1
        self.policy.pop("points")
        self.policy.pop("axes")
        self.a["frames"][2]["points"]["ball"] = [62, 30]
        self.b["frames"][2]["points"]["ball"] = [62, 30]

    def test_event_gap_at_each_marked_frame(self):
        self.event_gap()
        self.b["events"]["contact"] = 3
        self.b["frames"][3]["points"]["ball"] = [62, 30]
        result = self.compare()
        self.assertTrue(result["passed"])
        self.assertEqual(result["measurements"]["separation:event_gap"]["source_frame"], 2)
        self.assertEqual(result["measurements"]["separation:event_gap"]["derivative_frame"], 3)

    def test_nearby_good_frame_does_not_prove_marked_event(self):
        self.event_gap()
        self.b["events"]["contact"] = 3
        result = self.compare()
        self.assertNotIn("error:event:contact", result["reasons"])
        self.assertIn("bounds:separation:event_gap", result["reasons"])

    def test_missing_mark_at_event_refused(self):
        self.event_gap()
        self.b["frames"][2]["points"]["ball"] = None
        self.assertIn("missing:separation:event_gap", self.compare()["reasons"])

    def test_missing_event_refused(self):
        self.event_gap()
        del self.b["events"]["contact"]
        self.assertIn("missing:separation:event_gap", self.compare()["reasons"])

    def test_event_separation_needs_bound(self):
        self.event_gap()
        del self.policy["separations"]["event_gap"]["max_distance_fraction"]
        with self.assertRaisesRegex(ValueError, "absolute distance bound"):
            self.compare()

    def test_event_separation_cannot_select_arbitrary_frames(self):
        self.event_gap()
        self.policy["separations"]["event_gap"]["frames"] = [2]
        with self.assertRaisesRegex(ValueError, "declared event instead of frames"):
            self.compare()

    def test_event_separation_retains_absolute_evidence_on_failure(self):
        self.event_gap()
        self.b["events"]["contact"] = 3
        result = self.compare()
        measurement = result["measurements"]["separation:event_gap"]
        self.assertFalse(result["passed"])
        self.assertEqual(measurement["min_distance_fraction"], 0)
        self.assertEqual(measurement["max_distance_fraction"], .05)
        self.assertEqual(len(measurement["distances"]), 1)
        evidence = measurement["distances"][0]
        self.assertEqual((evidence["source_frame"], evidence["derivative_frame"]), (2, 3))
        self.assertAlmostEqual(evidence["source_distance_fraction"], .02)
        self.assertAlmostEqual(evidence["derivative_distance_fraction"], .18)

    def test_event_separation_retains_observed_side_when_other_is_missing(self):
        self.event_gap()
        self.b["frames"][2]["points"]["ball"] = None
        result = self.compare()
        evidence = result["measurements"]["separation:event_gap"]["distances"][0]
        self.assertFalse(result["passed"])
        self.assertAlmostEqual(evidence["source_distance_fraction"], .02)
        self.assertIsNone(evidence["derivative_distance_fraction"])

    def test_fixed_frame_separation_evidence_preserves_frame_mapping(self):
        self.policy["separations"] = {"gap": {"first": "tip", "second": "ball",
            "frames": [2, 0], "max_error_fraction": .01}}
        result = self.compare()
        evidence = result["measurements"]["separation:gap"]["distances"]
        self.assertTrue(result["passed"])
        self.assertEqual([(row["source_frame"], row["derivative_frame"]) for row in evidence],
                         [(0, 0), (2, 2)])
        self.assertAlmostEqual(evidence[0]["source_distance_fraction"], .15)

    def test_event_separation_requires_declared_event(self):
        self.event_gap()
        self.policy["separations"]["event_gap"]["event"] = "undeclared"
        with self.assertRaisesRegex(ValueError, "declared event instead of frames"):
            self.compare()


if __name__ == "__main__":
    unittest.main()
