"""caption-in-bars: on a shot fitted with bars a caption sits in a bar, never over the picture; on a shot that fills the frame it is not
judged. Run: python3 test/run_tests.py test_caption_in_bars.py"""
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'do-work'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_checks import Base, FPS, ctx_for, moving, write_overlay, write_video  # noqa: E402
from rendercheck.checks import caption_in_bars  # noqa: E402
from rendercheck.report import verdict  # noqa: E402

W, H = 108, 192
CAPTION = {'type': 'boxed_words', 'id': 'cap'}


def geometry(seconds, band):
    """one clip for the whole cut; band (top, bottom) in rows, or None for a picture that fills the frame"""
    top, bottom = band or (0, H)
    return {'frame': {'width': W, 'height': H}, 'clips': [{'id': 'c', 'at': 0, 'secs': seconds, 'output': {'x': 0, 'y': top, 'w': W, 'h': bottom - top}}]}


class CaptionInBars(Base):
    seconds = 2.0

    def cut(self, box, band, name='o', spec_extra=None, timeline=True):
        """a cut whose overlay shows one opaque caption box (rows y0:y1, columns x0:x1) the whole time, over a picture in `band`"""
        import cv2
        n = int(FPS * self.seconds)
        write_video(self.path('p.mp4'), [cv2.resize(f, (W, H)) for f in moving(n)])
        y0, y1, x0, x1 = box
        frames = []
        for _ in range(n):
            fr = np.zeros((H, W, 4), np.uint8)
            fr[y0:y1, x0:x1] = (255, 255, 255, 255)
            frames.append(fr)
        write_overlay(self.path(f'{name}.mov'), frames)
        kw = {'overlay': self.path(f'{name}.mov')}
        if timeline:
            with open(self.path(f'{name}-timeline.json'), 'w') as f:
                json.dump({'boxes': [{'id': 'cap-0-1', 't0': 0.0, 't1': self.seconds, 'box': [x0, y0, x1, y1]}]}, f)
            kw['timeline'] = self.path(f'{name}-timeline.json')
        spec = {'events': [CAPTION], 'canvas': [W, H], 'geometry': geometry(self.seconds, band), **(spec_extra or {})}
        return ctx_for(self.tmp, self.path('p.mp4'), spec, **kw)

    def test_a_caption_over_the_picture_of_a_shot_with_bars_fails_naming_its_rows(self):
        # Part 3's wide shot: the picture between rows 66 and 125 of 192 (656 to 1264 of 1920); the caption sat over it
        fs = caption_in_bars.run(self.cut((100, 110, 30, 78), (66, 125)))
        self.assertEqual(verdict(fs), 'FAIL')
        bad = [f for f in fs if f.status == 'FAIL'][0]
        self.assertEqual(bad.data['ink_rows'], [100, 110])
        self.assertEqual(bad.data['picture_rows'], [66, 125])
        self.assertEqual(bad.data['frames'], int(FPS * self.seconds))

    def test_a_caption_in_the_bar_passes(self):
        self.assertEqual(verdict(caption_in_bars.run(self.cut((40, 50, 30, 78), (66, 125), 'upper'))), 'PASS')
        self.assertEqual(verdict(caption_in_bars.run(self.cut((140, 150, 30, 78), (66, 125), 'lower'))), 'PASS')

    def test_a_caption_on_a_shot_that_fills_the_frame_is_not_judged(self):
        fs = caption_in_bars.run(self.cut((100, 110, 30, 78), None))
        self.assertEqual(verdict(fs), 'PASS')
        self.assertTrue(fs[0].data['empty_set'])

    def test_no_geometry_or_no_timeline_is_not_measured_never_passed(self):
        ctx = self.cut((100, 110, 30, 78), (66, 125), 'nogeo')
        del ctx.spec['geometry']
        fs = caption_in_bars.run(ctx)
        self.assertEqual(verdict(fs), 'WARN')
        self.assertTrue(fs[0].data['not_measured'])
        fs = caption_in_bars.run(self.cut((100, 110, 30, 78), (66, 125), 'notime', timeline=False))
        self.assertEqual(verdict(fs), 'WARN')

    def test_a_spec_with_no_caption_is_skipped(self):
        ctx = self.cut((100, 110, 30, 78), (66, 125), 'nocap')
        ctx.spec['events'] = [{'type': 'label', 'id': 'tag'}]
        self.assertIn('no event in the spec is a caption', caption_in_bars.needs(ctx))


if __name__ == '__main__':
    import unittest
    unittest.main()
