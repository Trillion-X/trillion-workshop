"""Exercise the same-time evidence command with real generated video files, not a real pose model."""
import copy
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE / "read-data"))
sys.path.insert(0, str(HERE / "do-work"))
from estimate_pose import content_digest
from pose_schema import COCO

SCRIPT = HERE / "do-work" / "check_same_time_pose.py"


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg and ffprobe required")
class VideoEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        root = Path(self.folder.name)
        self.source = root / "source.mp4"
        self.derivative = root / "derivative.mp4"
        self.make_video(self.source, "red", 4)
        self.make_video(self.derivative, "blue", 4)
        self.source_track = root / "source.json"
        self.derivative_track = root / "derivative.json"
        self.a = self.track(self.source, 4)
        self.b = self.track(self.derivative, 4)
        self.request = {
            "source": {"video": str(self.source), "pose": str(self.source_track), "track_id": 1},
            "derivative": {"video": str(self.derivative), "pose": str(self.derivative_track), "track_id": 1},
            "policy": {"joints": ["r_wrist", "r_ankle"], "min_confidence": .8,
                       "min_coverage": 1, "max_time_error_s": .002,
                       "max_joint_error_fraction": .01, "min_frames": 3,
                       "required_frame_indices": [2]},
        }

    @staticmethod
    def make_video(path, color, frames):
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi",
                        "-i", f"color=c={color}:s=160x120:r=30",
                        "-frames:v", str(frames), "-c:v", "mpeg4", str(path)],
                       check=True, capture_output=True)

    @staticmethod
    def track(video, frames):
        return {"schema": "pose.keypoints.v1", "keypoint_names": COCO,
                "engine": {"name": "synthetic-test-fixture"},
                "video": {"width": 160, "height": 120, "frames": frames, "fps": 30,
                          "content_digest": content_digest(video)},
                "persons": [{"track_id": 1, "frames": [
                    {"i": i, "t": round(i/30, 4), "kp": [[50+i, 50, .95] for _ in COCO]}
                    for i in range(frames)]}]}

    def run_check(self):
        self.source_track.write_text(json.dumps(self.a))
        self.derivative_track.write_text(json.dumps(self.b))
        proc = subprocess.run([sys.executable, str(SCRIPT)], input=json.dumps(self.request),
                              capture_output=True, text=True, timeout=30)
        return proc.returncode, json.loads(proc.stdout.strip())

    def test_real_video_grid_and_synthetic_poses(self):
        code, answer = self.run_check()
        self.assertEqual(code, 0, answer)
        self.assertTrue(answer["result"]["passed"])
        self.assertEqual(answer["result"]["expected_frames"], 4)
        self.assertNotEqual(answer["result"]["source_digest"], answer["result"]["derivative_digest"])

    def test_changed_joint(self):
        self.b["persons"][0]["frames"][2]["kp"][COCO.index("r_wrist")][0] += 10
        code, answer = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("joint_error:r_wrist", answer["result"]["reasons"])

    def test_wrong_video_digest_refused(self):
        self.b["video"]["content_digest"] = self.a["video"]["content_digest"]
        code, answer = self.run_check()
        self.assertEqual(code, 2)
        self.assertIn("exact video bytes", answer["error"])

    def test_different_decoded_frame_count(self):
        self.make_video(self.derivative, "blue", 3)
        self.b = self.track(self.derivative, 3)
        code, answer = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("decoded_timeline_mismatch", answer["result"]["reasons"])

    def test_two_truncated_tracks_cannot_pass(self):
        for track in (self.a, self.b):
            track["video"]["frames"] = 3
            track["persons"][0]["frames"].pop()
        code, answer = self.run_check()
        self.assertEqual(code, 2)
        self.assertIn("decoded frame count", answer["error"])

    def test_different_pose_engine_refused(self):
        self.b["engine"]["name"] = "another-engine"
        code, answer = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("pose_engine_metadata_mismatch", answer["result"]["reasons"])


    def add_landmarks(self):
        source = {"video_digest": content_digest(self.source), "frames": [
            {"i": i, "points": {"tip": [100, 60], "grip": [50, 60], "object": [110, 60]}}
            for i in range(4)], "events": {"contact": 2}}
        derivative = copy.deepcopy(source)
        derivative["video_digest"] = content_digest(self.derivative)
        source_marks = self.source.with_suffix(".marks.json")
        derivative_marks = self.derivative.with_suffix(".marks.json")
        self.request["landmarks"] = {
            "source": str(source_marks), "derivative": str(derivative_marks),
            "policy": {"points": {"object": {"frames": "all", "max_error_fraction": .01}},
                       "axes": {"implement": {"start": "grip", "end": "tip", "frames": [2],
                                 "max_error_degrees": 5, "min_length_fraction": .1}},
                       "events": {"contact": {"max_error_frames": 0}}}}
        source_marks.write_text(json.dumps(source))
        derivative_marks.write_text(json.dumps(derivative))
        return derivative_marks, derivative

    def test_combined_landmark_evidence_passes(self):
        self.add_landmarks()
        code, answer = self.run_check()
        self.assertEqual(code, 0, answer)
        self.assertTrue(answer["result"]["pose_passed"])
        self.assertTrue(answer["result"]["landmark_evidence"]["passed"])

    def test_landmark_contact_failure_cannot_be_hidden_by_pose_pass(self):
        path, derivative = self.add_landmarks()
        derivative["events"]["contact"] = 3
        path.write_text(json.dumps(derivative))
        code, answer = self.run_check()
        self.assertEqual(code, 1, answer)
        self.assertTrue(answer["result"]["pose_passed"])
        self.assertFalse(answer["result"]["passed"])
        self.assertIn("landmarks:error:event:contact", answer["result"]["reasons"])

    def test_landmark_digest_mismatch_refused(self):
        path, derivative = self.add_landmarks()
        derivative["video_digest"] = content_digest(self.source)
        path.write_text(json.dumps(derivative))
        code, answer = self.run_check()
        self.assertEqual(code, 2, answer)
        self.assertIn("exact video bytes", answer["error"])


if __name__ == "__main__":
    unittest.main()
