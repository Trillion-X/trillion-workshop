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
