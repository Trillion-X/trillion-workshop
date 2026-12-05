"""One recording keeps one composition across its windows and their breath holds."""
import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / 'do-work'), str(HERE.parent / 'read-data'), str(HERE)]
import framing
from fill import Refused
from test_framing import BLUR, FRAME, READER, RULE, SIZES, Plan, clip
from test_kept_facts import STORE


class RecordingFraming(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.boxes = {}
        self.drawn = []
        self.measure_patch = patch.object(framing, 'MEASURE', self.measure)
        self.measure_patch.start()
        self.addCleanup(self.measure_patch.stop)

    def measure(self, reader, source, windows, folder):
        return {part: [{'t': k / 6, 'box': box, 'subject': box} for k, box in enumerate(self.boxes.get((source, a), [[800, 360, 1200, 770]] * 12))]
                for part, (a, _) in windows.items()}

    def run_it(self, clips, rule=None, ident=None, facts=None):
        rule = rule or {**RULE, 'scope': 'recording'}
        return framing.frame_clips(Plan(), clips, ident or {}, {'movement_reader': READER, **({'facts': facts} if facts else {})},
            {'framing': rule, 'fit': BLUR, 'frame': {**FRAME, 'fps': [30, 1]}, 'encode': {'scaler': 'lanczos'}},
            self.work, probe=lambda source: SIZES['hd'] if source.startswith('alias-') else SIZES[source])

    def detail_rule(self):
        return {**RULE, 'scope': 'recording', 'max_zoom': 2.0,
                'layouts': [RULE['layouts'][0], {'name': 'native', 'sizing': 'at-zoom', 'zoom': 1.0}],
                'detail': {'floor': .005, 'samples': 3, 'band_from': .6}}

    def test_one_wide_opening_keeps_every_span_and_matched_hold_in_the_same_full_fit(self):
        self.boxes[('hd', .3)] = [[1, 3, 1910, 1078]] * 12
        before = clip('00', 'hd', .3, 3.3)
        hold = {'id': '01p', 'kind': 'clip', 'source': 'hd', 'still': {'at': 3.267}, 'frames': 6,
                'reframe': dict(BLUR), 'shot_match': {'like': '00'}}
        clips = [before, hold, clip('01', 'hd', 12, 14), clip('02', 'tall')]
        original = copy.deepcopy(clips)
        rule = self.detail_rule()
        rule['detail']['upscale'] = {'model': {'identity': '1f:model', 'name': 'x2.pth'}, 'encode': ['-c:v', 'libx264'], 'start': 'background'}
        with patch.object(framing, 'ask_upscales', side_effect=AssertionError('a geometrically impossible common crop must not start quality work')):
            out, decisions, _ = self.run_it(clips, rule, {'hd': '1f:recording'})
        self.assertEqual(clips, original)
        for picture in out[:3]:
            self.assertNotIn('crop_rect', picture)
            self.assertEqual(picture['reframe'], BLUR)
            self.assertEqual(picture['source'], 'hd')
            self.assertEqual(picture['framing']['scope'], 'recording')
        self.assertEqual(out[-1], clips[-1], 'the native vertical comparison is a separate recording')
        self.assertTrue(all(decision['layout'] is None for decision in decisions))
        self.assertFalse((self.work / 'upscale-wanted.json').exists())

    def test_every_span_uses_the_union_crop_instead_of_its_individual_centre(self):
        self.boxes[('uhd', 10)] = [[1700, 700, 2100, 1500]] * 12
        self.boxes[('uhd', 20)] = [[2000, 700, 2400, 1500]] * 12
        clips = [clip('00', 'uhd', 10, 12), clip('01', 'uhd', 20, 22)]
        ordinary, _, _ = self.run_it(clips, RULE)
        self.assertNotEqual(ordinary[0]['crop_rect'], ordinary[1]['crop_rect'], 'the fixture must expose per-window framing')
        out, decisions, _ = self.run_it(clips)
        self.assertEqual(out[0]['crop_rect'], out[1]['crop_rect'])
        self.assertEqual(out[0]['reframe'], out[1]['reframe'])
        self.assertTrue(all(row['layout'] == 'fill-the-frame' for row in decisions))
        self.assertTrue(all('track' not in picture['reframe'] for picture in out))

    def test_recording_scope_never_turns_a_constant_requirement_into_a_pan(self):
        self.boxes[('uhd', 10)] = [[1000 + 80 * k, 700, 1400 + 80 * k, 1500] for k in range(12)]
        clips = [clip('00', 'uhd')]
        ordinary, _, _ = self.run_it(clips, RULE)
        self.assertIn('track', ordinary[0]['reframe'])
        out, _, _ = self.run_it(clips)
        self.assertEqual(out[0]['reframe'], BLUR)
        self.assertNotIn('crop_rect', out[0])

    def test_sources_with_the_same_identity_share_a_choice_even_when_their_stream_addresses_differ(self):
        self.boxes[('alias-a', 10)] = [[700, 360, 1000, 770]] * 12
        self.boxes[('alias-b', 20)] = [[1000, 360, 1300, 770]] * 12
        out, _, _ = self.run_it([clip('00', 'alias-a', 10, 12), clip('01', 'alias-b', 20, 22)],
            ident={'alias-a': '1f:the-same-recording', 'alias-b': '1f:the-same-recording'})
        self.assertEqual(out[0]['crop_rect'], out[1]['crop_rect'])
        self.assertEqual(out[0]['framing']['recording'], out[1]['framing']['recording'])

    def test_quality_must_pass_on_every_span_before_any_span_takes_the_crop(self):
        def detail(source, chain, times, boxes, frame, band, perceptual=False):
            self.drawn.extend(times)
            too_soft = 'crop=607:' in chain and times[0] >= 20
            return [{'hf_share': .001 if too_soft else .01, 'blockiness': 1.0, 'laplacian_var': 1.0} for _ in times]
        with patch.object(framing, 'DETAIL', detail):
            out, decisions, _ = self.run_it([clip('00', 'hd', 10, 12), clip('01', 'hd', 20, 22)], self.detail_rule())
        self.assertTrue(any(at < 20 for at in self.drawn) and any(at >= 20 for at in self.drawn))
        self.assertEqual([row['layout'] for row in decisions], ['native', 'native'])
        self.assertEqual(out[0]['crop_rect'], out[1]['crop_rect'])
        self.assertIn('01', decisions[0]['candidates'][0]['why'])

    def test_sharpening_is_one_shared_choice_and_is_checked_in_every_span(self):
        rule = self.detail_rule()
        rule['detail']['sharpen'] = .3
        def detail(source, chain, times, boxes, frame, band, perceptual=False):
            passed = times[0] < 20 or 'unsharp' in chain
            return [{'hf_share': .01 if passed else .001, 'blockiness': 1.0, 'laplacian_var': 1.0} for _ in times]
        with patch.object(framing, 'DETAIL', detail):
            out, _, _ = self.run_it([clip('00', 'hd', 10, 12), clip('01', 'hd', 20, 22)], rule)
        self.assertEqual([picture.get('sharpen') for picture in out], [.3, .3])

    def test_one_kept_upscale_cannot_change_only_one_window_but_a_complete_matching_set_can(self):
        rule = self.detail_rule()
        rule['detail']['upscale'] = {'model': {'identity': '1f:model', 'name': 'x2.pth'}, 'encode': ['-c:v', 'libx264'],
                                    'invented_share_max': .004, 'invented_tile_max_px': 110}
        available = {'10.000'}
        seen_parts = []
        class Facts(framing.Kept):
            def __init__(self, facts, fact, settings, identities):
                self.fact, self.settings, self.new = fact, settings, []
            def get(self, identity, part):
                if self.fact != framing.UPSCALED:
                    return None
                seen_parts.append(part)
                if part.split('+')[0] not in available:
                    return None
                return {'identity': '1f:made-' + part.split('+')[0], 'name': 'fixture.mp4', 'seconds': 2.0,
                        'size': [1080, 1920], 'fps': 30.0, 'frames': 60,
                        'samples': [{'hf_share': .01, 'blockiness': 1.0, 'invented_share': 0.0, 'invented_tile_px': 0}] * 3}
            def put(self, *args):
                pass
            def keep(self):
                return 0
        def detail(source, chain, times, boxes, frame, band, perceptual=False):
            return [{'hf_share': .001 if 'crop=607:' in chain else .01, 'blockiness': 1.0, 'laplacian_var': 1.0} for _ in times]
        clips = [clip('00', 'hd', 10, 12), clip('01', 'hd', 20, 22)]
        with patch.object(framing, 'Kept', Facts), patch.object(framing, 'DETAIL', detail), \
                patch.object(framing, 'URLS', lambda req, ids: {identity: 'made/' + identity for identity in ids}):
            out, decisions, _ = self.run_it(clips, rule, {'hd': '1f:recording'})
            self.assertEqual([row['layout'] for row in decisions], ['native', 'native'])
            self.assertEqual([picture['source'] for picture in out], ['hd', 'hd'])
            asked = json.loads((self.work / 'upscale-wanted.json').read_text())
            self.assertEqual([window['in'] for window in asked['windows']], [20.0])
            available.add('20.000')
            out, decisions, _ = self.run_it(clips, rule, {'hd': '1f:recording'})
            self.assertTrue(all(picture['source'].startswith('made/') for picture in out))
            self.assertEqual([row['layout'] for row in decisions], ['fill-the-frame', 'fill-the-frame'])
            self.assertEqual(out[0]['reframe'], out[1]['reframe'])
            self.assertEqual(len({part.split('/')[1] for part in seen_parts}), 1, 'all baked facts must be looked up under the same crop/rate key')

    def test_a_new_used_window_invalidates_the_whole_kept_recording_choice(self):
        store = self.work / 'store.py'
        store.write_text(STORE)
        facts = {'sql': [sys.executable, '-I', str(store), str(self.work / 'facts.json')], 'database': 'fixture', 'table': 'recording_facts'}
        clips = [clip('00', 'hd', 10, 12), clip('01', 'hd', 20, 22)]
        first, decisions, _ = self.run_it(clips, facts=facts, ident={'hd': '1f:' + 'a' * 64})
        again, repeated, _ = self.run_it(clips, facts=facts, ident={'hd': '1f:' + 'a' * 64})
        self.assertEqual(first, again)
        self.assertTrue(all(row.get('kept') for row in repeated))
        self.boxes[('hd', .3)] = [[1, 3, 1910, 1078]] * 12
        out, changed, _ = self.run_it([*clips, clip('02', 'hd', .3, 3.3)], facts=facts, ident={'hd': '1f:' + 'a' * 64})
        self.assertTrue(all(row['layout'] is None for row in changed))
        self.assertFalse(any(row.get('kept') for row in changed))
        self.assertTrue(all('crop_rect' not in picture for picture in out))

    def test_unknown_scope_refuses_before_reading_a_model(self):
        with patch.object(framing, 'model_of', side_effect=AssertionError('unexpected model read')):
            with self.assertRaisesRegex(Refused, 'framing.scope'):
                self.run_it([clip('00', 'hd')], {**RULE, 'scope': 'whatever'})


if __name__ == '__main__':
    unittest.main()
