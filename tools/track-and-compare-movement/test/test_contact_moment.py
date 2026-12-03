"""contact_moment on made-up clips: a test pattern plus a short noise click at a known second (the hit), and one clip
with no audio. A hit within one frame of the click is found; a click far from the wrist peak is ignored; no audio and
a failing finder fall back to the wrist peak."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "do-work"))
import contact_moment as cm  # noqa: E402

MEDIA = os.environ.get("MEDIA_COMPOSITION_DIR") or os.path.join(HERE, "..", "..", "media-composition")
FPS = 30
CLICK_AT = 2.0


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


class ContactMoment(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="contact-moment-")
        pattern = ["-f", "lavfi", "-i", f"testsrc=size=160x120:rate={FPS}:duration=4"]
        cls.with_click = os.path.join(cls.dir, "click.mp4")
        # quiet bed of very low noise, one 40 ms loud burst at CLICK_AT
        audio = (f"anoisesrc=color=white:amplitude=0.002:duration=4:sample_rate=44100[n];sine=frequency=1800:duration=0.04:sample_rate=44100,volume=1,"
                 f"adelay={int(CLICK_AT * 1000)}|{int(CLICK_AT * 1000)},apad=whole_dur=4[b];[n][b]amix=inputs=2:duration=longest:normalize=0[a]")
        ffmpeg(*pattern, "-filter_complex", audio, "-map", "0:v", "-map", "[a]", "-t", "4",
               "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", cls.with_click)
        cls.silent = os.path.join(cls.dir, "silent.mp4")
        ffmpeg(*pattern, "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", cls.silent)

    def test_hit_found_within_one_frame_of_the_click(self):
        got = cm.contact(self.with_click, 0.5, 3.5, CLICK_AT - 0.1, MEDIA)
        self.assertEqual(got["source"], "hit", got)
        self.assertLessEqual(abs(got["time"] - CLICK_AT), 1 / FPS, got)
        self.assertIsNotNone(got["hit"])
        self.assertTrue(0.5 <= got["time"] <= 3.5)

    def test_the_recordings_audio_lag_is_taken_off_the_sound(self):
        got = cm.contact(self.with_click, 0.5, 3.5, CLICK_AT - 0.1, MEDIA, audio_lag_s=0.09)
        self.assertEqual(got["source"], "hit", got)
        self.assertLessEqual(abs(got["time"] - (CLICK_AT - 0.09)), 1.0 / FPS, got)
        self.assertLessEqual(abs(got["hit"]["time"] - CLICK_AT), 1.0 / FPS, got)

    def test_far_click_is_ignored(self):
        got = cm.contact(self.with_click, 0.5, 3.5, 0.8, MEDIA)
        self.assertEqual(got["source"], "wrist", got)
        self.assertEqual(got["time"], 0.8)
        self.assertIsNone(got["hit"])
        self.assertIn("tolerance", got["why"])

    def test_no_audio_falls_back_to_wrist(self):
        got = cm.contact(self.silent, 0.5, 3.5, 2.0, MEDIA)
        self.assertEqual(got["source"], "wrist", got)
        self.assertEqual(got["time"], 2.0)
        self.assertIn("no sharp sound", got["why"])

    def test_wrist_peak_outside_window_is_clamped(self):
        got = cm.contact(self.silent, 0.5, 3.5, 9.0, MEDIA)
        self.assertEqual(got["time"], 3.5)

    def test_missing_finder_is_refused_by_name(self):
        with self.assertRaises(FileNotFoundError):
            cm.contact(self.with_click, 0.5, 3.5, 2.0, self.dir)

    def test_cli_prints_one_result_line(self):
        ran = subprocess.run([sys.executable, os.path.join(HERE, "..", "do-work", "contact_moment.py"), "--clip", self.with_click,
                              "--t0", "0.5", "--t1", "3.5", "--wrist-peak", "1.95", "--media-composition", MEDIA],
                             capture_output=True, text=True, check=True)
        out = json.loads(ran.stdout.strip().splitlines()[-1])
        self.assertEqual(out["result"]["source"], "hit")

    def test_cli_error_line(self):
        ran = subprocess.run([sys.executable, os.path.join(HERE, "..", "do-work", "contact_moment.py"), "--clip", self.silent,
                              "--t0", "3", "--t1", "1", "--wrist-peak", "2", "--media-composition", MEDIA],
                             capture_output=True, text=True)
        self.assertEqual(ran.returncode, 1)
        self.assertIn("error", json.loads(ran.stdout.strip().splitlines()[-1]))



class MotionMatters(unittest.TestCase):
    """With the sound kept apart, the pictures are read only where motion could change the contact."""

    def m(self, t, sound):
        return {"time": t, "sound": sound, "strength": 0.75 * sound, "motion": None}

    def test_one_clear_hit_needs_no_pictures(self):
        self.assertFalse(cm.motion_matters([self.m(1.30, 1.0), self.m(1.42, 0.6)], 1.0, 2.0, 1.35, 0.25))

    def test_a_close_rival_near_the_wrist_reads_the_pictures(self):
        self.assertTrue(cm.motion_matters([self.m(1.30, 1.0), self.m(1.42, 0.8)], 1.0, 2.0, 1.35, 0.25))

    def test_a_loud_sound_far_from_the_wrist_does_not_count(self):
        self.assertFalse(cm.motion_matters([self.m(1.30, 0.5), self.m(1.90, 1.0)], 1.0, 2.0, 1.35, 0.25))

    def test_more_candidates_than_the_finder_keeps_reads_the_pictures(self):
        many = [self.m(1.0 + i * 0.01, 0.1) for i in range(cm.COUNT + 1)]
        self.assertTrue(cm.motion_matters(many, 1.0, 2.0, 1.35, 0.25))

class SoundMargin(unittest.TestCase):
    """A tie the loudest sound leads clearly is decided by it; only a close tie reads pictures, from the copy for ties."""

    def m(self, t, sound):
        return {"time": t, "sound": sound, "strength": 0.75 * sound, "motion": None}

    def run_contact(self, moments_sound, margin_least, picture_clip=None):
        reads = []

        def between(clip, t0, t1, finder, *, sound=None, motion=True, count=cm.COUNT, duration=None):
            reads.append((clip, motion))
            if motion:
                return [dict(x, motion=1.0 if x["time"] == 1.42 else 0.0,
                             strength=x["sound"] * (0.75 + 0.25 * (1.0 if x["time"] == 1.42 else 0.0))) for x in moments_sound]
            return moments_sound
        saved = (cm.moments_between, cm.finder_path)
        cm.moments_between, cm.finder_path = between, (lambda d: "finder.mjs")
        try:
            got = cm.contact("v.mp4", 1.0, 2.0, 1.35, "media", 0.25, 0.0, sound="s.flac", duration=3.0,
                             sound_margin_least=margin_least, picture_clip=picture_clip)
        finally:
            cm.moments_between, cm.finder_path = saved
        return got, reads

    def test_the_margin_is_the_loudest_lead_over_the_next(self):
        self.assertAlmostEqual(cm.sound_margin([self.m(1.30, 1.0), self.m(1.42, 0.8)], 1.0, 2.0, 1.35, 0.25), 0.2)
        self.assertEqual(cm.sound_margin([self.m(1.30, 1.0)], 1.0, 2.0, 1.35, 0.25), 1.0)

    def test_a_clear_tie_takes_the_loudest_and_reads_no_pictures(self):
        got, reads = self.run_contact([self.m(1.30, 1.0), self.m(1.42, 0.8)], 0.08)
        self.assertEqual((got["hit"]["time"], [r[1] for r in reads]), (1.30, [False]))

    def test_a_close_tie_reads_pictures_from_the_copy(self):
        got, reads = self.run_contact([self.m(1.30, 1.0), self.m(1.42, 0.97)], 0.08, picture_clip="v.mp4?for=ties")
        self.assertEqual(reads, [("v.mp4", False), ("v.mp4?for=ties", True)])
        self.assertEqual(got["hit"]["time"], 1.42)                     # the pictures moved it

    def test_no_margin_set_reads_pictures_for_every_tie_as_before(self):
        got, reads = self.run_contact([self.m(1.30, 1.0), self.m(1.42, 0.8)], None)
        self.assertEqual([r for r in reads if r[1]], [("v.mp4", True)])


if __name__ == "__main__":
    unittest.main()
