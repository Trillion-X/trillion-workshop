"""safe-zone: text, labels and graphics laid over a portrait picture stay inside the platforms' safe zone; the picture itself is never
judged, so a picture that fills the frame passes. Run: python3 test/run_tests.py test_safe_zone.py"""
import json
import os
import sys
import unittest

import cv2
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'do-work'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_checks import Base, FPS, ctx_for, moving, write_overlay, write_video  # noqa: E402
from rendercheck.checks import safe_zone  # noqa: E402
from rendercheck.report import verdict  # noqa: E402

W, H = 108, 192      # a 1080x1920 short at a tenth: the limits' zone (x 120..780, y 288..1130 of 1080x1920) is x 12..78, y 28.8..113 here


def portrait(n):
    """A picture that fills the whole portrait frame and moves, bright to its edges."""
    return [cv2.resize(f, (W, H)) for f in moving(n)]


def mark(path, size=14):
    """A red cross on a see-through square, like a short's wrong-way mark."""
    img = np.zeros((size, size, 4), np.uint8)
    cv2.line(img, (1, 1), (size - 2, size - 2), (0, 0, 255, 255), 3)
    cv2.line(img, (size - 2, 1), (1, size - 2), (0, 0, 255, 255), 3)
    cv2.imwrite(path, img)
    return path


def burn(frames, png, x, y):
    """The picture with the image laid at x, y, as video-compose's overlay filter lays it."""
    img = cv2.imread(png, cv2.IMREAD_UNCHANGED)
    a = img[:, :, 3:4].astype(np.float32) / 255
    rgb = img[:, :, 2::-1].astype(np.float32)
    out = []
    for f in frames:
        g = f.astype(np.float32).copy()
        h, w = img.shape[:2]
        g[y:y + h, x:x + w] = g[y:y + h, x:x + w] * (1 - a) + rgb * a
        out.append(g.clip(0, 255).astype(np.uint8))
    return out


class SafeZone(Base):
    seconds = 2.0

    def cut_with_image(self, x, y):
        n = int(FPS * self.seconds)
        png = mark(self.path('cross.png'))
        write_video(self.path('cut.mp4'), burn(portrait(n), png, x, y))
        edit = {'encode': {'width': W, 'height': H}, 'image_overlays': [{'image_path': png, 'x': x, 'y': y, 'start': 0, 'end': self.seconds}]}
        with open(self.path('edit.json'), 'w') as f:
            json.dump(edit, f)
        return ctx_for(self.tmp, self.path('cut.mp4'), {})

    def test_an_image_under_the_top_interface_fails_measured_in_the_frame(self):
        ctx = self.cut_with_image(4, 4)
        self.assertIsNotNone(ctx.composition, 'edit.json beside the cut is the edit it was rendered from')
        fs = safe_zone.run(ctx)
        self.assertEqual(verdict(fs), 'FAIL')
        bad = [f for f in fs if f.status == 'FAIL'][0]
        self.assertEqual([u.split(' ')[0] for u in bad.data['under']], ['left_band', 'top_band'])
        self.assertIn('found in the frame', bad.data['how'])
        self.assertIn('cross.png', bad.message)

    def test_an_image_inside_the_zone_passes(self):
        fs = safe_zone.run(self.cut_with_image(40, 60))
        self.assertEqual(verdict(fs), 'PASS')
        self.assertTrue(any('is inside the safe rectangle' in f.message for f in fs))

    def test_a_picture_that_fills_the_frame_is_never_judged(self):
        n = int(FPS * self.seconds)
        write_video(self.path('plain.mp4'), portrait(n))
        ctx = ctx_for(self.tmp, self.path('plain.mp4'), {})
        self.assertTrue(ctx.plain)
        self.assertIsNotNone(safe_zone.needs(ctx), 'nothing is laid over the picture: an empty set, never a failure')
        # a full-frame see-through sheet laid over the picture on purpose is left out; a label inside the zone passes
        sheet = np.zeros((H, W, 4), np.uint8)
        sheet[:, :] = (200, 200, 200, 255)
        sheet[60:70, 30:60] = (255, 255, 255, 255)
        write_overlay(self.path('overlay.mov'), [sheet] * n)
        ctx = ctx_for(self.tmp, self.path('plain.mp4'), {}, overlay=self.path('overlay.mov'))
        self.assertEqual(verdict(safe_zone.run(ctx)), 'PASS')

    def test_a_drawn_label_in_the_bottom_band_fails_and_one_inside_passes(self):
        n = int(FPS * self.seconds)
        write_video(self.path('p.mp4'), portrait(n))
        for name, rows, want in (('low', (150, 170), 'FAIL'), ('mid', (60, 80), 'PASS')):
            fr = np.zeros((H, W, 4), np.uint8)
            fr[rows[0]:rows[1], 30:70] = (255, 255, 255, 255)
            write_overlay(self.path(f'{name}.mov'), [fr] * n)
            fs = safe_zone.run(ctx_for(self.tmp, self.path('p.mp4'), {}, overlay=self.path(f'{name}.mov')))
            self.assertEqual(verdict(fs), want, name)
            if want == 'FAIL':
                self.assertIn('bottom_band', [f for f in fs if f.status == 'FAIL'][0].data['under'][0])

    def test_a_drawn_caption_past_the_safe_rectangle_fails_by_its_pixels_even_where_no_covered_area_reaches(self):
        # v30, Dec 9 2026: a caption box at x 229..850, y 406..510 of 1080x1920 reached into no covered rectangle (the right band starts at
        # x 885, the action column at y 840) and passed, while it sat past the rectangle's x 780
        n = int(FPS * self.seconds)
        write_video(self.path('p.mp4'), portrait(n))
        fr = np.zeros((H, W, 4), np.uint8)
        fr[41:51, 23:85] = (255, 255, 255, 255)
        write_overlay(self.path('wide.mov'), [fr] * n)
        fs = safe_zone.run(ctx_for(self.tmp, self.path('p.mp4'), {}, overlay=self.path('wide.mov')))
        self.assertEqual(verdict(fs), 'FAIL')
        bad = [f for f in fs if f.status == 'FAIL'][0]
        self.assertIn('leaves the safe rectangle', bad.message)
        self.assertEqual(bad.data['under'], [], 'it reaches into no covered rectangle and still fails')
        fr[41:51, 23:85] = 0
        fr[41:51, 23:78] = (255, 255, 255, 255)      # the same caption held inside x 120..780
        write_overlay(self.path('held.mov'), [fr] * n)
        self.assertEqual(verdict(safe_zone.run(ctx_for(self.tmp, self.path('p.mp4'), {}, overlay=self.path('held.mov')))), 'PASS')

    def test_a_mark_not_in_the_frame_is_judged_where_the_renderer_holds_it_inside_the_edits_zone(self):
        # a preview drawn without its image layers: the cross asked at x 60 of 1080 is laid by video-compose at x 120, the zone's left edge
        n = int(FPS * self.seconds)
        png = mark(self.path('cross.png'))
        write_video(self.path('cut.mp4'), portrait(n))
        edit = {'encode': {'width': W, 'height': H}, 'image_overlays': [{'image_path': png, 'x': 6, 'y': 30, 'start': 0, 'end': self.seconds}]}
        with open(self.path('edit.json'), 'w') as f:
            json.dump(edit, f)
        fs = safe_zone.run(ctx_for(self.tmp, self.path('cut.mp4'), {}))
        self.assertEqual(verdict(fs), 'FAIL', 'with no zone of its own the edit is judged at the box it asks for')
        edit['safe_zone'] = {'x0': 120, 'x1': 780, 'y0': 288, 'y1': 1130, 'frame': {'width': 1080, 'height': 1920}}
        with open(self.path('edit.json'), 'w') as f:
            json.dump(edit, f)
        fs = safe_zone.run(ctx_for(self.tmp, self.path('cut.mp4'), {}))
        self.assertEqual(verdict(fs), 'PASS')
        self.assertIn("held inside the edit's own safe_zone", fs[0].data['how'])

    def test_a_landscape_cut_is_not_a_vertical_platform_piece(self):
        n = int(FPS * self.seconds)
        write_video(self.path('wide.mp4'), [cv2.resize(f, (H, W)) for f in moving(n)])
        fr = np.zeros((W, H, 4), np.uint8)
        fr[2:12, 2:40] = (255, 255, 255, 255)      # a label in what would be the top band of a portrait picture
        write_overlay(self.path('wide.mov'), [fr] * n)
        reason = safe_zone.needs(ctx_for(self.tmp, self.path('wide.mp4'), {}, overlay=self.path('wide.mov')))
        self.assertTrue(reason.startswith(safe_zone.EMPTY_SET), reason)

    def test_text_is_judged_by_the_edits_own_zone(self):
        n = int(FPS * self.seconds)
        write_video(self.path('cut.mp4'), portrait(n))
        text = {'encode': {'width': W, 'height': H}, 'text_overlays': [{'text': 'Part 1', 'x': 0, 'y': 0, 'start': 0, 'end': 1}]}
        with open(self.path('edit.json'), 'w') as f:
            json.dump(text, f)
        fs = safe_zone.run(ctx_for(self.tmp, self.path('cut.mp4'), {}))
        self.assertEqual(verdict(fs), 'WARN')
        self.assertTrue(fs[0].data.get('not_measured'))
        text['safe_zone'] = {'x0': 120, 'x1': 780, 'y0': 288, 'y1': 1130, 'frame': {'width': 1080, 'height': 1920}}      # the all-vertical-platforms rectangle
        with open(self.path('edit.json'), 'w') as f:
            json.dump(text, f)
        self.assertEqual(verdict(safe_zone.run(ctx_for(self.tmp, self.path('cut.mp4'), {}))), 'PASS')


if __name__ == '__main__':
    unittest.main()
