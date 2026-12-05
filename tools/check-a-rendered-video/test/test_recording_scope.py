"""The bars check reads real recording-scope cutter evidence without changing its scope."""
import copy
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
TOOLS = HERE.parents[1]
sys.path[:0] = [str(HERE.parent / 'do-work'), str(TOOLS / 'assemble-a-plan-into-a-cut/test'),
                str(TOOLS / 'assemble-a-plan-into-a-cut/do-work'), str(TOOLS / 'assemble-a-plan-into-a-cut/read-data')]
import measure_a_cut
import framing
import clip_geometry
import test_recording_framing as fixtures
from test_framing import FRAME, SIZES, clip


class RecordingScopeCheck(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.RecordingFraming()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.clips = [clip('00', 'hd', 10, 12), clip('01', 'hd', 20, 22)]
        self.timeline = [{'seg': 0, 'start': 0, 'dur': 2}, {'seg': 1, 'start': 2, 'dur': 2}]

    def evidence(self, rule=None, show_original_bars=False):
        out, _, _ = self.fixture.run_it(self.clips, rule, {'hd': '1f:recording'})
        geometry = {'frame': FRAME, 'clips': [clip_geometry.row(c, SIZES[c['source']], FRAME)
                                             for c in (self.clips if show_original_bars else out)]}
        decisions = json.loads((self.fixture.work / 'framing.json').read_text())
        return geometry, decisions

    def test_a_wide_span_prevents_a_bar_complaint_for_every_span_of_that_recording(self):
        self.fixture.boxes[('hd', 10)] = [[1, 3, 1910, 1078]] * 12
        geometry, decisions = self.evidence()
        value, detail = measure_a_cut.bars_where_fill_fits(geometry, decisions, self.timeline)
        self.assertEqual(value, 0)
        self.assertEqual(detail['scope'], 'recording')

    def test_a_span_without_movement_evidence_cannot_make_another_span_crop_independently(self):
        self.fixture.boxes[('hd', 20)] = []
        geometry, decisions = self.evidence()
        self.assertTrue(any(c.get('window') and c.get('out_of_view_frames') == 0 and c['fits'] is False
                            for c in decisions['clips'][0]['candidates']), 'the fixture exposes the former fits-flag gap')
        self.assertEqual(measure_a_cut.bars_where_fill_fits(geometry, decisions, self.timeline)[0], 0)

    def test_a_real_common_crop_that_passes_all_quality_still_counts_against_full_bars(self):
        def good(source, chain, times, boxes, frame, band, perceptual=False):
            return [{'hf_share': .01, 'blockiness': 1.0, 'laplacian_var': 1.0} for _ in times]
        with patch.object(framing, 'DETAIL', good):
            geometry, decisions = self.evidence(self.fixture.detail_rule(), show_original_bars=True)
        self.assertTrue(decisions['clips'][0]['candidates'][0]['detail']['tries'][0]['passes'])
        value, detail = measure_a_cut.bars_where_fill_fits(geometry, decisions, self.timeline)
        self.assertEqual(value, 2, 'declaring recording scope must not simply disable the fill check')
        self.assertEqual([row['id'] for row in detail['clips']], ['00', '01'])

    def test_quality_that_fails_one_span_keeps_the_same_full_fit_without_a_false_bar_complaint(self):
        rule = self.fixture.detail_rule()
        rule['layouts'] = rule['layouts'][:1]
        def detail(source, chain, times, boxes, frame, band, perceptual=False):
            return [{'hf_share': .01 if times[0] < 20 else .001, 'blockiness': 1.0, 'laplacian_var': 1.0} for _ in times]
        with patch.object(framing, 'DETAIL', detail):
            geometry, decisions = self.evidence(rule)
        trials = decisions['clips'][0]['candidates'][0]['detail']
        self.assertTrue(trials['by_clip']['00']['tries'][0]['passes'])
        self.assertFalse(trials['tries'][0]['passes'])
        self.assertEqual(measure_a_cut.bars_where_fill_fits(geometry, decisions, self.timeline)[0], 0)

    def test_per_window_candidate_geometry_cannot_be_presented_as_a_recording_choice(self):
        geometry, decisions = self.evidence()
        changed = copy.deepcopy(decisions)
        changed['clips'][1]['candidates'][0]['window'][0] += 100
        with self.assertRaisesRegex(measure_a_cut.Refused, 'same constant candidate'):
            measure_a_cut.bars_where_fill_fits(geometry, changed, self.timeline)

    def test_a_missing_quality_span_cannot_pass_the_group_summary(self):
        def good(source, chain, times, boxes, frame, band, perceptual=False):
            return [{'hf_share': .01, 'blockiness': 1.0, 'laplacian_var': 1.0} for _ in times]
        with patch.object(framing, 'DETAIL', good):
            geometry, decisions = self.evidence(self.fixture.detail_rule(), show_original_bars=True)
        for row in decisions['clips']:
            del row['candidates'][0]['detail']['by_clip']['01']
        with self.assertRaisesRegex(measure_a_cut.Refused, 'every used span'):
            measure_a_cut.bars_where_fill_fits(geometry, decisions, self.timeline)


if __name__ == '__main__':
    unittest.main()
