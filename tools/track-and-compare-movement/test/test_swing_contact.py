"""swing_contact.py on made-up pose tracks whose fastest-hands frame is known: a standing skeleton whose racket hand is
still, swings back, then whips through one planned frame and slows. The reading needs no pose model; the command's
refusals are checked with ffmpeg when it is on the path."""
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

DO_WORK = Path(__file__).resolve().parent.parent / "do-work"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


sc = load("swing_contact_under_test", DO_WORK / "swing_contact.py")


def body(wrist_x, wrist_y=300.0, conf=0.9, scale=1.0):
    """17 joints of a person 400 px tall (y 100..500) standing at x 500, the right wrist at (wrist_x, wrist_y)."""
    kp = [[500.0, 100.0 + 25.0 * j, 0.9] for j in range(17)]
    kp[0] = [500.0, 100.0, 0.9]
    kp[15], kp[16] = [480.0, 100.0 + 400.0 * scale, 0.9], [520.0, 100.0 + 400.0 * scale, 0.9]
    kp[11], kp[12] = [480.0, 330.0, 0.9], [520.0, 330.0, 0.9]
    kp[9] = [480.0, 300.0, 0.9]
    kp[10] = [wrist_x, wrist_y, conf]
    return kp


def swing(contact, frames=60, skip=(), glitch=None, lost=None):
    """The racket hand rests at x 520, goes back to x 300 by contact-8, then moves 160 px into the contact frame (0.4 body
    heights) and 60 px a frame after it. `skip` leaves frames without the person; `glitch` puts one impossible jump there."""
    xs = []
    for i in range(frames):
        if i < contact - 16:
            x = 520.0
        elif i < contact - 8:
            x = 520.0 - (i - (contact - 16)) * 27.5
        elif i < contact:
            x = 300.0 + (i - (contact - 8)) * 10.0
        elif i == contact:
            x = 540.0
        else:
            x = min(540.0 + (i - contact) * 60.0, 900.0)
        xs.append(x)
    out = []
    for i, x in enumerate(xs):
        if i in skip:
            continue
        kp = body(x)
        if glitch is not None and i == glitch:
            kp[10] = [x + 900.0, 300.0, 0.9]
        if lost is not None and i == lost:
            kp = [[500.0, 300.0 + j, 0.9] for j in range(17)]
        out.append({"t": round(i / 30, 4), "i": i, "kp": kp})
    return {"schema": "pose.keypoints.v1", "engine": {"name": "made-up"}, "video": {"fps": 30, "frames": frames},
            "persons": [{"id": 1, "frames": out}]}


class ContactOfTrack(unittest.TestCase):
    def test_the_fastest_hands_frame_is_the_contact(self):
        for contact in (20, 33, 47):
            found = sc.contact_of_track(swing(contact))
            self.assertEqual(found["index"], contact)
            self.assertGreaterEqual(found["peak_speed"], 0.33)

    def test_no_speed_is_read_across_a_frame_without_the_person(self):
        # without frame 25 the step 24 -> 26 would read as one frame's move; it is not read, the real contact still wins
        self.assertEqual(sc.contact_of_track(swing(30, skip={25}))["index"], 30)
        # with the contact frame itself missing no frame pair crosses it, and the slower steps left are no swing: refused, never guessed
        with self.assertRaises(sc.NoSwing):
            sc.contact_of_track(swing(30, skip={30}))

    def test_a_jump_faster_than_a_wrist_can_move_is_not_the_contact(self):
        self.assertEqual(sc.contact_of_track(swing(30, glitch=10))["index"], 30)

    def test_a_lost_body_is_not_read(self):
        self.assertEqual(sc.contact_of_track(swing(30, lost=12))["index"], 30)

    def test_a_still_person_has_no_contact(self):
        still = {"video": {"fps": 30, "frames": 30}, "persons": [{"id": 1, "frames": [{"t": i / 30, "i": i, "kp": body(520.0)} for i in range(30)]}]}
        with self.assertRaises(sc.NoSwing) as e:
            sc.contact_of_track(still)
        self.assertIn("no swing", str(e.exception))

    def test_a_hand_that_never_crosses_the_hips_is_no_swing(self):
        with self.assertRaises(sc.NoSwing) as e:
            sc.contact_of_track(swing(30), min_arc=5.0)
        self.assertIn("sweep", str(e.exception))

    def test_no_person_is_refused(self):
        with self.assertRaises(sc.NoSwing):
            sc.contact_of_track({"video": {"fps": 30, "frames": 10}, "persons": []})

    def test_the_first_frame_of_a_stretch(self):
        self.assertAlmostEqual(sc.first_frame_s(1.0, 30), 1.0)
        self.assertAlmostEqual(sc.first_frame_s(1.01, 30), 31 / 30)
        self.assertAlmostEqual(sc.first_frame_s(26.5, 30000 / 1001), 795 / (30000 / 1001))


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg is not on the path")
class Command(unittest.TestCase):
    def run_it(self, *args):
        ran = subprocess.run([sys.executable, str(DO_WORK / "swing_contact.py"), *args], capture_output=True, text=True)
        return ran.returncode, json.loads(ran.stdout.strip().splitlines()[-1])

    def test_a_missing_video_is_refused(self):
        code, answer = self.run_it("--video", "/nonexistent/clip.mp4", "--checkpoint", "/nonexistent/pose.pt")
        self.assertEqual(code, 2)
        self.assertIn("not a file", answer["error"])

    def test_a_backward_stretch_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            clip = Path(d) / "c.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=64x64:r=30:d=1", str(clip)], check=True)
            code, answer = self.run_it("--video", str(clip), "--checkpoint", "/nonexistent/pose.pt", "--from", "0.8", "--to", "0.2")
        self.assertEqual(code, 2)
        self.assertIn("must end after it starts", answer["error"])


if __name__ == "__main__":
    unittest.main()
