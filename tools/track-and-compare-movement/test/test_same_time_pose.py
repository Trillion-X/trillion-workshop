import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "read-data"))
from pose_schema import COCO
from same_time_pose import compare_same_time_pose


class SameTimePoseTests(unittest.TestCase):
    def setUp(self):
        self.a = {"schema": "pose.keypoints.v1", "keypoint_names": COCO,
                  "video": {"width": 1000, "height": 1000, "frames": 4, "fps": 30},
                  "persons": [{"track_id": 1, "frames": [
                      {"i": i, "t": i/30, "kp": [[100+i, 100, .95] for _ in COCO]}
                      for i in range(4)]}]}
        self.b = copy.deepcopy(self.a)
        self.options = dict(source_size=(1000, 1000), derivative_size=(1000, 1000),
                            joints=["r_wrist", "r_ankle"], min_confidence=.8,
                            min_coverage=1, max_time_error_s=.002,
                            max_joint_error_fraction=.01, min_frames=4,
                            expected_frames=4, expected_fps=30)

    def compare(self):
        return compare_same_time_pose(self.a, self.b, 1, 1, **self.options)

    def test_identical(self):
        self.assertTrue(self.compare()["passed"])

    def test_ntsc_rate_written_to_four_decimals(self):
        fps = 24000 / 1001
        for track in (self.a, self.b):
            track["video"]["fps"] = round(fps, 4)
            for f in track["persons"][0]["frames"]:
                f["t"] = round(f["i"] / fps, 4)
        self.options["expected_fps"] = fps
        self.assertTrue(self.compare()["passed"])

    def test_changed_joint(self):
        self.b["persons"][0]["frames"][2]["kp"][COCO.index("r_wrist")][0] += 25
        self.assertIn("joint_error:r_wrist", self.compare()["reasons"])

    def test_review_ranges_distinguish_source_and_derivative_gaps(self):
        idx = COCO.index("r_wrist")
        for i in (0, 1):
            self.a["persons"][0]["frames"][i]["kp"][idx][2] = 0
        self.b["persons"][0]["frames"][1]["kp"][idx][2] = 0
        self.b["persons"][0]["frames"][3]["kp"][idx][0] += 25
        report = self.compare()
        joint = report["joints"]["r_wrist"]
        self.assertFalse(report["passed"])
        self.assertEqual(joint["missing_source_frame_ranges"], [[0, 1]])
        self.assertEqual(joint["missing_derivative_frame_ranges"], [[1, 1]])
        self.assertEqual(joint["over_limit_frame_ranges"], [[3, 3]])
        self.assertEqual(joint["max_error_frame_index"], 3)
        self.assertEqual(joint["observed_frames"], 2)

    def test_review_ranges_keep_contiguous_errors_and_first_maximum(self):
        idx = COCO.index("r_wrist")
        for i in (1, 2):
            self.b["persons"][0]["frames"][i]["kp"][idx][1] += 25
        joint = self.compare()["joints"]["r_wrist"]
        self.assertEqual(joint["over_limit_frame_ranges"], [[1, 2]])
        self.assertEqual(joint["max_error_frame_index"], 1)

    def test_review_ranges_do_not_invent_a_maximum_without_evidence(self):
        idx = COCO.index("r_wrist")
        for f in self.b["persons"][0]["frames"]:
            f["kp"][idx][2] = 0
        report = self.compare()
        joint = report["joints"]["r_wrist"]
        self.assertFalse(report["passed"])
        self.assertIsNone(joint["max_error_fraction"])
        self.assertIsNone(joint["max_error_frame_index"])
        self.assertEqual(joint["missing_derivative_frame_ranges"], [[0, 3]])
        self.assertEqual(joint["over_limit_frame_ranges"], [])

    def test_time_shift(self):
        for f in self.b["persons"][0]["frames"]:
            f["t"] += .03
        with self.assertRaisesRegex(ValueError, "timestamps"):
            self.compare()

    def test_missing_joint(self):
        self.b["persons"][0]["frames"][1]["kp"][COCO.index("r_ankle")][2] = 0
        self.assertIn("insufficient_joint_evidence:r_ankle", self.compare()["reasons"])

    def test_missing_frame(self):
        self.b["persons"][0]["frames"].pop()
        with self.assertRaisesRegex(ValueError, "missing frames"):
            self.compare()

    def test_resolution_change_only(self):
        self.options["derivative_size"] = (500, 500)
        self.b["video"].update(width=500, height=500)
        for f in self.b["persons"][0]["frames"]:
            for p in f["kp"]:
                p[0] /= 2
                p[1] /= 2
        self.assertTrue(self.compare()["passed"])

    def test_matching_gaps_do_not_pass(self):
        for track in (self.a, self.b):
            track["persons"][0]["frames"].pop(1)
        with self.assertRaisesRegex(ValueError, "missing frames"):
            self.compare()

    def test_matching_wrong_frame_indices_do_not_pass(self):
        for track in (self.a, self.b):
            track["persons"][0]["frames"][1]["i"] = 2
        with self.assertRaisesRegex(ValueError, "frame indices"):
            self.compare()

    def test_matching_truncated_decodes_do_not_pass(self):
        for track in (self.a, self.b):
            track["video"]["frames"] = 3
            track["persons"][0]["frames"].pop()
        with self.assertRaisesRegex(ValueError, "decoded frame count"):
            self.compare()

    def test_missing_contact_frame_does_not_pass_on_average_coverage(self):
        self.options["min_coverage"] = .75
        self.options["required_frame_indices"] = [2]
        self.b["persons"][0]["frames"][2]["kp"][COCO.index("r_wrist")][2] = 0
        self.assertIn("missing_required_joint_evidence:r_wrist", self.compare()["reasons"])

    def hide_in_source(self, *frames):
        for i in frames:
            for track in (self.a, self.b):
                track["persons"][0]["frames"][i]["kp"][COCO.index("r_wrist")][2] = 0

    def test_a_joint_the_source_hides_fails_all_frames_coverage(self):
        self.hide_in_source(1)
        self.assertIn("insufficient_joint_evidence:r_wrist", self.compare()["reasons"])

    def test_source_seen_coverage_passes_an_edit_that_shows_all_the_source_shows(self):
        self.hide_in_source(1)
        self.options["coverage_of"] = "source_seen_frames"
        got = self.compare()
        self.assertTrue(got["passed"], got["reasons"])
        self.assertEqual(got["joints"]["r_wrist"]["source_seen_frames"], 3)
        self.assertEqual(got["joints"]["r_wrist"]["coverage"], 1.0)

    def test_single_shared_observation_does_not_establish_movement(self):
        self.hide_in_source(0, 1, 3)
        self.options["coverage_of"] = "source_seen_frames"
        got = self.compare()
        self.assertEqual(got["joints"]["r_wrist"]["coverage"], 1.0)
        self.assertEqual(got["joints"]["r_wrist"]["observed_frames"], 1)
        self.assertFalse(got["passed"])
        self.assertIn("insufficient_joint_observations:r_wrist", got["reasons"])

    def test_two_shared_observations_keep_existing_coverage_policy(self):
        self.hide_in_source(0, 3)
        self.options["coverage_of"] = "source_seen_frames"
        got = self.compare()
        self.assertTrue(got["passed"], got["reasons"])
        self.assertEqual(got["joints"]["r_wrist"]["observed_frames"], 2)

    def test_source_seen_coverage_still_fails_a_joint_the_edit_loses(self):
        self.hide_in_source(1)
        self.b["persons"][0]["frames"][2]["kp"][COCO.index("r_wrist")][2] = 0
        self.options["coverage_of"] = "source_seen_frames"
        self.assertIn("insufficient_joint_evidence:r_wrist", self.compare()["reasons"])

    def test_source_seen_coverage_keeps_the_error_limit(self):
        self.options["coverage_of"] = "source_seen_frames"
        self.b["persons"][0]["frames"][2]["kp"][COCO.index("r_ankle")][0] += 25
        self.assertIn("joint_error:r_ankle", self.compare()["reasons"])

    def test_a_joint_the_source_never_shows_fails(self):
        self.hide_in_source(0, 1, 2, 3)
        self.options["coverage_of"] = "source_seen_frames"
        self.assertIn("insufficient_joint_evidence:r_wrist", self.compare()["reasons"])

    def test_unknown_coverage_basis_is_refused(self):
        self.options["coverage_of"] = "most_frames"
        with self.assertRaisesRegex(ValueError, "coverage_of"):
            self.compare()

    def test_overwide_time_tolerance_is_refused(self):
        self.options["max_time_error_s"] = .02
        with self.assertRaisesRegex(ValueError, "half a frame"):
            self.compare()

    def test_invalid_timestamp(self):
        self.b["persons"][0]["frames"][1]["t"] = float("nan")
        with self.assertRaises(ValueError):
            self.compare()


if __name__ == "__main__":
    unittest.main()
