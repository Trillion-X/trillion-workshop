"""Word starts and ends must move together from a segment to the cut clock."""
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'do-work'), str(HERE.parent / 'read-data')]
import graphics
from fill import Refused
from fixture_world import fake_renderer_row


class RendererClockTests(unittest.TestCase):
    def test_a_stale_row_refuses_instead_of_drawing_caption_ends_on_the_wrong_clock(self):
        row = fake_renderer_row()
        renderer = graphics.Renderer(row, {})
        event = {'id': 'caption', 'type': 'boxed_words', 'times': [.1, .3], 'ends': [.2, .4], 'out': .6}
        with self.assertRaisesRegex(Refused, 'word times and ends together'):
            renderer.prefixed([event], 40, 'last')

    def test_a_complete_contract_preserves_start_end_pairs_and_input_data(self):
        row = fake_renderer_row()
        row['time_fields']['lists'].append('ends')
        renderer = graphics.Renderer(row, {})
        event = {'id': 'caption', 'type': 'boxed_words', 'times': [.1, .3], 'ends': [.2, .4], 'out': .6}
        (moved,) = renderer.prefixed([event], 40, 'last')
        self.assertEqual(moved['times'], [40.1, 40.3])
        self.assertEqual(moved['ends'], [40.2, 40.4])
        self.assertEqual(moved['out'], 40.6)
        self.assertEqual(event['ends'], [.2, .4])


if __name__ == '__main__':
    unittest.main()
