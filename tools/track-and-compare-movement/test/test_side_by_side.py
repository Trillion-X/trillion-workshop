"""side_by_side.py: a made side-by-side puts both contact frames on one output frame, and the check refuses what is not a
synced comparison of one stroke travelling one way. Sources are made-up ffmpeg test patterns (30 and 24 frames a second)."""
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "do-work" / "side_by_side.py"
spec = importlib.util.spec_from_file_location("side_by_side", SCRIPT)
M = importlib.util.module_from_spec(spec)
sys.modules["side_by_side"] = M
spec.loader.exec_module(M)


def side(**over):
    base = {"stroke": "forehand", "hand": "right", "camera": "behind", "mirror": False, "stroke_seen": "frames looked at"}
    return {**base, **over}


class Labels(unittest.TestCase):
    def test_direction_turns_with_hand_camera_and_mirror(self):
        self.assertEqual(M.screen_direction(side()), 1)
        self.assertEqual(M.screen_direction(side(hand="left")), -1)
        self.assertEqual(M.screen_direction(side(camera="facing")), -1)
        self.assertEqual(M.screen_direction(side(hand="left", mirror=True)), 1)

    def test_a_right_and_a_left_hand_need_one_mirror(self):
        unmirrored = M.labels({"top": side(), "bottom": side(hand="left")})
        self.assertFalse(unmirrored["same-hitting-direction"]["pass"])
        mirrored = M.labels({"top": side(mirror=True), "bottom": side(hand="left")})
        self.assertTrue(mirrored["same-hitting-direction"]["pass"])

    def test_different_strokes_or_an_unread_label_fail(self):
        self.assertFalse(M.labels({"top": side(), "bottom": side(stroke="backhand")})["same-stroke"]["pass"])
        self.assertFalse(M.labels({"top": side(), "bottom": side(stroke_seen="")})["same-stroke"]["pass"])
        self.assertTrue(M.labels({"top": side(), "bottom": side()})["same-stroke"]["pass"])

    def test_a_crop_smaller_than_the_cell_is_refused(self):
        with self.assertRaises(ValueError):
            M.cell_filter({"fps": 30, "contact_frame": 40, "crop": [320, 240, 0, 0]}, [640, 480], 30, 1.0, 1.0)


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "needs ffmpeg")
class MakeAndCheck(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = Path(tempfile.mkdtemp(prefix="side-by-side-test-"))
        for name, pattern, rate in (("a.mp4", "testsrc", 30), ("b.mp4", "testsrc2", 24)):
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"{pattern}=size=640x480:rate={rate}:duration=4",
                            "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", str(cls.dir / name)], check=True)
        cls.spec = {"top": side(source=str(cls.dir / "a.mp4"), fps=30, contact_frame=50, crop=[640, 480, 0, 0], mirror=True),
                    "bottom": side(source=str(cls.dir / "b.mp4"), fps=24, contact_frame=41, crop=[640, 480, 0, 0], hand="left"),
                    "cell": [640, 480], "fps": 30, "before_s": 1.0, "after_s": 1.0, "encode": {"crf": 12, "preset": "veryfast"}}
        cls.made = M.make(cls.spec, str(cls.dir / "clip.mp4"))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir)

    def test_both_contacts_land_on_the_same_output_frame(self):
        self.assertEqual(self.made["contact_output_frame"], 30)
        result = M.check(self.spec, self.made["out"])
        self.assertTrue(result["pass"], json.dumps(result))
        self.assertEqual(result["checks"]["contact-in-sync"]["offset_frames"], 0)

    def test_a_contact_two_frames_off_fails_sync(self):
        moved = json.loads(json.dumps(self.spec))
        moved["bottom"]["contact_frame"] += 2
        self.assertFalse(M.check(moved, self.made["out"])["checks"]["contact-in-sync"]["pass"])

    def test_the_check_looks_where_the_clip_says_contact_is_even_past_a_sides_own_lead(self):
        # a retimed side (slowed before contact) can show more output time before contact than its source holds
        early = json.loads(json.dumps(self.spec))
        early["top"]["contact_frame"] = 20          # 0.63 s of source before contact, less than before_s 1.0
        self.assertEqual(M.check(early, self.made["out"])["contact_output_frame"], 30)

    def test_a_solo_clip_is_not_a_comparison(self):
        solo = json.loads(json.dumps(self.spec))
        solo["bottom"] = dict(solo["top"])
        result = M.check(solo, self.made["out"])
        self.assertFalse(result["checks"]["is-a-comparison"]["pass"])
        self.assertFalse(result["pass"])

    def test_a_fitted_cell_is_compared_on_the_part_its_crop_is_shown_in(self):
        fitted = str(self.dir / "fitted.mp4")       # the bottom cell's picture shown whole at 320x240, on a dark fill
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", self.made["out"], "-filter_complex",
                        "[0:v]split[a][b];[a]crop=640:480:0:0[top];[b]crop=640:480:0:480,split[c][d];"
                        "[c]gblur=sigma=20,colorchannelmixer=rr=0.4:gg=0.4:bb=0.4[fill];[d]scale=320:240[whole];"
                        "[fill][whole]overlay=160:120[bottom];[top][bottom]vstack=2,format=yuv420p[v]",
                        "-map", "[v]", "-c:v", "libx264", "-crf", "12", fitted], check=True)
        spec = json.loads(json.dumps(self.spec))
        spec["bottom"]["inner"] = [320, 240, 160, 120]
        result = M.check(spec, fitted)
        self.assertTrue(result["pass"], json.dumps(result["checks"]))
        self.assertEqual(result["checks"]["contact-in-sync"]["offset_frames"], 0)
        del spec["bottom"]["inner"]                  # read as a whole cell it is not its source
        self.assertFalse(M.check(spec, fitted)["checks"]["is-a-comparison"]["pass"])

    def test_the_sheet_holds_the_contact_and_its_neighbours(self):
        out = M.sheet(self.made["out"], self.made["contact_output_frame"], str(self.dir / "sheet.jpg"))
        self.assertEqual(out["frames"], [0, 15, 29, 30, 31, 42, 60])
        self.assertTrue(Path(out["sheet"]).stat().st_size > 0)


@unittest.skipUnless(shutil.which("ffmpeg"), "needs ffmpeg")
class ContactFrameGrab(unittest.TestCase):
    """A source's contact frame is grabbed by seeking near it, and it is the same frame decoding from the start gives."""

    @classmethod
    def setUpClass(cls):
        cls.dir = Path(tempfile.mkdtemp(prefix="contact-grab-test-"))
        cls.video = cls.dir / "long.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30:duration=12",
                        "-c:v", "libx264", "-crf", "10", "-g", "90", "-pix_fmt", "yuv420p", str(cls.video)], check=True)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir)

    def grab(self, frame, lead):
        old, M.SEEK_LEAD_S = M.SEEK_LEAD_S, lead
        try:
            return M.source_contact({"source": str(self.video), "fps": 30, "contact_frame": frame, "crop": [320, 240, 0, 0]}, [320, 240])
        finally:
            M.SEEK_LEAD_S = old

    def test_a_seeked_grab_is_the_frame_a_grab_from_the_start_gives(self):
        for frame in (10, 29, 30, 31, 200, 301, 347):
            near, whole = self.grab(frame, 1.0), self.grab(frame, 1e9)
            self.assertTrue((near == whole).all(), f"frame {frame} differs after seeking")

    def test_neighbouring_frames_differ_so_the_test_can_tell_them_apart(self):
        self.assertFalse((self.grab(200, 1e9) == self.grab(201, 1e9)).all())

    def test_the_frames_around_contact_are_the_neighbours_in_order(self):
        frames = M.source_frames({"source": str(self.video), "fps": 30, "contact_frame": 200, "crop": [320, 240, 0, 0]}, [320, 240], 2)
        self.assertEqual(len(frames), 5)
        for k, frame in enumerate((198, 199, 200, 201, 202)):
            self.assertTrue((frames[k] == self.grab(frame, 1e9)).all(), f"frame {frame} is not in its place")

    def test_a_source_faster_than_the_clip_is_matched_within_half_an_output_frame(self):
        # Dec 10 2026: a 120 fps cell in a 30 fps clip matched its contact frame at 32 dB and the frame two after at 38.7 dB
        self.assertEqual(M.frames_within_one_output_frame({"fps": 119.88}, 30), 2)
        self.assertEqual(M.frames_within_one_output_frame({"fps": 240}, 30), 4)
        self.assertEqual(M.frames_within_one_output_frame({"fps": 30}, 30), 0)
        self.assertEqual(M.frames_within_one_output_frame({"fps": 29.97}, 30), 0)
        self.assertEqual(M.frames_within_one_output_frame({}, 30), 0)


if __name__ == "__main__":
    unittest.main()
