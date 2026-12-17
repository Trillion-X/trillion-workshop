"""read-data/coach.json: each live channel names what it measures and which way each direction should move the student, so the
cue the local model writes for a direction points the right way (Dec 17 2026: the approach cue for a student who ran in farther
than the reference said "Keep moving forward as you hit the ball")."""
import json
import unittest
from pathlib import Path

SETTINGS = json.loads((Path(__file__).resolve().parents[1] / "read-data" / "coach.json").read_text())


class CoachSettings(unittest.TestCase):
    def test_every_channel_names_its_part_and_what_larger_means(self):
        for channel in SETTINGS["channels"]:
            with self.subTest(channel=channel["name"]):
                for key in ("name", "op", "args", "tol", "label", "phase", "measures"):
                    self.assertIn(key, channel)
                self.assertIn("larger", channel["measures"])

    def test_the_approach_channel_says_what_to_do_for_each_direction(self):
        approach = next(c for c in SETTINGS["channels"] if c["name"] == "approach")["measures"]
        self.assertRegex(approach, r"larger means .*rushed in farther.*ease the run")
        self.assertRegex(approach, r"smaller means .*arrived short.*run through the ball")

    def test_the_words_ask_has_a_direction_for_more_less_and_match(self):
        self.assertEqual(set(SETTINGS["words"]["directions"]), {"more", "less", "match"})
        self.assertIn("{measures}", SETTINGS["words"]["ask"])


if __name__ == "__main__":
    unittest.main()
