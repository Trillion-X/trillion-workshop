"""framing.py: a wide recording in a tall cut is cropped to fill when the whole measured movement stays in the crop at the scale
cap, else cropped as far as the cap allows, else left with bars and the reason kept. Made-up boxes, no detector, no Files."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))
sys.path.insert(0, str(HERE.parent / 'read-data'))

import re  # noqa: E402

import clip_geometry  # noqa: E402
import framing  # noqa: E402
from fill import Refused  # noqa: E402

FRAME = {'width': 1080, 'height': 1920}
BLUR = {'fill_mode': 'blur', 'fill_blur': 40, 'fill_dim': 0.45}
RULE = {'layouts': [{'name': 'fill-the-frame', 'aspect': 9 / 16, 'sizing': 'full-height', 'pan_max_per_s': 0.2},
                    {'name': 'largest-the-cap-allows', 'sizing': 'at-max-zoom'}],
        'max_zoom': 1.25, 'margin': 0.0, 'edge_margin': 0.04}
READER = {'model': 'm.pt', 'subject_class': 0, 'implement_class': 38, 'imgsz': 960, 'conf': 0.2, 'near_px': 400, 'sample_fps': 6}
SIZES = {'hd': {'width': 1920, 'height': 1080, 'mbps': 95}, 'uhd': {'width': 3840, 'height': 2160, 'mbps': 100},
         'tall': {'width': 1080, 'height': 1920, 'mbps': 8}}


class Plan:
    slug = 'p'


def clip(cid, source, a=10.0, b=12.0):
    return {'id': cid, 'kind': 'clip', 'source': source, 'in': a, 'out': b, 'frames': 60, 'reframe': dict(BLUR)}


class Framing(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work = Path(self.tmp.name)
        self.boxes = {}
        self.asked = []
        self.saved = framing.MEASURE
        framing.MEASURE = self.measure
        self.addCleanup(lambda: setattr(framing, 'MEASURE', self.saved))

    def measure(self, reader, source, windows, work):
        self.asked.append((source, sorted(windows)))
        return {part: [{'t': k / 6, 'box': box, 'subject': box} for k, box in enumerate(self.boxes[source])] for part in windows}

    def run_it(self, clips, rule=RULE):
        return framing.frame_clips(Plan(), clips, {}, {'movement_reader': READER}, {'framing': rule, 'frame': FRAME, 'encode': {'scaler': 'lanczos'}}, self.work,
                                   probe=lambda s: SIZES[s])

    def shown(self, c, source):
        return clip_geometry.row(c, SIZES[source], FRAME)

    def test_without_the_rule_nothing_changes_and_nothing_is_measured(self):
        clips = [clip('01', 'hd')]
        out, decided, _ = framing.frame_clips(Plan(), clips, {}, {}, {'frame': FRAME}, self.work)
        self.assertEqual((out, decided, self.asked), (clips, None, []))

    def test_a_uhd_swing_inside_the_window_fills_the_frame_within_the_cap(self):
        self.boxes['uhd'] = [[1700, 700, 2200, 1500]] * 12
        out, decided, _ = self.run_it([clip('01', 'uhd')])
        self.assertEqual(decided[0]['layout'], 'fill-the-frame')
        g = self.shown(out[0], 'uhd')
        self.assertEqual((g['output']['w'], g['output']['h']), (1080.0, 1920.0), 'no bars')
        self.assertLessEqual(g['effective_scale'], 1.25)
        self.assertEqual(out[0]['framing']['layout'], 'fill-the-frame')

    def test_a_hd_swing_that_fills_only_over_the_cap_takes_the_largest_crop_the_cap_allows(self):
        self.boxes['hd'] = [[800, 360, 1200, 770]] * 12
        out, decided, _ = self.run_it([clip('02', 'hd')])
        self.assertEqual(decided[0]['layout'], 'largest-the-cap-allows')
        self.assertEqual(decided[0]['candidates'][0]['why'], 'zoom above 1.25')
        self.assertEqual(decided[0]['candidates'][0]['out_of_view_frames'], 0, 'the fill would hold the swing; only the cap refuses it')
        g = self.shown(out[0], 'hd')
        self.assertAlmostEqual(g['effective_scale'], 1.25, places=2)
        self.assertAlmostEqual(g['output']['h'], 1350, delta=2, msg='bars of 285 px instead of 656')

    def test_with_the_cap_raised_the_same_hd_swing_fills(self):
        self.boxes['hd'] = [[800, 360, 1200, 770]] * 12
        out, decided, _ = self.run_it([clip('02', 'hd')], {**RULE, 'max_zoom': 1.8})
        self.assertEqual(decided[0]['layout'], 'fill-the-frame')
        self.assertEqual(self.shown(out[0], 'hd')['output']['h'], 1920.0)

    def test_a_movement_wider_than_every_window_keeps_its_bars_and_says_why(self):
        self.boxes['hd'] = [[1, 3, 1155, 1078]] * 9
        out, decided, _ = self.run_it([clip('00', 'hd')])
        self.assertIsNone(decided[0]['layout'])
        self.assertEqual(out[0]['reframe'], BLUR)
        self.assertNotIn('crop_rect', out[0])
        self.assertIn('fitted with bars: fill-the-frame: zoom above 1.25; largest-the-cap-allows: 9 frames out of view', decided[0]['why'])
        saved = json.loads((self.work / 'framing.json').read_text())
        self.assertEqual(saved['clips'][0]['start_s'], 10.0)

    def test_a_player_who_walks_gets_a_sliding_fill(self):
        self.boxes['uhd'] = [[1000 + 80 * k, 700, 1400 + 80 * k, 1500] for k in range(12)]
        out, decided, _ = self.run_it([clip('03', 'uhd')])
        self.assertEqual(decided[0]['layout'], 'fill-the-frame')
        track = out[0]['reframe']['track']
        self.assertGreater(track[-1]['cx'], track[0]['cx'])
        self.assertNotIn('fill_mode', out[0]['reframe'])

    def test_a_held_frame_takes_the_window_of_the_span_it_is_matched_to(self):
        self.boxes['hd'] = [[800, 360, 1200, 770]] * 12
        held = {'id': '04', 'kind': 'clip', 'source': 'hd', 'still': {'at': 10.0}, 'frames': 30, 'reframe': dict(BLUR),
                'shot_match': {'like': '05'}}
        out, decided, _ = self.run_it([held, clip('05', 'hd')])
        self.assertEqual(out[0]['crop_rect'], out[1]['crop_rect'])
        self.assertEqual(len(self.asked[0][1]), 1, 'the held frame is not measured on its own')
        self.assertEqual([d['id'] for d in decided], ['04', '05'])

    def test_a_source_of_the_frames_own_shape_is_left_alone(self):
        out, decided, _ = self.run_it([clip('06', 'tall')])
        self.assertEqual((out[0]['reframe'], decided, self.asked), (BLUR, [], []))

    def test_the_rule_needs_the_detector_settings(self):
        with self.assertRaises(Refused):
            framing.frame_clips(Plan(), [clip('01', 'hd')], {}, {}, {'framing': RULE, 'frame': FRAME}, self.work, probe=lambda s: SIZES[s])

    def test_the_rules_detector_names_the_model_by_its_kept_row(self):
        """the format row's framing.detector gives the settings and the model's row; the model is read from its local copy by
        identity, never a path typed into a request"""
        got, seen = [], []
        saved = framing.files_road.local_copy
        self.addCleanup(lambda: setattr(framing.files_road, 'local_copy', saved))
        framing.files_road.local_copy = lambda ref, shell=None: (got.append((ref, shell)), ('/cache/ab/yolo11n.pt', '1f:ab'))[1]
        framing.MEASURE = lambda reader, source, windows, work: (seen.append(reader['model']), self.measure(reader, source, windows, work))[1]
        self.boxes = {'uhd': [[1700, 700, 2100, 1900]] * 12}
        row = {'row': 'model_weight:yolo11n', 'owner': 'a_pursuit'}
        detector = {**{k: v for k, v in READER.items() if k != 'model'}, 'model': row, 'why': 'kept once in Files'}
        framing.frame_clips(Plan(), [clip('01', 'uhd')], {}, {'files_stream': {'shell': 'the-installed-command'}},
                            {'framing': {**RULE, 'detector': detector}, 'frame': FRAME, 'encode': {'scaler': 'lanczos'}}, self.work,
                            probe=lambda s: SIZES[s])
        self.assertEqual((got, seen), ([(row, 'the-installed-command')], ['/cache/ab/yolo11n.pt']))

    def test_a_model_that_cannot_be_read_is_refused_by_name(self):
        saved = framing.files_road.local_copy
        self.addCleanup(lambda: setattr(framing.files_road, 'local_copy', saved))

        def refuse(ref, shell=None):
            raise ValueError('model_weight:gone: no kept row')
        framing.files_road.local_copy = refuse
        with self.assertRaisesRegex(Refused, 'detector model could not be read: model_weight:gone'):
            self.run_it([clip('01', 'hd')])

    def test_the_format_rows_framing_reads_the_scale_checks_cap_from_its_row(self):
        import cut
        rows = {'format_references': {'f': {'reference': {'framing': {**RULE, 'max_zoom': {'row': 'piece_required_checks.scale.threshold.max_value'}}}}},
                'piece_required_checks': {'scale': {'threshold': {'max_value': '1.25'}}}}
        rules = cut.rules_of({'rules': {'framing': {'row': 'format_references.f.reference.framing'}}, 'rows': rows})
        self.assertEqual(rules['framing']['max_zoom'], 1.25)
        self.assertEqual(rules['framing']['layouts'], RULE['layouts'])

    def detail(self, source, chain, times, boxes, frame, band, perceptual=False):
        """made-up detail: a hd window of width w drawn at zoom 1080/w holds 0.006/zoom^2, plus 0.003 when sharpened; its BRISQUE
        rises with the zoom and more when sharpened (halos read as unnatural)"""
        self.drawn.append(chain)
        self.perceptual = perceptual
        w = int(re.search(r'crop=(\d+):', chain).group(1))
        zoom = 1080 / w
        hf = 0.006 / zoom ** 2 + (0.003 if 'unsharp' in chain else 0)
        return [{'hf_share': hf, 'blockiness': 1.0, 'laplacian_var': 1.0, 'brisque': 20 * zoom + (25 if 'unsharp' in chain else 0)} for _ in times]

    def with_detail(self, floor, sharpen=None):
        self.drawn = []
        saved = framing.DETAIL
        framing.DETAIL = self.detail
        self.addCleanup(lambda: setattr(framing, 'DETAIL', saved))
        layouts = [RULE['layouts'][0], {'name': 'zoom-1.25', 'sizing': 'at-zoom', 'zoom': 1.25}, {'name': 'native', 'sizing': 'at-zoom', 'zoom': 1.0}]
        return {**RULE, 'layouts': layouts, 'max_zoom': 2.0, 'detail': {'floor': floor, 'band_from': 0.6, 'samples': 3, **({'sharpen': sharpen} if sharpen else {})}}

    def test_with_a_detail_floor_the_first_layout_that_also_looks_sharp_is_taken(self):
        self.boxes['hd'] = [[800, 360, 1200, 770]] * 12
        out, decided, _ = self.run_it([clip('02', 'hd')], self.with_detail(0.0055))
        self.assertEqual(decided[0]['layout'], 'native', 'the 1.78x fill and the 1.25x crop are softer than the floor')
        self.assertIn('softer than the floor', decided[0]['candidates'][0]['why'])
        self.assertEqual(len(decided[0]['samples']), 3)
        self.assertEqual(self.shown(out[0], 'hd')['effective_scale'], 1.0)
        self.assertTrue(all(':flags=lanczos' in c for c in self.drawn), 'drawn with the edit\'s scaler')

    def test_the_rules_sharpen_is_tried_and_kept_on_the_clip_when_it_lifts_a_fill_over_the_floor(self):
        self.boxes['hd'] = [[800, 360, 1200, 770]] * 12
        out, decided, _ = self.run_it([clip('02', 'hd')], self.with_detail(0.0045, sharpen=0.3))
        self.assertEqual(decided[0]['layout'], 'fill-the-frame')
        self.assertEqual(out[0]['sharpen'], 0.3)

    def test_a_sharpened_crop_that_passes_on_detail_still_fails_on_the_perceptual_score(self):
        self.boxes['hd'] = [[800, 360, 1200, 770]] * 12
        rule = self.with_detail(0.0045, sharpen=0.3)
        rule['detail']['brisque_max'] = 34.2
        out, decided, _ = self.run_it([clip('02', 'hd')], rule)
        self.assertTrue(self.perceptual)
        self.assertEqual(decided[0]['layout'], 'native', 'sharpening lifts the detail but not the perceptual score')
        fill = decided[0]['candidates'][0]['detail']['tries']
        self.assertEqual([t['passes'] for t in fill], [False, False])
        self.assertIn('BRISQUE', fill[1]['why'])
        self.assertNotIn('sharpen', out[0])

    def test_nothing_sharp_enough_keeps_the_bars_and_says_so(self):
        self.boxes['hd'] = [[800, 360, 1200, 770]] * 12
        out, decided, _ = self.run_it([clip('02', 'hd')], self.with_detail(0.05))
        self.assertIsNone(decided[0]['layout'])
        self.assertEqual(out[0]['reframe'], BLUR)
        self.assertIn('native: it would look softer than the floor: detail 0.0060 under the floor 0.0500', decided[0]['why'])

    UPSCALE = {'model': {'identity': '1f:model', 'name': 'x2.pth'}, 'scale': 2, 'dtype': 'float16', 'invented_share_max': 0.004,
               'invented_tile_max_px': 110, 'encode': ['-c:v', 'libx264', '-crf', '12']}

    def upscaled(self, made):
        """the framing with the rule's upscale and made-up kept upscaled clips (made: a value, or None for none kept)"""
        self.boxes['hd'] = [[800, 360, 1200, 770]] * 12
        rule = self.with_detail(0.0055)
        rule['detail']['upscale'] = dict(self.UPSCALE)

        class FakeKept(framing.Kept):
            def __init__(kept, facts, fact, settings, identities):
                kept.fact, kept.settings, kept.new = fact, settings, []

            def get(kept, identity, part):
                self.parts.append((kept.fact, identity, part))
                return made if kept.fact == framing.UPSCALED else None

            def put(kept, *a):
                pass

            def keep(kept):
                return 0
        self.parts = []
        saved = (framing.Kept, framing.URLS)
        framing.Kept, framing.URLS = FakeKept, lambda req, ids: {i: f'http://stream/{i}' for i in ids}
        self.addCleanup(lambda: (setattr(framing, 'Kept', saved[0]), setattr(framing, 'URLS', saved[1])))
        ident = {'hd': '1f:hd'}
        out = framing.frame_clips(Plan(), [clip('02', 'hd')], ident, {'movement_reader': READER},
                                  {'framing': rule, 'frame': {**FRAME, 'fps': [30, 1]}, 'encode': {'scaler': 'lanczos'}}, self.work,
                                  probe=lambda s: SIZES[s])
        return out, ident

    def made(self, invented=0.0005):
        return {'identity': '1f:made', 'name': '/2026-12-03/upscaled.mp4', 'seconds': 2.0, 'passes': True,
                'samples': [{'hf_share': 0.008, 'blockiness': 1.0, 'brisque': 20.0, 'invented_share': invented, 'invented_tile_px': 20}] * 3}

    def test_a_fill_with_no_upscaled_clip_yet_takes_the_next_layout_and_asks_for_one(self):
        (out, decided, _), _ = self.upscaled(None)
        self.assertEqual(decided[0]['layout'], 'native')
        asked = json.loads((self.work / 'upscale-wanted.json').read_text())
        w = asked['windows'][0]
        self.assertEqual((w['identity'], w['in'], w['out'], w['fps'], len(w['samples'])), ('1f:hd', 10.0, 12.0, 30.0, 3))
        self.assertTrue(w['crop'].startswith('crop=') and w['size'][0] % 2 == 0 and w['size'][1] % 2 == 0)
        self.assertEqual(asked['settings']['model_identity'], '1f:model')
        self.assertEqual(asked['detail']['invented_share_max'], 0.004)
        self.assertNotIn('upscale', asked['detail'])
        self.assertEqual(decided[0]['candidates'][0]['upscale']['state'], 'asked: not made yet')
        self.assertIsNone(json.loads((self.work / 'framing.json').read_text())['upscale_asked']['started'], 'started only when the row says so')

    def test_a_kept_upscaled_clip_that_passes_fills_the_frame_from_its_own_bytes(self):
        (out, decided, sizes), ident = self.upscaled(self.made())
        c = out[0]
        self.assertEqual(decided[0]['layout'], 'fill-the-frame')
        self.assertEqual((c['source'], c['in'], c['out']), ('http://stream/1f:made', 0.0, 2.0))
        self.assertNotIn('crop_rect', c)
        self.assertEqual(c['reframe'], {'aspect_w': 1080, 'aspect_h': 1920})
        self.assertEqual(c['framing']['upscaled']['identity'], '1f:made')
        # the made clip is a new file: the span names the recording it shows and that recording's second, so every reader of the
        # edit reads two windows of one recording as one recording (Dec 17 2026, a join of two windows read as two recordings)
        self.assertEqual((c['framing']['recording'], c['framing']['source_in']), ('1f:hd', 10.0))
        self.assertEqual((ident['http://stream/1f:made'], sizes['http://stream/1f:made']), ('1f:made', (1080, 1920)))
        self.assertFalse((self.work / 'upscale-wanted.json').exists())
        self.assertTrue(any(f == framing.UPSCALED and i == '1f:hd' and '/' in part for f, i, part in self.parts))

    def test_a_kept_upscaled_clip_that_invents_edges_is_not_used(self):
        (out, decided, _), _ = self.upscaled(self.made(invented=0.02))
        self.assertEqual(decided[0]['layout'], 'native')
        self.assertIn('invented edges 0.0200 over 0.0040', decided[0]['candidates'][0]['why'])
        self.assertFalse(str(out[0]['source']).startswith('http://stream/'))

    def test_the_upscalers_model_is_named_by_the_identity_its_row_holds(self):
        saved = framing.files_road.row_file
        self.addCleanup(lambda: setattr(framing.files_road, 'row_file', saved))
        framing.files_road.row_file = lambda shell, row, owner: {'identity': '1f:' + row.split(':')[1], 'name': 'x2.pth'}
        rule = {'detail': {'upscale': {**self.UPSCALE, 'model': {'row': 'model_weight:x2', 'owner': 'a_pursuit'}}}}
        got = framing.upscaler_of(rule, {'files_stream': {'shell': 'the-installed-command'}}, {'frame': FRAME, 'encode': {'scaler': 'lanczos'}})
        self.assertEqual((got['settings']['model_identity'], got['settings']['scaler'], got['limits']['invented_tile_max_px']), ('1f:x2', 'lanczos', 110))
        rule['detail']['upscale']['encode'] = ['-crf', '12']
        self.assertIsNone(framing.upscaler_of(rule, {}, {'frame': FRAME}), 'a rule the step cannot run is said, never a refused cut')

    def test_bars_take_the_format_rows_fill_and_never_a_colour_chosen_in_code(self):
        laid = [{'id': '01', 'reframe': dict(framing.FIT)}, {'id': '02', 'reframe': {'aspect_w': 9, 'aspect_h': 16}}]
        row = {'fill_mode': 'blur', 'fill_blur': 30, 'why': 'the format row'}
        self.assertEqual([c['reframe'] for c in framing.with_fit(laid, {'framing': {'fill': row}, 'fit': BLUR})],
                         [{'fill_mode': 'blur', 'fill_blur': 30}, {'aspect_w': 9, 'aspect_h': 16}])
        self.assertEqual(framing.with_fit(laid, {'fit': BLUR})[0]['reframe'], BLUR)
        with self.assertRaises(Refused):
            framing.with_fit(laid, {})

    def test_a_crop_with_bars_keeps_the_clips_fit(self):
        self.boxes['hd'] = [[800, 360, 1200, 770]] * 12
        out, decided, _ = self.run_it([clip('02', 'hd')])
        self.assertEqual((decided[0]['layout'], out[0]['reframe']), ('largest-the-cap-allows', BLUR))

    def test_the_analysis_chain_draws_the_crop_before_fitting(self):
        c = {'crop_rect': {'x': 0.25, 'y': 0.0, 'w': 0.45, 'h': 1.0}, 'reframe': dict(BLUR)}
        chain = framing.analysis_chain(c, (1920, 1080), {'frame': FRAME}, 'eq=contrast=1.1')
        self.assertTrue(chain.startswith('crop=864:1080:480:0,scale=1080:1920'))
        self.assertTrue(chain.endswith('eq=contrast=1.1'))


if __name__ == '__main__':
    unittest.main()
