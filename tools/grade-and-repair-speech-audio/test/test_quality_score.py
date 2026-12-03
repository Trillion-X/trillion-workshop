"""quality_score.py calibrate: each SNR threshold is the cut that agrees most with the word-free quality score's bands."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import quality_score  # noqa: E402


class Calibrate(unittest.TestCase):
    def test_the_cut_that_agrees_most_is_the_midpoint_and_ties_go_low(self):
        self.assertEqual(quality_score.best_cut([(20, True), (25, True), (35, False), (40, False)]), (30.0, 4, 4))
        self.assertEqual(quality_score.best_cut([(20, True), (30, False), (31, True), (40, False)])[1:], (3, 4))

    def test_calibrate_reads_bak_for_the_minimum_and_ovrl_for_the_hard_floor(self):
        spans = {'a': {'raw_snr_db': 20, 'raw': {'bak': 3.0}, 'repaired_snr_db': 22, 'repaired': {'ovrl': 2.0}},
                 'b': {'raw_snr_db': 40, 'raw': {'bak': 4.3}},
                 'c': {'raw_snr_db': 28, 'raw': {'bak': 3.5}, 'repaired_snr_db': 33, 'repaired': {'ovrl': 3.1}}}
        out = quality_score.calibrate({'spans': spans}, {'needs_repair_bak': 4.0, 'unusable_ovrl': 2.5})
        self.assertEqual((out['snr_db_min'], out['snr_db_min_agrees']), (34.0, '3 of 3'))
        self.assertEqual((out['snr_db_hard_min'], out['snr_db_hard_min_agrees']), (27.5, '2 of 2'))


if __name__ == '__main__':
    unittest.main()
