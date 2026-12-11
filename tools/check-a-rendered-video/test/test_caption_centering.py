"""caption-centering: a caption meant to sit centred has the middle of its drawn box at half the frame's width; a graphic meant to sit off
centre is never judged. Run: python3 test/run_tests.py test_caption_centering.py"""
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'do-work'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_checks import Base, FPS, ctx_for, moving, write_overlay, write_video  # noqa: E402
from rendercheck.checks import caption_centering  # noqa: E402
from rendercheck.report import verdict  # noqa: E402

W, H = 108, 192      # centre column 54
CAPTION = {'type': 'boxed_words', 'id': 'cap'}


class CaptionCentering(Base):
    seconds = 2.0

    def cut(self, spec_events, boxes_by_frame, name='o', timeline=None):
        """A cut and an overlay whose every frame has the given opaque boxes (rows y0:y1, columns x0:x1)."""
        import cv2
        n = int(FPS * self.seconds)
        write_video(self.path('p.mp4'), [cv2.resize(f, (W, H)) for f in moving(n)])
        frames = []
        for i in range(n):
            fr = np.zeros((H, W, 4), np.uint8)
            for y0, y1, x0, x1 in boxes_by_frame(i):
                fr[y0:y1, x0:x1] = (255, 255, 255, 255)
            frames.append(fr)
        write_overlay(self.path(f'{name}.mov'), frames)
        kw = {'overlay': self.path(f'{name}.mov')}
        if timeline:
            with open(self.path('timeline.json'), 'w') as f:
                json.dump(timeline, f)
            kw['timeline'] = self.path('timeline.json')
        return ctx_for(self.tmp, self.path('p.mp4'), {'events': spec_events}, **kw)

    def test_a_centred_box_passes(self):
        fs = caption_centering.run(self.cut([CAPTION], lambda i: [(80, 100, 30, 78)]))
        self.assertEqual(verdict(fs), 'PASS')
        self.assertIn('within 1px', fs[0].message)

    def test_a_left_shifted_box_fails_naming_its_offset_and_times(self):
        fs = caption_centering.run(self.cut([CAPTION], lambda i: [(80, 100, 20, 68)]))
        self.assertEqual(verdict(fs), 'FAIL')
        bad = [f for f in fs if f.status == 'FAIL'][0]
        self.assertEqual(bad.data['offset_px_min'], -10.0)
        self.assertEqual(bad.data['offset_px_max'], -10.0)
        self.assertEqual(bad.data['frames'], int(FPS * self.seconds))
        self.assertEqual((bad.t, bad.t_end), (0.0, self.seconds))
        self.assertIn('-10.0', bad.message)

    def test_one_pixel_is_allowed_and_two_fail(self):
        self.assertEqual(verdict(caption_centering.run(self.cut([CAPTION], lambda i: [(80, 100, 31, 79)], 'one'))), 'PASS')
        self.assertEqual(verdict(caption_centering.run(self.cut([CAPTION], lambda i: [(80, 100, 32, 80)], 'two'))), 'FAIL')

    def test_only_the_frames_that_drift_fail(self):
        n = int(FPS * self.seconds)
        fs = caption_centering.run(self.cut([CAPTION], lambda i: [(80, 100, 30, 78) if i < n // 2 else (80, 100, 22, 70)]))
        bad = [f for f in fs if f.status == 'FAIL']
        self.assertEqual(len(bad), 1)
        self.assertEqual(bad[0].data['frames'], n - n // 2)
        self.assertAlmostEqual(bad[0].t, (n // 2) / FPS, places=3)

    def test_a_graphic_meant_off_centre_is_not_judged(self):
        # a label of another type sits at the left, in rows apart from the caption; the timeline says where the caption's rows are
        events = [CAPTION, {'type': 'label', 'id': 'tag'}]
        timeline = {'boxes': [{'id': 'cap-0-1', 't0': 0.0, 't1': self.seconds, 'box': [30, 80, 78, 100]}]}
        ctx = self.cut(events, lambda i: [(80, 100, 30, 78), (20, 30, 5, 40)], timeline=timeline)
        self.assertEqual(verdict(caption_centering.run(ctx)), 'PASS')
        # the same caption drifting left still fails while the label is left alone
        ctx = self.cut(events, lambda i: [(80, 100, 20, 68), (20, 30, 5, 40)], 'drift', timeline=timeline)
        self.assertEqual(verdict(caption_centering.run(ctx)), 'FAIL')

    def test_other_graphics_and_no_timeline_is_not_measured_not_passed(self):
        ctx = self.cut([CAPTION, {'type': 'label', 'id': 'tag'}], lambda i: [(80, 100, 20, 68), (20, 30, 5, 40)])
        fs = caption_centering.run(ctx)
        self.assertEqual(verdict(fs), 'WARN')
        self.assertTrue(fs[0].data['not_measured'])

    def test_a_caption_set_off_centre_by_its_event_is_not_judged(self):
        ctx = self.cut([dict(CAPTION, align='left')], lambda i: [(80, 100, 5, 53)])
        self.assertIn('no event in the spec is a centred caption', caption_centering.needs(ctx))

    def test_a_spec_with_no_events_is_skipped_and_a_plain_video_is_an_empty_set(self):
        ctx = self.cut([], lambda i: [(80, 100, 20, 68)])
        self.assertIn('names no events', caption_centering.needs(ctx))
        write_video(self.path('plain.mp4'), moving(int(FPS)))
        plain = ctx_for(self.tmp, self.path('plain.mp4'), {})
        self.assertTrue(plain.plain)
        self.assertIsNotNone(caption_centering.needs(plain))


if __name__ == '__main__':
    import unittest
    unittest.main()
