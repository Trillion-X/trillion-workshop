"""A credit must finish its real fade before the final picture frame, not at duration."""
import ast
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

from PIL import Image

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / 'do-work'), str(HERE.parent / 'read-data'),
                str(HERE.parents[1] / 'render-a-motion-graphics-overlay' / 'do-work')]
import cut
from fill import Refused
# Exercise the renderer's actual fade function without importing unrelated video
# decoders (OpenCV) or a font/recipe setup. The sprite shell only retains dynamic.
class Sprite:
    def __init__(self, *args, **kwargs):
        pass


pill = HERE.parents[1] / 'render-a-motion-graphics-overlay/do-work/overlay/events/pill.py'
tree = ast.parse(pill.read_text())
fade_code = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'fading'], type_ignores=[])
scope = {'SmoothSprite': Sprite}
exec(compile(fade_code, str(pill), 'exec'), scope)
fading = scope['fading']


class FinalCreditTests(unittest.TestCase):
    def devices(self):
        return {'credit': {'event': {'type': 'pill', 'id': {'fill': 'id'}, 'text': {'fill': 'text'},
                 'at': {'fill': 'at'}, 'out': {'fill': 'out'}, 'fade_s': .2}}}

    def alpha(self, event, cut_at, sample):
        sprites = []
        builder = SimpleNamespace(add=sprites.append)
        fading(builder, 'credit', Image.new('RGBA', (40, 20), (10, 150, 20, 255)), 0, 0,
               cut_at + event['at'], cut_at + event['out'], event['fade_s'], 80)
        image, _, _ = sprites[0].dynamic(sample)
        return image.getchannel('A').getextrema()[1] if image else 0

    def test_actual_pill_fade_clears_final_frame_at_30_and_ntsc_rates(self):
        start, seconds = 40.9, 2.8
        windows = [({'clip': 'reference', 'credit': 'Credited footage'}, seconds)]
        for frame_s in (1 / 30, 1001 / 24000):
            last = start + seconds - frame_s
            (before,) = cut.credits(self.devices(), windows, 8, start)
            self.assertGreater(self.alpha(before, start, last), 8, 'the real pill reproduces the old final-frame failure')
            (after,) = cut.credits(self.devices(), windows, 8, start, clear_by=last)
            self.assertEqual(after['fade_s'], .2, 'preserve the requested fade')
            self.assertEqual(self.alpha(after, start, last), 0)
            self.assertEqual(self.alpha(after, start, last - .3), 255, 'the credit is still fully visible before its exit')

    def test_end_margin_is_honored_and_earlier_credit_windows_remain_unchanged(self):
        window = [({'clip': 'reference', 'credit': 'Credited footage'}, 2.8)]
        before = cut.credits(self.devices(), window, 0, 0)
        self.assertEqual(cut.credits(self.devices(), window, 0, 0, clear_by=42), before)
        (after,) = cut.credits(self.devices(), window, 8, 40.9, clear_by=43.7 - 1 / 30 - .15)
        self.assertLessEqual(40.9 + after['out'] + after['fade_s'], 43.7 - 1 / 30 - .15)

    def test_an_impossible_credit_window_refuses_instead_of_dropping_credit(self):
        with self.assertRaisesRegex(Refused, 'no time before'):
            cut.credits(self.devices(), [({'clip': 'reference', 'credit': 'Credited footage'}, .2)], 8, 43.7, clear_by=43.6)


if __name__ == '__main__':
    unittest.main()
