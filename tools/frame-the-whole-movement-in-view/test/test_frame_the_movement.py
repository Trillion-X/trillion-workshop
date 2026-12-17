"""Unit tests on synthetic boxes (no detection model): python3 test/test_frame_the_movement.py"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))

import frame_the_movement as ftm  # noqa: E402

SRC_W, SRC_H = 3840, 2160
OUT_W, OUT_H = 1080, 1920
LAYOUTS = [
    {'name': 'full-bleed-9x16', 'aspect': 9 / 16, 'sizing': 'full-height'},
    {'name': 'wide-with-blurred-bars', 'aspect': 1.0, 'sizing': 'around-movement'},
    {'name': 'stacked-synced-comparison', 'aspect': OUT_W / (OUT_H / 2), 'sizing': 'around-movement'},
    {'name': 'follow-and-widen', 'aspect': 9 / 16, 'sizing': 'follow'},
]


def shot(boxes, sid='s'):
    return {'id': sid, 'frames': [{'t': i / 6, 'box': b, 'subject': b} for i, b in enumerate(boxes)]}


def candidate(name, frames, margin=0.08, reach=3):
    layout = next(x for x in LAYOUTS if x['name'] == name)
    return ftm._candidate(layout, shot(frames), SRC_W, SRC_H, OUT_W, OUT_H, margin, reach, 1.25)


class TestFullBleed(unittest.TestCase):
    def test_movement_inside_full_height_window_passes(self):
        c = candidate('full-bleed-9x16', [[1500, 200, 2100, 1900]] * 10)
        self.assertTrue(c['fits'])
        self.assertEqual(c['out_of_view_frames'], 0)

    def test_wide_swing_crosses_the_edge_and_is_counted(self):
        frames = [[1500, 200, 2100, 1900]] * 5 + [[300, 200, 3500, 1900]] * 5
        c = candidate('full-bleed-9x16', frames)
        self.assertFalse(c['fits'])
        self.assertEqual(c['out_of_view_frames'], 5)

    def test_full_height_window_is_the_whole_source_height(self):
        self.assertEqual(ftm._static_window(LAYOUTS[0], [0, 0, 10, 10], SRC_W, SRC_H, 0.08)[3], SRC_H)


class TestAroundMovement(unittest.TestCase):
    def test_square_window_holds_the_whole_extent(self):
        frames = [[1000, 200, 2800, 1900]] * 10
        c = candidate('wide-with-blurred-bars', frames)
        self.assertTrue(c['fits'])
        self.assertEqual(c['out_of_view_frames'], 0)
        x, y, w, h = c['window']
        self.assertAlmostEqual(w, h)
        self.assertLessEqual(x, 1000)
        self.assertGreaterEqual(x + w, 2800)

    def test_extent_larger_than_the_source_does_not_fit(self):
        c = candidate('wide-with-blurred-bars', [[100, 0, 1500, 2160]] * 3)
        self.assertFalse(c['fits'])
        self.assertIsNone(c['window'])


class TestFollow(unittest.TestCase):
    def test_follow_moves_with_the_movement(self):
        frames = [[200 + 30 * i, 300, 1000 + 30 * i, 1900] for i in range(10)]
        c = candidate('follow-and-widen', frames, reach=1)
        self.assertTrue(c['fits'])
        self.assertEqual(c['out_of_view_frames'], 0)


class TestChoose(unittest.TestCase):
    def test_first_passing_layout_in_request_order_is_picked(self):
        with tempfile.TemporaryDirectory() as out:
            frames = [[1000, 200, 2800, 1900]] * 6
            ftm._write(os.path.join(out, 'boxes.json'), {'source': [SRC_W, SRC_H], 'shots': [dict(shot(frames), start=0, end=1)]})
            result = ftm.choose({'out': out, 'output': [OUT_W, OUT_H], 'layouts': LAYOUTS, 'margin': 0.08,
                                 'follow_window_frames': 3, 'max_zoom': 1.25, 'safe_margin_px': 60})
            self.assertEqual(result['shots'][0]['picked'], 'wide-with-blurred-bars')
            self.assertEqual(len(result['shots'][0]['graphic_areas']), 2)
            self.assertTrue(result['gate']['passes'])
            with open(os.path.join(out, 'framing.json')) as f:
                self.assertEqual(json.load(f)['gate']['out_of_view_frames'], 0)

    def test_no_passing_layout_fails_the_gate(self):
        with tempfile.TemporaryDirectory() as out:
            ftm._write(os.path.join(out, 'boxes.json'), {'source': [SRC_W, SRC_H], 'shots': [dict(shot([[100, 0, 1500, 2160]] * 3), start=0, end=1)]})
            result = ftm.choose({'out': out, 'output': [OUT_W, OUT_H], 'layouts': LAYOUTS[:2], 'margin': 0.08,
                                 'follow_window_frames': 3, 'max_zoom': 1.25, 'safe_margin_px': 60})
            self.assertFalse(result['gate']['passes'])
            self.assertEqual(result['gate']['unpicked_shots'], ['s'])


class TestGraphicAreas(unittest.TestCase):
    def test_square_window_leaves_a_band_above_and_below(self):
        areas = ftm.graphic_areas('wide-with-blurred-bars', [0, 0, 2160, 2160], OUT_W, OUT_H, 60)
        self.assertEqual(areas, [[0, 60, 1080, 300], [0, 1560, 1080, 300]])

    def test_band_top_moves_the_bars_with_the_renderers_window(self):
        # the renderer overlays the square at y = band_top, so the picture covers 500..1580 and both bars stay off it
        areas = ftm.graphic_areas('wide-with-blurred-bars', [0, 0, 2160, 2160], OUT_W, OUT_H, 60, band_top=500)
        self.assertEqual(areas, [[0, 60, 1080, 380], [0, 1640, 1080, 220]])
        top, bottom = areas
        self.assertLessEqual(top[1] + top[3], 500)
        self.assertGreaterEqual(bottom[1], 500 + 1080)

    def test_full_bleed_and_follow_give_no_area(self):
        self.assertEqual(ftm.graphic_areas('full-bleed-9x16', [0, 0, 1215, 2160], OUT_W, OUT_H, 60), [])
        self.assertEqual(ftm.graphic_areas('follow-and-widen', [0, 0, 1215, 2160], OUT_W, OUT_H, 60), [])

    def test_unknown_layout_fails_loud(self):
        with self.assertRaises(SystemExit):
            ftm.graphic_areas('some-new-layout', [0, 0, 1, 1], OUT_W, OUT_H, 60)


class TestMovementShape(unittest.TestCase):
    def test_window_takes_the_movement_shape_and_fills_the_source_height(self):
        window = ftm._static_window({'name': 'w', 'aspect': 0, 'sizing': 'movement-shape'}, [1000, 300, 3200, 2000],
                                    SRC_W, SRC_H, 0.08)
        x, y, w, h = window
        self.assertAlmostEqual(h, SRC_H)
        self.assertAlmostEqual(w / h, 2200 / 1700, places=3)

    def test_movement_bigger_than_the_source_does_not_fit(self):
        self.assertIsNone(ftm._static_window({'name': 'w', 'aspect': 0, 'sizing': 'movement-shape'}, [0, 0, 3800, 100],
                                             SRC_W, SRC_H, 0.08))


class TestReference(unittest.TestCase):
    def test_stacked_refuses_without_a_reference_and_passes_with_one(self):
        stacked = dict(next(x for x in LAYOUTS if x['name'] == 'stacked-synced-comparison'), needs_reference=True)
        frames = [[1000, 200, 2800, 1900]] * 4
        without = ftm._candidate(stacked, shot(frames), SRC_W, SRC_H, OUT_W, OUT_H, 0.08, 3, 1.25, None)
        with_ref = ftm._candidate(stacked, shot(frames), SRC_W, SRC_H, OUT_W, OUT_H, 0.08, 3, 1.25, '/ref.mp4')
        self.assertFalse(without['fits'])
        self.assertTrue(with_ref['fits'])


class TestTextRoom(unittest.TestCase):
    def test_title_that_does_not_fit_off_the_subject_makes_the_chooser_pick_bars(self):
        with tempfile.TemporaryDirectory() as out:
            frames = [[1000, 200, 2800, 1900]] * 6
            ftm._write(os.path.join(out, 'boxes.json'), {'source': [SRC_W, SRC_H], 'shots': [dict(shot(frames, 'opener'), start=0, end=1)]})
            result = ftm.choose({'out': out, 'output': [OUT_W, OUT_H], 'layouts': LAYOUTS[:2], 'margin': 0.08,
                                 'follow_window_frames': 3, 'max_zoom': 1.25, 'safe_margin_px': 60,
                                 'text_room': {'opener': [532, 191]}})
            self.assertEqual(result['shots'][0]['picked'], 'wide-with-blurred-bars')
            self.assertFalse(result['shots'][0]['candidates'][0]['fits'])

    def test_no_text_room_needed_keeps_the_fixed_frame(self):
        with tempfile.TemporaryDirectory() as out:
            frames = [[1500, 200, 2100, 1900]] * 6
            ftm._write(os.path.join(out, 'boxes.json'), {'source': [SRC_W, SRC_H], 'shots': [dict(shot(frames, 'opener'), start=0, end=1)]})
            result = ftm.choose({'out': out, 'output': [OUT_W, OUT_H], 'layouts': LAYOUTS[:2], 'margin': 0.08,
                                 'follow_window_frames': 3, 'max_zoom': 1.25, 'safe_margin_px': 60, 'text_room': {}})
            self.assertEqual(result['shots'][0]['picked'], 'full-bleed-9x16')


class TestTextRoomBandTop(unittest.TestCase):
    def test_band_top_500_fits_a_532_by_191_card_inside_the_safe_zone(self):
        # the request's safe_margin_px is 0 and the platform zone clips the outer edge: the top bar is y 288..500 (212 px)
        room_ok = ftm._text_room_fits(LAYOUTS[1], [0, 0, 2160, 2160], OUT_W, OUT_H, 0, [532, 191], band_top=500,
                                      zone=[65, 288, 888, 1248])
        self.assertTrue(room_ok)

    def test_a_60_px_margin_does_not_fit_the_same_card(self):
        room_ok = ftm._text_room_fits(LAYOUTS[1], [0, 0, 2160, 2160], OUT_W, OUT_H, 60, [532, 191], band_top=500,
                                      zone=[65, 288, 888, 1248])
        self.assertFalse(room_ok)


class TestGate(unittest.TestCase):
    def test_gate_exits_one_when_a_shot_has_no_layout(self):
        with tempfile.TemporaryDirectory() as out:
            ftm._write(os.path.join(out, 'framing.json'), {'gate': {'out_of_view_frames': 4, 'unpicked_shots': ['s'], 'passes': False}})
            with self.assertRaises(SystemExit) as raised:
                ftm.gate({'out': out})
            self.assertEqual(raised.exception.code, 1)

    def test_gate_passes_with_zero_frames_out_of_view(self):
        with tempfile.TemporaryDirectory() as out:
            ftm._write(os.path.join(out, 'framing.json'), {'gate': {'out_of_view_frames': 0, 'unpicked_shots': [], 'passes': True}})
            self.assertTrue(ftm.gate({'out': out})['passes'])


class TestIncompleteMeasurements(unittest.TestCase):
    """Unknown sampled boxes are evidence gaps, not successful geometry or invented clipped pixels."""

    def request(self, out):
        return {'out': out, 'output': [OUT_W, OUT_H], 'layouts': LAYOUTS, 'margin': 0.08,
                'follow_window_frames': 3, 'max_zoom': 1.25, 'safe_margin_px': 60}

    def test_missing_first_middle_or_last_measurement_refuses_static_and_follow(self):
        for layout in ('full-bleed-9x16', 'follow-and-widen'):
            for missing in (0, 2, 4):
                with self.subTest(layout=layout, missing=missing):
                    frames = [[1500, 200, 2100, 1900]] * 5
                    frames[missing] = None
                    c = candidate(layout, frames)
                    self.assertFalse(c['fits'])
                    self.assertEqual(c['undetected_frames'], 1)
                    self.assertEqual(c['out_of_view_frames'], 0)
                    self.assertIn('missing', c['why'])

    def test_all_unknown_and_empty_shots_are_not_reported_as_clipped(self):
        for frames in ([None] * 5, []):
            with self.subTest(frames=len(frames)):
                c = candidate('full-bleed-9x16', frames)
                self.assertFalse(c['fits'])
                self.assertEqual(c['undetected_frames'], len(frames))
                self.assertEqual(c['out_of_view_frames'], 0)

    def test_unknown_and_observed_clipping_are_separate_counts(self):
        c = candidate('full-bleed-9x16', [[1500, 200, 2100, 1900], None, [300, 200, 3500, 1900]])
        self.assertFalse(c['fits'])
        self.assertEqual(c['undetected_frames'], 1)
        self.assertEqual(c['out_of_view_frames'], 1)

    def test_pan_does_not_fill_in_a_missing_subject_measurement(self):
        frames = [[300 + 50 * i, 300, 600 + 50 * i, 900] for i in range(19)]
        frames[9] = None
        c = hd(dict(CAPPED, pan_max_per_s=0.2), frames)
        self.assertFalse(c['fits'])
        self.assertEqual(c['undetected_frames'], 1)
        self.assertEqual(c['out_of_view_frames'], 0)
        self.assertEqual(len(c['pan']), len(frames))  # retained diagnostic path is not invented detection evidence

    def test_other_refusals_keep_the_missing_measurement_count(self):
        frames = [[1500, 200, 2100, 1900], None]
        checks = [
            ftm._candidate(dict(LAYOUTS[2], needs_reference=True), shot(frames), SRC_W, SRC_H,
                           OUT_W, OUT_H, 0.08, 3, 1.25),
            candidate('wide-with-blurred-bars', [[100, 0, 1500, 2160], None]),
            hd(FILL, [[800, 300, 1000, 900], None]),
            ftm._candidate(LAYOUTS[0], shot(frames), SRC_W, SRC_H, OUT_W, OUT_H, 0.08, 3, 1.25,
                           text_room=[532, 191]),
        ]
        for c in checks:
            with self.subTest(why=c.get('why')):
                self.assertFalse(c['fits'])
                self.assertEqual(c['undetected_frames'], 1)
                self.assertLessEqual(c['out_of_view_frames'], 1)

    def test_one_incomplete_shot_keeps_other_passing_shots_and_their_crop_choices(self):
        with tempfile.TemporaryDirectory() as out:
            complete = [shot([[1500, 200, 2100, 1900]] * 6, 'near'),
                        shot([[1000, 200, 2800, 1900]] * 6, 'wide')]
            ftm._write(os.path.join(out, 'boxes.json'), {'source': [SRC_W, SRC_H], 'shots': complete})
            before = ftm.choose(self.request(out))
            self.assertTrue(before['gate']['passes'])
            incomplete = shot([[1500, 200, 2100, 1900], None, [1500, 200, 2100, 1900]], 'missing')
            ftm._write(os.path.join(out, 'boxes.json'), {'source': [SRC_W, SRC_H],
                                                      'shots': [complete[0], incomplete, complete[1]]})
            after = ftm.choose(self.request(out))
            self.assertEqual(after['shots'][0], before['shots'][0])
            self.assertEqual(after['shots'][2], before['shots'][1])
            self.assertEqual([s['picked'] for s in after['shots']], ['full-bleed-9x16', None, 'wide-with-blurred-bars'])
            self.assertEqual(after['gate']['unpicked_shots'], ['missing'])
            self.assertEqual(after['gate']['undetected_frames'], 1)
            self.assertEqual(after['gate']['out_of_view_frames'], 0)
            self.assertFalse(after['gate']['passes'])
            with self.assertRaises(SystemExit) as raised:
                ftm.gate({'out': out})
            self.assertEqual(raised.exception.code, 1)

    def test_empty_shot_and_no_shots_cannot_pass(self):
        with tempfile.TemporaryDirectory() as out:
            for shots in ([shot([], 'empty')], []):
                with self.subTest(shots=len(shots)):
                    ftm._write(os.path.join(out, 'boxes.json'), {'source': [SRC_W, SRC_H], 'shots': shots})
                    result = ftm.choose(self.request(out))
                    self.assertFalse(result['gate']['passes'])
                    self.assertEqual(result['gate']['undetected_frames'], 0)
                    self.assertEqual(result['gate']['out_of_view_frames'], 0)
                    with self.assertRaises(SystemExit):
                        ftm.gate({'out': out})
            # Original choose produced this false pass when no shots were supplied at all.
            ftm._write(os.path.join(out, 'framing.json'), {'shots': [], 'gate': {
                'out_of_view_frames': 0, 'unpicked_shots': [], 'passes': True}})
            with self.assertRaises(SystemExit):
                ftm.gate({'out': out})

    def test_retained_legacy_pass_with_explicit_unknown_candidate_is_refused(self):
        with tempfile.TemporaryDirectory() as out:
            for stale_zero_summary in (False, True):
                with self.subTest(stale_zero_summary=stale_zero_summary):
                    framing = {'gate': {'out_of_view_frames': 0, 'unpicked_shots': [], 'passes': True},
                               'shots': [{'id': 'legacy', 'picked': 'full-bleed-9x16', 'frames': 5,
                                          'candidates': [{'layout': 'full-bleed-9x16', 'fits': True,
                                                          'out_of_view_frames': 0, 'undetected_frames': 1}]}]}
                    if stale_zero_summary:
                        framing['gate']['undetected_frames'] = 0
                        framing['shots'][0]['undetected_frames'] = 0
                    ftm._write(os.path.join(out, 'framing.json'), framing)
                    with self.assertRaises(SystemExit) as raised:
                        ftm.gate({'out': out})
                    self.assertEqual(raised.exception.code, 1)

    def test_gate_does_not_trust_a_pass_boolean_over_explicit_counts(self):
        with tempfile.TemporaryDirectory() as out:
            for counts in ({'undetected_frames': 1}, {'out_of_view_frames': 1}, {'unpicked_shots': ['s']}):
                with self.subTest(counts=counts):
                    summary = {'out_of_view_frames': 0, 'unpicked_shots': [], 'passes': True, **counts}
                    ftm._write(os.path.join(out, 'framing.json'), {'gate': summary})
                    with self.assertRaises(SystemExit):
                        ftm.gate({'out': out})

    def test_actual_choose_and_gate_cli_refuse_missing_measurement(self):
        with tempfile.TemporaryDirectory() as out:
            frames = [[1500, 200, 2100, 1900], None, [1500, 200, 2100, 1900]]
            ftm._write(os.path.join(out, 'boxes.json'), {'source': [SRC_W, SRC_H], 'shots': [shot(frames)]})
            request = dict(self.request(out), command='choose')
            request_path = os.path.join(out, 'request.json')
            ftm._write(request_path, request)
            argv = [sys.executable, ftm.__file__, '--request', request_path]
            chosen = subprocess.run(argv, capture_output=True, text=True)
            self.assertEqual(chosen.returncode, 0, chosen.stderr)  # choose writes diagnostic evidence even when no layout fits
            self.assertFalse(json.loads(chosen.stdout)['gate']['passes'])
            request['command'] = 'gate'
            ftm._write(request_path, request)
            checked = subprocess.run(argv, capture_output=True, text=True)
            self.assertEqual(checked.returncode, 1, checked.stderr)
            self.assertEqual(json.loads(checked.stdout), {'out_of_view_frames': 0, 'unpicked_shots': ['s'],
                                                         'undetected_frames': 1, 'unmeasured_shots': [],
                                                         'refused_shots': {'s': 'no layout was picked'}, 'passes': False})


class TestRetainedShotFacts(unittest.TestCase):
    """The six synthetic framing.json records of task finding-framing-unknown-measurement-passes (WS4, Dec 13 2026): blob 46960bcb
    passed five of them because gate read only the summary. Each retained shot's own facts now decide, and a summary saying
    passes cannot outvote a shot that says it is clipped, unpicked, unmeasured, not fitting or missing measurements."""

    VALID = {'id': 'valid', 'picked': 'full-bleed-9x16', 'frames': 5, 'out_of_view_frames': 0, 'undetected_frames': 0,
             'window': [1000, 0, 1215, 2160],
             'candidates': [{'layout': 'full-bleed-9x16', 'fits': True, 'out_of_view_frames': 0, 'undetected_frames': 0},
                            {'layout': 'follow-and-widen', 'fits': False, 'out_of_view_frames': 3, 'undetected_frames': 0}]}
    PASSING_SUMMARY = {'out_of_view_frames': 0, 'unpicked_shots': [], 'undetected_frames': 0, 'passes': True}

    def judge(self, shot):
        with tempfile.TemporaryDirectory() as out:
            ftm._write(os.path.join(out, 'framing.json'), {'gate': dict(self.PASSING_SUMMARY), 'shots': [shot]})
            try:
                return ftm.gate({'out': out}), 0
            except SystemExit as raised:
                return None, raised.code

    def test_a_valid_shot_passes_and_a_rejected_alternative_is_not_counted_as_clipping(self):
        result, code = self.judge(dict(self.VALID))
        self.assertEqual(code, 0)
        self.assertTrue(result['passes'])
        self.assertEqual((result['out_of_view_frames'], result['undetected_frames'], result['unmeasured_shots']), (0, 0, []))

    def test_each_stale_summary_record_is_refused_with_its_own_reason(self):
        cases = {
            'shot clipping 2': (dict(self.VALID, out_of_view_frames=2), 'frames are out of view'),
            'picked null': (dict(self.VALID, picked=None), 'no layout was picked'),
            'frames 0': (dict(self.VALID, frames=0), 'no frame of the shot was measured'),
            'picked candidate fits false': (dict(self.VALID, candidates=[dict(self.VALID['candidates'][0], fits=False,
                                                                              out_of_view_frames=2)]), 'does not fit'),
            'explicit unknown 1': (dict(self.VALID, undetected_frames=1), 'sampled frames have no subject measurement'),
            'picked layout not among candidates': (dict(self.VALID, picked='stacked'), 'is not among its candidates'),
        }
        for name, (shot, why) in cases.items():
            with self.subTest(name):
                with tempfile.TemporaryDirectory() as out:
                    ftm._write(os.path.join(out, 'framing.json'), {'gate': dict(self.PASSING_SUMMARY), 'shots': [shot]})
                    with self.assertRaises(SystemExit) as raised:
                        ftm.gate({'out': out})
                    self.assertEqual(raised.exception.code, 1)
                    self.assertIn(why, ftm._shot_facts(shot)[3])

    def test_missing_measurements_are_counted_apart_from_observed_clipping(self):
        unmeasured = dict(self.VALID, id='unmeasured', frames=0)
        unknown = dict(self.VALID, id='unknown', undetected_frames=2)
        clipped = dict(self.VALID, id='clipped', out_of_view_frames=3)
        with tempfile.TemporaryDirectory() as out:
            ftm._write(os.path.join(out, 'framing.json'), {'gate': dict(self.PASSING_SUMMARY),
                                                         'shots': [dict(self.VALID), unmeasured, unknown, clipped]})
            with self.assertRaises(SystemExit):
                ftm.gate({'out': out})
        facts = {shot['id']: ftm._shot_facts(shot) for shot in (unmeasured, unknown, clipped)}
        self.assertEqual(facts['unmeasured'][:3], (0, 0, True))
        self.assertEqual(facts['unknown'][:3], (0, 2, False))
        self.assertEqual(facts['clipped'][:3], (3, 0, False))

    def test_a_summary_only_record_is_still_judged_by_its_summary(self):
        with tempfile.TemporaryDirectory() as out:
            ftm._write(os.path.join(out, 'framing.json'), {'gate': dict(self.PASSING_SUMMARY)})
            self.assertTrue(ftm.gate({'out': out})['passes'])


class LoadGate(unittest.TestCase):
    def test_a_load_spike_is_waited_out_not_refused(self):
        loads, waits = iter([130.0, 125.0, 60.0]), []
        clock = iter(range(0, 10000, 15))
        ftm._guard_load(loadavg=lambda: (next(loads),), sleep=waits.append, clock=lambda: next(clock))
        self.assertEqual(len(waits), 2)

    def test_a_load_that_stays_high_is_refused_after_the_wait(self):
        clock = iter(range(0, 100000, 600))
        with self.assertRaises(SystemExit):
            ftm._guard_load(loadavg=lambda: (150.0,), sleep=lambda s: None, clock=lambda: next(clock))


HD_W, HD_H = 1920, 1080
FILL = {'name': 'fill', 'aspect': 9 / 16, 'sizing': 'full-height'}
CAPPED = {'name': 'capped', 'sizing': 'at-max-zoom'}


def hd(layout, frames, edge=0.0):
    return ftm._candidate(layout, shot(frames), HD_W, HD_H, OUT_W, OUT_H, 0.08, 3, 1.25, edge=edge)


class TestAtMaxZoom(unittest.TestCase):
    def test_a_hd_source_cannot_fill_at_the_cap_and_its_fill_is_counted_as_out_of_view_only_by_zoom(self):
        c = hd(FILL, [[800, 300, 1000, 900]] * 6)
        self.assertFalse(c['fits'])
        self.assertEqual(c['zoom'], 1.778)
        self.assertEqual(c['out_of_view_frames'], 0)   # the body and swing are inside: only the enlargement refuses it

    def test_the_capped_window_shows_864_px_of_a_hd_source_at_1_25(self):
        c = hd(CAPPED, [[800, 300, 1000, 900]] * 6)
        self.assertTrue(c['fits'])
        self.assertEqual([round(v) for v in c['window'][2:]], [864, 1080])
        self.assertEqual(c['zoom'], 1.25)

    def test_a_4k_source_at_the_cap_fills_the_frame(self):
        c = ftm._candidate(CAPPED, shot([[1700, 600, 2100, 1800]] * 6), SRC_W, SRC_H, OUT_W, OUT_H, 0.08, 3, 1.25)
        self.assertTrue(c['fits'])
        self.assertEqual([round(v) for v in c['window'][2:]], [864, 1536])

    def test_a_swing_wider_than_the_capped_window_does_not_fit(self):
        self.assertFalse(hd(CAPPED, [[400, 300, 1400, 900]] * 6)['fits'])

    def test_the_edge_margin_keeps_a_box_off_the_window_edge(self):
        # 860 px of movement in an 864 px window fits with no margin and not with 4 % kept clear on each side
        self.assertTrue(hd(CAPPED, [[500, 300, 1360, 900]] * 3)['fits'])
        self.assertFalse(hd(CAPPED, [[500, 300, 1360, 900]] * 3, edge=0.04)['fits'])


class TestAtZoom(unittest.TestCase):
    def test_a_window_at_zoom_1_shows_the_source_pixel_for_pixel(self):
        c = hd({'name': 'native', 'sizing': 'at-zoom', 'zoom': 1.0}, [[800, 300, 1000, 900]] * 6)
        self.assertTrue(c['fits'])
        self.assertEqual([round(v) for v in c['window'][2:]], [1080, 1080])
        self.assertEqual(c['zoom'], 1.0)

    def test_a_zoom_over_the_upper_bound_is_refused(self):
        self.assertEqual(hd({'name': 'z', 'sizing': 'at-zoom', 'zoom': 1.5}, [[800, 300, 1000, 900]] * 6)['why'], 'zoom above 1.25')


class TestPan(unittest.TestCase):
    def moving(self):
        # a player who walks 900 px right over 3 s (one box a sixth of a second): no one place of an 864 px window holds him
        return [[300 + 50 * i, 300, 600 + 50 * i, 900] for i in range(19)]

    def test_without_pan_a_walk_does_not_fit(self):
        self.assertFalse(hd(CAPPED, self.moving())['fits'])

    def test_a_pan_follows_within_its_speed_and_holds_every_box(self):
        c = hd(dict(CAPPED, pan_max_per_s=0.2), self.moving())
        self.assertTrue(c['fits'])
        xs = [x for _, x in c['pan']]
        steps = [abs(b - a) for a, b in zip(xs, xs[1:])]
        self.assertLessEqual(max(steps), 0.2 * HD_W / 6 + 0.1)
        self.assertGreater(xs[-1], xs[0])

    def test_a_pan_too_slow_for_the_walk_does_not_fit(self):
        self.assertFalse(hd(dict(CAPPED, pan_max_per_s=0.02), self.moving())['fits'])

    def test_a_still_player_gets_no_pan(self):
        self.assertNotIn('pan', hd(dict(CAPPED, pan_max_per_s=0.2), [[800, 300, 1000, 900]] * 6))


class TestPick(unittest.TestCase):
    def test_pick_takes_the_first_fitting_layout_and_keeps_every_candidate(self):
        picked, candidates = ftm.pick(shot([[800, 300, 1000, 900]] * 6), (HD_W, HD_H),
                                      {'output': [OUT_W, OUT_H], 'layouts': [FILL, CAPPED], 'margin': 0.08,
                                       'follow_window_frames': 3, 'max_zoom': 1.25})
        self.assertEqual(picked['layout'], 'capped')
        self.assertEqual([c['layout'] for c in candidates], ['fill', 'capped'])


class TestReading(unittest.TestCase):
    """measure decodes a smaller copy of the recording when one is given, and the boxes come back in the original's pixels"""

    def setUp(self):
        self.sizes = {'orig': (1920, 1080), 'copy540': (960, 540), 'copy720': (1280, 720), 'square': (540, 540)}
        self.was = ftm.source_size
        ftm.source_size = lambda v: self.sizes[v]

    def tearDown(self):
        ftm.source_size = self.was

    def test_no_copy_reads_the_original_at_half(self):
        self.assertEqual(ftm.reading({'video': 'orig'}, 1920, 1080), ('orig', 960, 540, ftm.DETECT_SCALE))

    def test_a_copy_as_small_as_the_detect_size_is_read_at_its_own_size(self):
        self.assertEqual(ftm.reading({'video': 'orig', 'read': 'copy540'}, 1920, 1080), ('copy540', 960, 540, 0.5))
        self.assertEqual(ftm.reading({'video': 'orig', 'read': 'copy540'}, 3840, 2160), ('copy540', 960, 540, 0.25))

    def test_a_larger_copy_or_one_of_another_shape_is_not_read(self):
        self.assertEqual(ftm.reading({'video': 'orig', 'read': 'copy720'}, 1920, 1080)[0], 'orig')
        self.assertEqual(ftm.reading({'video': 'orig', 'read': 'square'}, 1920, 1080)[0], 'orig')

    def test_boxes_read_from_a_quarter_size_copy_are_in_source_pixels(self):
        class Boxes:
            def __init__(self, cls, xy):
                import numpy as np
                self.cls, self.xyxy = _T(np.array(cls, float)), _T(np.array(xy, float))

            def __len__(self):
                return len(self.cls.a)

        class _T:
            def __init__(self, a):
                self.a = a

            def cpu(self):
                return self

            def numpy(self):
                return self.a

        class R:
            boxes = Boxes([0], [[100, 50, 200, 250]])
        found = ftm.frame_boxes(R(), 0, 38, 0.2, 0.25, 400)
        self.assertEqual(found['subject'], [400.0, 200.0, 800.0, 1000.0])


class TestDevice(unittest.TestCase):
    def test_the_requests_device_wins(self):
        self.assertEqual(ftm.device_of({'device': 'cpu'}), 'cpu')

    def test_else_metal_when_torch_has_it_else_the_cpu(self):
        import types
        saved = sys.modules.get('torch')
        for has, want in ((True, 'mps'), (False, 'cpu')):
            sys.modules['torch'] = types.SimpleNamespace(backends=types.SimpleNamespace(
                mps=types.SimpleNamespace(is_available=lambda has=has: has)))
            self.assertEqual(ftm.device_of({}), want)
        sys.modules['torch'] = types.SimpleNamespace()
        self.assertEqual(ftm.device_of({}), 'cpu')
        if saved is None:
            del sys.modules['torch']
        else:
            sys.modules['torch'] = saved


if __name__ == '__main__':
    unittest.main()

