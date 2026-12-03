"""grade_rules with the settings' background: the background is graded by its quality score (BAK), a repair under the
overall line is cloned, SNR is only reported; without background the SNR lines grade as before."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'read-data'))
import grade_rules  # noqa: E402

T = {"snr_db_min": 32, "snr_db_hard_min": 26, "hum_prominence_db_max": 12, "hum_applies_when_snr_below": 36,
     "room_tail_min_samples": 3, "room_tail_db_max": -10, "rumble_share_max": 0.5, "rumble_applies_when_noise_floor_above_dbfs": -50,
     "clip_fraction_max": 0.001, "true_peak_db_max": -0.5, "lufs_min": -28, "lufs_max": -9}
BG = {**T, "background": {"score": "dnsmos-p835", "bak_min": 4.0, "ovrl_hard_min": 2.5}}


def m(snr, bak=None, ovrl=None):
    out = {"snr_db": snr, "noise_floor_dbfs": -60, "hum_prominence_db": 0, "hum_hz": 60, "tail_samples": 0, "room_tail_db": None,
           "lf_noise_share": 0.1, "clip_fraction": 0, "true_peak_db": -3, "lufs": -20}
    if bak is not None:
        out["dnsmos"] = {"sig": 3.5, "bak": bak, "ovrl": ovrl}
    return out


class BackgroundGate(unittest.TestCase):
    def test_a_high_snr_with_a_noticeable_background_is_repaired(self):
        grade, reasons = grade_rules.grade_raw(m(55, bak=3.7, ovrl=2.7), BG)
        self.assertEqual(grade, "remaster")
        self.assertIn("background score 3.7", reasons[0])

    def test_a_low_snr_with_a_quiet_background_is_good(self):
        self.assertEqual(grade_rules.grade_raw(m(20, bak=4.2, ovrl=3.4), BG), ("good", []))

    def test_a_repair_under_the_overall_line_is_cloned(self):
        self.assertEqual(grade_rules.grade_after_remaster(m(40, bak=3.0, ovrl=2.4), BG)[0], "clone")
        self.assertEqual(grade_rules.grade_after_remaster(m(20, bak=3.0, ovrl=2.6), BG)[0], "remaster")

    def test_without_background_the_snr_lines_grade(self):
        self.assertEqual(grade_rules.grade_raw(m(30), T)[0], "remaster")
        self.assertEqual(grade_rules.grade_after_remaster(m(25), T)[0], "clone")

    def test_a_measure_without_a_score_is_refused_when_the_settings_grade_by_it(self):
        with self.assertRaises(ValueError):
            grade_rules.grade_raw(m(40), BG)

    def test_the_repair_with_the_higher_overall_score_wins_among_equals(self):
        cands = {"a": {"measure": m(30, bak=4.1, ovrl=3.0), "vs_original": 0, "vs_transcript": 0},
                 "b": {"measure": m(35, bak=4.1, ovrl=3.2), "vs_original": 0, "vs_transcript": 0}}
        self.assertEqual(grade_rules.choose_repair(cands, BG)[0], "b")


if __name__ == '__main__':
    unittest.main()
