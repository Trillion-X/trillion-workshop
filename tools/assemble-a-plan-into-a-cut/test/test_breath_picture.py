"""Breath holds keep the shot actually shown, including a voiced line's last over and a kept upscale.

The detector and kept-fact store use made-up data. Framing and the shot reference are the production code.
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / 'do-work'), str(HERE.parent / 'read-data')]

import cut
import framing


class Plan:
    slug = 'breath-picture'
    req = {}

    @staticmethod
    def look_fields(clip):
        return {'grade': 'eq=contrast=1.1'}


FRAME = {'width': 1080, 'height': 1920, 'fps': [30, 1]}
READER = {'model': 'fixture.pt', 'subject_class': 0, 'implement_class': 38,
          'imgsz': 960, 'conf': 0.2, 'near_px': 400, 'sample_fps': 6}
RULE = {'layouts': [{'name': 'fill', 'aspect': 9 / 16, 'sizing': 'full-height'},
                    {'name': 'native', 'sizing': 'at-zoom', 'zoom': 1.0}],
        'max_zoom': 2.0, 'margin': 0.0, 'edge_margin': 0.04}


def pictures(work, split=False):
    # The spoken opening has its own picture, but no recorded-span entry. A later span from that same recording has a
    # different crop and colour measurement. The breath must not borrow the later span merely because it is nearest.
    over = ({'clip': 'a', 'from': 0.3, 'to': 1.3, 'then': [{'clip': 'a', 'from': 7.4, 'to': 9.4}]}
            if split else {'clip': 'a', 'from': 0.3, 'to': 3.3})
    segs = [{'kind': 'ask', 'text': 'A made-up line.', 'over': over},
            {'kind': 'reply', 'clip': 'a', 'from': 12.0, 'to': 14.0}]
    lay = {'segs': segs, 'piece': ['voiced_line', 'clip'], 'is_clip': [False, True],
           'srcs': {'a': 'fixture.mp4'}, 'sound_only': set(), 'edge': {1: (0, 0, 0, 0)},
           'frames': {0: 90, 1: 60}, 'over': {0: over}, 'pause': {1: 6}}
    rules = cut.rules_of({'rules': {'frame': FRAME}})
    clips, transitions, holds, stills = cut.pictures(Plan(), lay, None, work, rules)
    return framing.with_fit(clips, rules), transitions


class BreathPicture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)

    def test_a_breath_after_a_voiced_over_keeps_that_exact_shot(self):
        clips, _ = pictures(self.work)
        before, hold, later = clips
        self.assertEqual(hold['shot_match'], {'like': before['id']})
        self.assertNotEqual(hold['shot_match']['like'], later['id'])
        self.assertEqual((hold['source'], hold['grade']), (before['source'], before['grade']))
        self.assertAlmostEqual(hold['still']['at'], before['out'] - 1 / 30, places=3)
        self.assertEqual(hold['frames'], 6)
        self.assertEqual(sum(c['frames'] for c in clips), 156)

    def test_a_breath_after_several_over_parts_keeps_the_last_actual_part(self):
        clips, _ = pictures(self.work, split=True)
        self.assertEqual([c['id'] for c in clips], ['00', '00b', '01p', '01'])
        self.assertEqual(clips[2]['shot_match'], {'like': '00b'})
        self.assertAlmostEqual(clips[2]['still']['at'], clips[1]['out'] - 1 / 30, places=3)

    def test_a_wide_opening_keeps_its_whole_picture_during_the_breath(self):
        clips, _ = pictures(self.work)

        def measure(reader, source, windows, folder):
            return {part: [{'t': k / 6, 'box': box, 'subject': box} for k in range(12)]
                    for part, (a, b) in windows.items()
                    for box in ([[1, 3, 1910, 1078]] if a < 1 else [[800, 360, 1200, 770]])}

        with patch.object(framing, 'MEASURE', measure):
            out, decisions, _ = framing.frame_clips(Plan(), clips, {}, {'movement_reader': READER},
                {'framing': RULE, 'frame': FRAME, 'encode': {'scaler': 'lanczos'}}, self.work,
                probe=lambda _: {'width': 1920, 'height': 1080})
        before, hold, later = out
        self.assertNotIn('crop_rect', before)
        self.assertNotIn('crop_rect', hold, 'a later narrow shot must not clip this hold')
        self.assertIn('crop_rect', later, 'the fixture must distinguish the two shots')
        self.assertEqual(hold['reframe'], before['reframe'])
        self.assertEqual(decisions[1]['like'], before['id'])

    def test_the_breath_uses_the_kept_upscale_and_its_relative_last_frame(self):
        clips, _ = pictures(self.work, split=True)
        made = {'identity': '1f:fixture-upscale', 'name': '/fixtures/upscaled.mp4', 'seconds': 2.0,
                'samples': [{'hf_share': 0.01, 'blockiness': 1.0, 'brisque': 10.0,
                             'invented_share': 0.0, 'invented_tile_px': 0}] * 3}
        original_kept = framing.Kept

        class Facts(original_kept):
            def __init__(self, facts, fact, settings, identities):
                self.fact, self.settings, self.new = fact, settings, []

            def get(self, identity, part):
                return made if self.fact == framing.UPSCALED and part.startswith('7.400+') else None

            def put(self, *args):
                pass

            def keep(self):
                return 0

        def measure(reader, source, windows, folder):
            box = [800, 360, 1200, 770]
            return {part: [{'t': k / 6, 'box': box, 'subject': box} for k in range(12)] for part in windows}

        def judge(clip, candidate, *args):
            # The last over part needs its already-kept upscale; the other shots pass directly.
            passed = clip['id'] != '00b'
            return passed, 0.0, {'tries': [{'why': 'fixture detail floor'}], 'samples': []}

        rule = {**RULE, 'detail': {'floor': 0.005, 'upscale': {'model': {'identity': '1f:model', 'name': 'x2.pth'},
                    'scale': 2, 'dtype': 'float16', 'invented_share_max': 0.004, 'invented_tile_max_px': 110,
                    'encode': ['-c:v', 'libx264', '-crf', '12']}}}
        with patch.object(framing, 'MEASURE', measure), patch.object(framing, 'Kept', Facts), \
                patch.object(framing, 'judge_detail', judge), \
                patch.object(framing, 'URLS', lambda req, ids: {i: 'fixture-upscaled.mp4' for i in ids}):
            out, decisions, _ = framing.frame_clips(Plan(), clips, {'fixture.mp4': '1f:recording'},
                {'movement_reader': READER}, {'framing': rule, 'frame': FRAME, 'encode': {'scaler': 'lanczos'}},
                self.work, probe=lambda _: {'width': 1920, 'height': 1080})
        before, hold = out[1:3]
        self.assertEqual(before['source'], 'fixture-upscaled.mp4', 'the fixture must adopt the kept quality result')
        self.assertEqual(hold['source'], before['source'])
        self.assertAlmostEqual(hold['still']['at'], before['out'] - 1 / 30, places=3)
        self.assertNotIn('in', hold)
        self.assertNotIn('out', hold)
        self.assertEqual(hold['reframe'], before['reframe'])
        self.assertEqual(hold['shot_match'], {'like': before['id']})
        self.assertEqual(sum(c['frames'] for c in out), 156)


if __name__ == '__main__':
    unittest.main()
