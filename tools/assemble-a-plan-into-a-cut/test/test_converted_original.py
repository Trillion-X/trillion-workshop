"""Tests of do-work/converted_original.py: where a converted span's original sound is."""
import os
import sys
import unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, '..', 'do-work'), os.path.join(HERE, '..', 'read-data')]
import converted_original as C  # noqa: E402
from spans import span_key  # noqa: E402

SEG = {'kind': 'reply', 'clip': 'C1', 'from': 10.0, 'to': 12.0}
IDENT = '1f:' + 'ab' * 32


class Plan:
    folder = Path('/plans/piece')


class Marks(unittest.TestCase):
    def test_a_recording_is_named_by_identity_at_the_source_second_of_the_placements_in(self):
        m = C.marks(Plan, SEG, {}, f'http://127.0.0.1:5/r/{IDENT}', 0.11, 9.89)
        self.assertEqual(m, {'converted_voice': True, 'original': {'identity': IDENT, 'in': 10.0}})

    def test_a_graded_original_file_the_row_names_is_used_at_no_cost(self):
        grades = {span_key(SEG): {'original_audio': 'audio/orig/C1.wav', 'original_audio_from': 9.0}}
        m = C.marks(Plan, SEG, grades, f'http://127.0.0.1:5/r/{IDENT}', 0.11, 9.89)
        self.assertEqual(m['original'], {'file': '/plans/piece/audio/orig/C1.wav', 'in': 1.0, 'recording': IDENT}, 'the recording is named so its kept word times can be found')

    def test_a_source_that_is_a_path_is_named_by_file(self):
        self.assertEqual(C.marks(Plan, SEG, None, '/media/a.mp4', 0, 10.0)['original'], {'file': '/media/a.mp4', 'in': 10.0})


class Recording(unittest.TestCase):
    def test_a_placement_names_its_recording_and_the_source_second(self):
        self.assertEqual(C.recording(f'http://127.0.0.1:5/r/{IDENT}', 0.11, 9.89), {'recording': {'identity': IDENT, 'in': 10.0}})

    def test_a_path_names_none(self):
        self.assertEqual(C.recording('/media/a.mp4', 0, 1.0), {})


class PictureOver(unittest.TestCase):
    def test_each_span_of_a_line_names_its_recording_start_and_seconds(self):
        other = '1f:' + 'cd' * 32
        spans = [{'clip': 'A', 'from': 44.4, 'to': 48.25}, {'clip': 'B', 'from': 0.0}]
        out = C.picture_over(spans, [3.85, 9.25], {'A': f'http://127.0.0.1:5/r/{IDENT}', 'B': f'http://127.0.0.1:5/r/{other}'})
        self.assertEqual(out, [{'recording': {'identity': IDENT, 'in': 44.4}, 'at': 0.0, 'secs': 3.85},
                               {'recording': {'identity': other, 'in': 0.0}, 'at': 3.85, 'secs': 9.25}])

    def test_a_clip_that_is_a_path_names_none_but_keeps_the_clock(self):
        spans = [{'clip': 'A', 'from': 1.0, 'to': 2.0}, {'clip': 'B', 'from': 0.0}]
        out = C.picture_over(spans, [1.0, 2.0], {'A': '/m/a.mp4', 'B': f'http://x/{IDENT}'})
        self.assertEqual([(x['at'], x['secs']) for x in out], [(1.0, 2.0)])


if __name__ == '__main__':
    unittest.main()
