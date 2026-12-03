"""picture_detail.invented: an upscaler's strong edges with no lanczos edge near them are counted, so a model that makes up text
or a limb fails the rule while one that only sharpens what was recorded passes. Made-up pictures, no model, no Files."""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'do-work'))
import picture_detail  # noqa: E402

RULE = {'floor': 0.0, 'invented_share_max': 0.004, 'invented_tile_max_px': 110}


def scene():
    """a grey picture with a few soft-edged shapes (what lanczos draws) and the same shapes with hard edges (an upscaler's)"""
    y, x = np.mgrid[0:512, 0:384]
    soft = np.full((512, 384), 90.0)
    hard = soft.copy()
    for cx, cy, r in ((100, 120, 40), (260, 300, 60), (180, 430, 30)):
        d = np.hypot(x - cx, y - cy) - r
        soft += 80 * np.clip(0.5 - d / 6, 0, 1)
        hard += 80 * np.clip(0.5 - d / 1.5, 0, 1)
    return soft, hard


class InventedEdges(unittest.TestCase):
    def test_lanczos_against_itself_invents_nothing(self):
        soft, _ = scene()
        self.assertEqual(picture_detail.invented(soft, soft), {'invented_share': 0.0, 'invented_tile_px': 0})

    def test_sharpening_recorded_edges_passes(self):
        soft, hard = scene()
        got = picture_detail.invented(hard, soft)
        self.assertLessEqual(got['invented_share'], 0.004)
        self.assertTrue(picture_detail.judged([{'hf_share': 0.01, 'blockiness': 1.0, **got}], RULE)[0])

    def test_made_up_text_or_a_limb_fails_by_name(self):
        soft, hard = scene()
        faked = hard.copy()
        faked[200:206, 40:140] = 250          # a stroke of made-up text
        faked[60:200, 300:306] = 20           # a made-up limb
        got = picture_detail.invented(faked, soft)
        self.assertGreater(got['invented_tile_px'], 110)
        ok, why = picture_detail.judged([{'hf_share': 0.01, 'blockiness': 1.0, **got}], RULE)
        self.assertFalse(ok)
        self.assertIn('invented edges', why)

    def test_pictures_of_other_sizes_are_refused(self):
        soft, _ = scene()
        with self.assertRaises(ValueError):
            picture_detail.invented(soft, soft[:256])


if __name__ == '__main__':
    unittest.main()
