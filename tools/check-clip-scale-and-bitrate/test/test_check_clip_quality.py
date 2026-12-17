"""Tests of do-work/check_clip_quality.py on made-up geometry rows."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import check_clip_quality as C  # noqa: E402

RULE = {'max_scale': 1.25, 'min_source_mbps_1080p': 4}


def clip(id, scale=0.5, mbps=50.0, w=3840, h=2160, zoom=1.0):
    return {'id': id, 'source': '1f:' + 'ab' * 32, 'source_width': w, 'source_height': h, 'source_mbps': mbps, 'scale': scale, 'zoom': zoom,
            'effective_scale': round(scale * zoom, 4), 'output': {'x': 0, 'y': 0, 'w': 1920.0, 'h': 1080.0}}


class Check(unittest.TestCase):
    def test_good_clips_pass_and_the_worst_scale_is_named(self):
        out = C.check({'clips': [clip('00'), clip('01', scale=1.25, w=1920, h=1080, mbps=4.0)]}, RULE)
        self.assertEqual((out['verdict'], out['clips'], out['failed']), ('pass', 2, []))
        self.assertEqual(out['worst_scale'], {'clip': '01', 'effective_scale': 1.25})

    def test_a_clip_over_1_25_fails_naming_the_clip_and_its_numbers(self):
        out = C.check({'clips': [clip('00'), clip('07', scale=1.3, w=1480, h=832, mbps=9)]}, RULE)
        self.assertEqual([f['clip'] for f in out['failed']], ['07'])
        self.assertIn('clip 07 is enlarged 1.3x (at most 1.25x)', out['failed'][0]['reasons'][0])
        self.assertIn('1480x832', out['failed'][0]['reasons'][0])

    def test_ken_burns_counts_toward_the_cap(self):
        out = C.check({'clips': [clip('00', scale=1.2, zoom=1.04, w=1920, h=1080)]}, RULE)
        self.assertEqual(out['verdict'], 'pass', '1.2 x 1.04 = 1.248, under the cap')
        out = C.check({'clips': [clip('00', scale=1.2, zoom=1.08, w=1920, h=1080)]}, RULE)
        self.assertEqual(out['verdict'], 'fail')

    def test_the_bitrate_floor_grows_with_the_sources_pixels(self):
        out = C.check({'clips': [clip('a', w=1920, h=1080, mbps=3.9), clip('b', w=3840, h=2160, mbps=15.9), clip('c', w=3840, h=2160, mbps=16.0)]}, RULE)
        self.assertEqual([(f['clip'], f['floor_mbps']) for f in out['failed']], [('a', 4.0), ('b', 16.0)])
        self.assertIn('at least 16 Mbps for 3840x2160', out['failed'][1]['reasons'][0])

    def test_an_unknown_bitrate_fails_by_name(self):
        out = C.check({'clips': [clip('z', mbps=None)]}, RULE)
        self.assertEqual(out['verdict'], 'fail')
        self.assertIn('bit rate of its source is not known', out['failed'][0]['reasons'][0])

    def test_a_clip_can_fail_both_ways(self):
        out = C.check({'clips': [clip('q', scale=2.0, w=960, h=540, mbps=0.5)]}, RULE)
        self.assertEqual(len(out['failed'][0]['reasons']), 2)

    def test_a_failed_clip_names_the_seconds_of_the_cut_it_fills(self):
        placed = dict(clip('hook', scale=2.6667), at=0, secs=2.3)
        later = dict(clip('later', scale=2.0), at=9.8667, secs=0.8333)
        unplaced = clip('unplaced', scale=2.0)
        out = C.check({'clips': [placed, later, unplaced, dict(clip('fine'), at=3, secs=1)]}, RULE)
        self.assertEqual([(f['clip'], f.get('start_s'), f.get('end_s')) for f in out['failed']],
                         [('hook', 0, 2.3), ('later', 9.867, 10.7), ('unplaced', None, None)])
        self.assertEqual(C.seconds_of(dict(clip('x'), at=-1, secs=2)), {})
        self.assertEqual(C.seconds_of(dict(clip('x'), at=1, secs=0)), {})
        self.assertEqual(C.seconds_of(dict(clip('x'), at=True, secs=2)), {})

    def test_the_rule_is_required(self):
        with self.assertRaises(ValueError):
            C.check({'clips': []}, {'max_scale': 1.25})

    def test_with_no_cap_only_the_bitrate_floor_is_held(self):
        # a format whose row judges a crop by measured detail (detail_measure.measured_instead_for): the Dec 4 inside-out short's
        # 2.6667x clip of a 96.8 Mbps 4K source passes here, and the 3.9 Mbps 1080p clip still fails its floor
        out = C.check({'clips': [clip('hook', scale=2.6667, mbps=96.776), clip('slow', scale=2.0, mbps=3.9, w=1920, h=1080)]},
                      {'min_source_mbps_1080p': 4})
        self.assertEqual([f['clip'] for f in out['failed']], ['slow'])
        self.assertEqual(len(out['failed'][0]['reasons']), 1)
        self.assertNotIn('enlarged', out['failed'][0]['reasons'][0])
        self.assertEqual(out['worst_scale'], {'clip': 'hook', 'effective_scale': 2.6667})
        self.assertIsNone(out['max_scale'])

    def test_a_cap_that_is_not_a_number_is_refused(self):
        for cap in (None, '1.25', True):
            with self.assertRaises(ValueError):
                C.check({'clips': []}, {'max_scale': cap, 'min_source_mbps_1080p': 4})

    def test_the_cap_held_is_named(self):
        self.assertEqual(C.check({'clips': [clip('00')]}, RULE)['max_scale'], 1.25)


if __name__ == '__main__':
    unittest.main()
