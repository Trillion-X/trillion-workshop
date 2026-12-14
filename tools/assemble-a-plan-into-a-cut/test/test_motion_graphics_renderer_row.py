#!/usr/bin/env python3
"""The cutter's overlay_renderer row for tool:render-a-motion-graphics-overlay (read-data/overlay-renderer-motion-graphics.json), run
against the real renderer on its made-up example look: no stand-in renderer. A drawn path (the arrow event) and the label that says it is a
drawing (a pill) reach transparent stills through the cutter's own graphics.Renderer; the row's id and time rules move a segment's events
to the cut's seconds. Run: python3 test/test_motion_graphics_renderer_row.py (needs Pillow, numpy and node)."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
TOOL = HERE.parent
WORKSHOP = str(TOOL.parent.parent)
sys.path[:0] = [str(HERE), str(TOOL / 'do-work'), str(TOOL / 'read-data')]

import cut  # noqa: E402
import graphics  # noqa: E402
from fill import Refused, bind  # noqa: E402

ROW_FILE = TOOL / 'read-data' / 'overlay-renderer-motion-graphics.json'
PATH = {'type': 'arrow', 'id': 'ball-path', 'from': [80, 280], 'to': [520, 90], 'bend': 70, 'at': 0.2,
        'why': 'the ball path drawn over his swing'}
LABEL = {'type': 'pill', 'id': 'drawing-label', 'text': 'drawing', 'size': 22, 'fill': '#ffffff', 'ink': '#000000', 'height': 38, 'pad_x': 14,
         'pos': [320, 250], 'anchor': 'center', 'at': 0.2, 'out': 1.8, 'fade_s': 0.1, 'why': 'says the path is a drawing, not a measurement'}


def row():
    return bind(json.loads(ROW_FILE.read_text()), str(ROW_FILE.parent), WORKSHOP)


class MotionGraphicsRow(unittest.TestCase):
    def renderer(self):
        return graphics.Renderer(row(), cut.rules_of({}, (640, 360)))

    def test_the_row_has_every_part_the_cutter_needs(self):
        self.renderer()  # Renderer refuses a row that lacks any part
        with self.assertRaisesRegex(Refused, 'overlay_renderer lacks'):
            graphics.Renderer({k: v for k, v in row().items() if k != 'specs'}, cut.rules_of({}, (640, 360)))

    def test_a_drawn_path_and_its_drawing_label_reach_a_transparent_still(self):
        r = self.renderer()
        with tempfile.TemporaryDirectory() as folder:
            spec = r.spec('measure', {'id': 'mg-measure', 'duration': 2.0, 'events': [PATH, LABEL]})
            out = r.render(Path(folder), spec, 'mg-measure', stills=[1.5])
            pngs = sorted(Path(out).glob('*.png'))
            self.assertEqual(len(pngs), 1, 'one still for one asked second')
            alpha = np.asarray(Image.open(pngs[0]).convert('RGBA'))[..., 3]
        self.assertEqual(alpha.shape, (360, 640), 'the still is the cut frame')
        ys, xs = np.where(alpha > 200)
        self.assertGreater(len(xs), 400, 'something opaque is drawn')
        axs = np.where(alpha.max(axis=0) > 200)[0]
        self.assertLess(axs.min(), 120, 'the path starts near its first point')
        self.assertGreater(axs.max(), 480, 'the path reaches its last point')
        with tempfile.TemporaryDirectory() as folder:
            alone = r.spec('measure', {'id': 'mg-label', 'duration': 2.0, 'events': [LABEL]})
            out = r.render(Path(folder), alone, 'mg-label', stills=[1.5])
            label = np.asarray(Image.open(sorted(Path(out).glob('*.png'))[0]).convert('RGBA'))[..., 3]
        cols = np.where(label.max(axis=0) > 200)[0]
        self.assertAlmostEqual((cols.min() + cols.max()) / 2, 320, delta=2, msg='the label sits at its centre')
        self.assertGreater(len(xs), int((label > 200).sum()), 'the path adds opaque pixels beyond the label')

    def test_nothing_is_drawn_before_the_path_starts(self):
        r = self.renderer()
        with tempfile.TemporaryDirectory() as folder:
            spec = r.spec('measure', {'id': 'mg-early', 'duration': 2.0, 'events': [PATH, LABEL]})
            out = r.render(Path(folder), spec, 'mg-early', stills=[0.05])
            alpha = np.asarray(Image.open(sorted(Path(out).glob('*.png'))[0]).convert('RGBA'))[..., 3]
        self.assertEqual(int(alpha.max()), 0)

    def test_a_segments_events_move_to_the_cuts_seconds_with_their_ids_prefixed(self):
        r = self.renderer()
        caption = {'type': 'boxed_words', 'id': 'cap', 'text': 'one two', 'times': [0.2, 0.6], 'ends': [0.5, 0.9], 'out': 1.2}
        moved = r.prefixed([PATH, caption, {'type': 'leave', 'id': 'gone', 'targets': ['ball-path'], 'at': 1.0}], 10.0, 'seg1')
        self.assertEqual([e['id'] for e in moved], ['seg1-ball-path', 'seg1-cap', 'seg1-gone'])
        self.assertEqual(moved[0]['at'], 10.2)
        self.assertEqual((moved[1]['times'], moved[1]['ends'], moved[1]['out']), ([10.2, 10.6], [10.5, 10.9], 11.2))
        self.assertEqual(moved[2]['targets'], ['seg1-ball-path'])


if __name__ == '__main__':
    unittest.main()
