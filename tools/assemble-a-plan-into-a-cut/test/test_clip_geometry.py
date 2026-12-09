"""Tests of do-work/clip_geometry.py: the scale of a clip's picture in the frame, from made-up source sizes."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import clip_geometry as G  # noqa: E402

FRAME = {'width': 1920, 'height': 1080}
URL = 'http://127.0.0.1:1/r/1f:' + 'ab' * 32


def row(seg, w, h, mbps=50.0):
    return G.row({'id': '00', 'source': URL, **seg}, {'width': w, 'height': h, 'mbps': mbps}, FRAME)


class Scale(unittest.TestCase):
    def test_a_4k_source_fitted_in_the_frame_is_halved(self):
        r = row({'reframe': {'fill_mode': 'black'}}, 3840, 2160)
        self.assertEqual((r['scale'], r['effective_scale']), (0.5, 0.5))
        self.assertEqual(r['source'], '1f:' + 'ab' * 32)

    def test_a_small_source_is_enlarged_and_fitted_leaves_bars(self):
        r = row({'reframe': {'fill_mode': 'black'}}, 1280, 960)
        self.assertEqual(r['scale'], 1.125)
        self.assertEqual(r['output'], {'x': 240.0, 'y': 0.0, 'w': 1440.0, 'h': 1080.0})

    def test_a_cover_crop_to_a_vertical_window_of_a_1080p_source_enlarges_it(self):
        r = row({'reframe': {'aspect_w': 9, 'aspect_h': 16}}, 1920, 1080)
        self.assertEqual((r['crop']['w'], r['crop']['h']), (607.5, 1080.0))
        self.assertAlmostEqual(r['scale'], 1920 / 607.5, places=3, msg='the frame is 1920 wide: the window is stretched to it')

    def test_a_crop_rect_zooms_in_and_ken_burns_multiplies(self):
        r = row({'crop_rect': {'x': 0.25, 'y': 0.25, 'w': 0.5, 'h': 0.5}, 'ken_burns': {'zoom_from': 1, 'zoom_to': 1.04},
                 'reframe': {'fill_mode': 'black'}}, 1920, 1080)
        self.assertEqual(r['crop'], {'x': 480.0, 'y': 270.0, 'w': 960.0, 'h': 540.0})
        self.assertEqual((r['scale'], r['zoom'], r['effective_scale']), (2.0, 1.04, 2.08))

    def test_a_pixel_crop_and_a_plain_scale_stretch_to_the_taller_ratio(self):
        r = row({'crop': {'x': 10, 'y': 20, 'w': 960, 'h': 1080}}, 3840, 2160)
        self.assertEqual((r['crop']['x'], r['crop']['y'], r['scale']), (10.0, 20.0, 2.0))

    def test_a_segment_with_no_source_is_not_a_clip(self):
        edit = {'spine': {'segments': [{'id': 'a'}, {'id': 'b', 'source': URL, 'reframe': {'fill_mode': 'black'}}]}}
        out = G.geometry(edit, FRAME, probe=lambda s: {'width': 1920, 'height': 1080, 'mbps': 8.0})
        self.assertEqual([c['id'] for c in out['clips']], ['b'])

    def test_a_source_is_probed_once_and_rebase_swaps_the_stream(self):
        seen = []
        edit = {'spine': {'segments': [{'id': str(i), 'source': URL} for i in range(3)]}}
        G.geometry(edit, FRAME, probe=lambda s: seen.append(s) or {'width': 1920, 'height': 1080, 'mbps': 1}, rebase=('http://127.0.0.1:1/r/', 'http://127.0.0.1:2/q/'))
        self.assertEqual(seen, ['http://127.0.0.1:2/q/1f:' + 'ab' * 32])


if __name__ == '__main__':
    unittest.main()


class Placed(unittest.TestCase):
    def test_each_clip_carries_its_place_on_the_spine_from_the_frames_before_it(self):
        edit = {'encode': {'fps': '30/1'}, 'spine': {'segments': [
            {'id': '00', 'source': URL, 'frames': 60, 'reframe': {'fill_mode': 'blur'}},
            {'id': '00b', 'kind': 'card', 'frames': 15},
            {'id': '01', 'source': URL, 'frames': 45}]}}
        g = G.geometry(edit, FRAME, probe=lambda s: {'width': 1920, 'height': 1080, 'mbps': 50.0})
        self.assertEqual([(c['id'], c['at'], c['secs']) for c in g['clips']], [('00', 0.0, 2.0), ('01', 2.5, 1.5)])

    def test_a_segment_without_frames_leaves_the_rest_unplaced(self):
        edit = {'encode': {'fps': 30}, 'spine': {'segments': [{'id': '00', 'source': URL}, {'id': '01', 'source': URL, 'frames': 30}]}}
        g = G.geometry(edit, FRAME, probe=lambda s: {'width': 1920, 'height': 1080, 'mbps': 50.0})
        self.assertTrue(all('at' not in c for c in g['clips']), g['clips'])


class OneCellSplit(unittest.TestCase):
    def test_a_split_of_one_fitted_cell_is_a_row_with_its_inner_box_and_a_split_of_two_has_none(self):
        portrait = {'width': 1080, 'height': 1920}
        fit = {'fill': 'blur', 'cell': [1080, 1920], 'inner': {'x': 0, 'y': 960, 'w': 1080, 'h': 960}}
        edit = {'encode': {'fps': '30/1'}, 'spine': {'segments': [
            {'id': '02:before', 'source': URL, 'frames': 86},
            {'id': '02:cut-away', 'kind': 'split', 'frames': 18, 'sources': [{'source': URL, 'in': 2.9, 'crop': {'x': 0, 'y': 960, 'w': 1080, 'h': 960}, 'fit': fit}]},
            {'id': 'pair', 'kind': 'split', 'frames': 30, 'sources': [{'source': URL}, {'source': URL}]}]}}
        g = G.geometry(edit, portrait, probe=lambda s: {'width': 1080, 'height': 1920, 'mbps': 4.4})
        self.assertEqual([c['id'] for c in g['clips']], ['02:before', '02:cut-away'])
        cell = g['clips'][1]
        self.assertEqual((cell['at'], cell['secs'], cell['scale']), (2.8667, 0.6, 1.0))
        self.assertEqual(cell['output'], {'x': 0.0, 'y': 960.0, 'w': 1080.0, 'h': 960.0})
        self.assertEqual(cell['crop'], {'x': 0.0, 'y': 960.0, 'w': 1080.0, 'h': 960.0})
