"""read-data/grade_rules.py choose_repair: a repair that changes a word is never used; a gentler one or the original is."""
import os, sys, unittest
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'read-data'))
import grade_rules  # noqa: E402

T = {"snr_db_min": 32, "snr_db_hard_min": 26, "hum_prominence_db_max": 15, "hum_applies_when_snr_below": 36,
     "room_tail_min_samples": 3, "room_tail_db_max": -10, "rumble_share_max": 0.5,
     "rumble_applies_when_noise_floor_above_dbfs": -50, "clip_fraction_max": 0.001, "true_peak_db_max": -1,
     "lufs_min": -28, "lufs_max": -9}


def m(snr):
    return {"snr_db": snr, "noise_floor_dbfs": -60, "hum_prominence_db": 0, "hum_hz": 60, "tail_samples": 0, "room_tail_db": -30,
            "lf_noise_share": 0.1, "clip_fraction": 0, "true_peak_db": -2, "lufs": -18}


def c(snr, vs_original, vs_transcript):
    return {"measure": m(snr), "vs_original": vs_original, "vs_transcript": vs_transcript}


class ChooseRepair(unittest.TestCase):
    def test_the_cleanest_repair_that_keeps_every_word_is_used(self):
        name, grade, reasons, why = grade_rules.choose_repair(
            {"afftdn": c(40, 0, 2), "afftdn-soft": c(36, 0, 0), "original": c(31, 0, 0)}, T)
        self.assertEqual((name, grade, reasons, why), ("afftdn", "remaster", [], None))

    def test_a_repair_that_changes_a_word_gives_way_to_a_gentler_one(self):
        name, grade, _, why = grade_rules.choose_repair(
            {"afftdn": c(40, 1, 1), "afftdn-soft": c(35, 0, 0), "original": c(31, 0, 0)}, T)
        self.assertEqual((name, grade, why), ("afftdn-soft", "remaster", None))

    def test_when_every_repair_changes_a_word_the_original_is_kept_not_cloned(self):
        name, grade, reasons, why = grade_rules.choose_repair(
            {"afftdn": c(40, 1, 1), "afftdn-soft": c(35, 1, 2), "original": c(31.1, 1, 1)}, T)
        self.assertEqual((name, grade), ("original", "remaster"))
        self.assertIn("original recording is kept", why)
        self.assertTrue(any(r.startswith("noise") for r in reasons))

    def test_clone_only_when_the_chosen_sound_still_has_a_fault_a_repair_cannot_fix(self):
        name, grade, _, _ = grade_rules.choose_repair({"afftdn": c(25, 0, 0), "original": c(20, 0, 0)}, T)
        self.assertEqual((name, grade), ("afftdn", "clone"))


if __name__ == '__main__':
    unittest.main()
