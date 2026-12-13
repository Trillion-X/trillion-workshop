"""caption-size: a caption is drawn at the style's kept box height scaled to the frame, in a preview as in the render; one drawn at another size
fails, in the frames where it does. The known bad case is the forehand short's preview of Dec 9 2026, whose captions were drawn massively larger than
the style. Run: python3 test/run_tests.py test_caption_size.py"""
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'do-work'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_checks import Base, FPS, ctx_for, moving, write_overlay, write_video  # noqa: E402
from rendercheck.checks import caption_size  # noqa: E402
from rendercheck.report import verdict  # noqa: E402

CAPTION = {'type': 'boxed_words', 'id': 'cap'}


class CaptionSize(Base):
    seconds = 2.0

    def cut(self, spec_events, box_rows_by_frame, size=(108, 192), name='o', timeline=None):
        """A cut `size` (w, h) and an overlay of the same size whose every frame has an opaque box spanning the rows (y0, y1) the function gives."""
        import cv2
        w, h = size
        n = int(FPS * self.seconds)
        write_video(self.path(f'{name}.mp4'), [cv2.resize(f, (w, h)) for f in moving(n)])
        frames = []
        for i in range(n):
            fr = np.zeros((h, w, 4), np.uint8)
            rows = box_rows_by_frame(i)
            if rows:
                fr[rows[0]:rows[1], w // 4:3 * w // 4] = (255, 255, 255, 255)
            frames.append(fr)
        write_overlay(self.path(f'{name}.mov'), frames)
        kw = {'overlay': self.path(f'{name}.mov')}
        if timeline:
            with open(self.path('timeline.json'), 'w') as f:
                json.dump(timeline, f)
            kw['timeline'] = self.path('timeline.json')
        return ctx_for(self.tmp, self.path(f'{name}.mp4'), {'events': spec_events}, **kw)

    def test_a_box_at_the_kept_height_passes(self):
        # kept height at 192 rows: 96 x 192 / 1920 = 9.6 rows; 10 rows is within 10 percent
        fs = caption_size.run(self.cut([CAPTION], lambda i: (80, 90)))
        self.assertEqual(verdict(fs), 'PASS')
        self.assertIn('within 10%', fs[0].message)

    def test_a_box_far_larger_than_the_style_fails_naming_its_height_and_times(self):
        fs = caption_size.run(self.cut([CAPTION], lambda i: (60, 85)))
        self.assertEqual(verdict(fs), 'FAIL')
        bad = [f for f in fs if f.status == 'FAIL'][0]
        self.assertEqual(bad.data['height_px_min'], 25.0)
        self.assertEqual(bad.data['kept_px'], 9.6)
        self.assertEqual(bad.data['frames'], int(FPS * self.seconds))
        self.assertEqual((bad.t, bad.t_end), (0.0, self.seconds))

    def test_the_same_share_of_the_frame_passes_at_a_smaller_canvas_and_a_larger_one(self):
        # the preview (half the rows) holds the style scaled with it: 5 rows at 96 rows, 10 at 192, 20 at 384
        self.assertEqual(verdict(caption_size.run(self.cut([CAPTION], lambda i: (40, 45), (54, 96), 'small'))), 'PASS')
        self.assertEqual(verdict(caption_size.run(self.cut([CAPTION], lambda i: (160, 180), (216, 384), 'large'))), 'PASS')

    def test_a_caption_that_did_not_scale_with_the_canvas_fails_in_the_smaller_preview(self):
        # the render's 10 rows of 192 drawn unscaled on a 96-row preview are twice the kept 4.8 rows
        self.assertEqual(verdict(caption_size.run(self.cut([CAPTION], lambda i: (40, 50), (54, 96), 'unscaled'))), 'FAIL')

    def test_a_ten_percent_error_is_allowed_and_a_twenty_percent_error_is_not(self):
        # kept 19.2 rows at 384: 21 rows is 9 percent over, 24 rows is 25 percent over
        self.assertEqual(verdict(caption_size.run(self.cut([CAPTION], lambda i: (100, 121), (216, 384), 'near'))), 'PASS')
        self.assertEqual(verdict(caption_size.run(self.cut([CAPTION], lambda i: (100, 124), (216, 384), 'far'))), 'FAIL')

    def test_only_the_frames_that_are_the_wrong_size_fail(self):
        n = int(FPS * self.seconds)
        fs = caption_size.run(self.cut([CAPTION], lambda i: (80, 90) if i < n // 2 else (60, 85)))
        bad = [f for f in fs if f.status == 'FAIL']
        self.assertEqual(len(bad), 1)
        self.assertEqual(bad[0].data['frames'], n - n // 2)
        self.assertAlmostEqual(bad[0].t, (n // 2) / FPS, places=3)

    def test_another_graphic_in_other_rows_is_not_a_caption_and_no_timeline_is_not_measured(self):
        events = [CAPTION, {'type': 'label', 'id': 'tag'}]
        ctx = self.cut(events, lambda i: (80, 90))
        fs = caption_size.run(ctx)
        self.assertEqual(verdict(fs), 'WARN')
        self.assertTrue(fs[0].data['not_measured'])
        timeline = {'boxes': [{'id': 'cap-0-1', 't0': 0.0, 't1': self.seconds, 'box': [27, 80, 81, 90]}]}
        self.assertEqual(verdict(caption_size.run(self.cut(events, lambda i: (80, 90), name='timed', timeline=timeline))), 'PASS')

    def test_a_spec_with_no_events_is_skipped_and_a_plain_video_is_an_empty_set(self):
        self.assertIn('names no events', caption_size.needs(self.cut([], lambda i: (80, 90))))
        write_video(self.path('plain.mp4'), moving(int(FPS)))
        plain = ctx_for(self.tmp, self.path('plain.mp4'), {})
        self.assertTrue(plain.plain)
        self.assertIsNotNone(caption_size.needs(plain))

    def test_no_caption_drawn_is_an_empty_set(self):
        fs = caption_size.run(self.cut([CAPTION], lambda i: None))
        self.assertEqual(verdict(fs), 'PASS')
        self.assertTrue(fs[0].data['empty_set'])


if __name__ == '__main__':
    import unittest
    unittest.main()
