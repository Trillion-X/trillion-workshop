"""framing.frame_clips keeps each moving clip's crop choice as a fact: a second build with the same rows reads it and draws nothing,
and the same choice is made; a changed rule row is another key and is chosen again. The choices of many clips are made at once."""
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))
sys.path.insert(0, str(HERE.parent / 'read-data'))
sys.path.insert(0, str(HERE))

import framing  # noqa: E402
from test_framing import FRAME, READER, RULE, SIZES, Plan, clip  # noqa: E402
from test_kept_facts import STORE  # noqa: E402


class KeptChoice(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work = Path(self.tmp.name)
        script = self.work / 'store.py'
        script.write_text(STORE)
        self.facts = {'sql': [sys.executable, '-I', str(script), str(self.work / 'rows.json')], 'database': 'x', 'table': 'recording_facts'}
        self.measured, self.drawn = [], []
        saved = framing.MEASURE, framing.DETAIL
        framing.MEASURE = lambda reader, source, windows, work: (self.measured.append(source),
                                                                 {p: [{'t': k / 6, 'box': [800, 360, 1200, 770], 'subject': [800, 360, 1200, 770]} for k in range(12)] for p in windows})[1]
        framing.DETAIL = self.detail
        self.addCleanup(lambda: (setattr(framing, 'MEASURE', saved[0]), setattr(framing, 'DETAIL', saved[1])))

    def detail(self, source, chain, times, boxes, frame, band_from, perceptual=False):
        self.drawn.append(chain)
        return [{'hf_share': 0.0050, 'blockiness': 1.0, 'laplacian_var': 1.0, 'brisque': 20} for _ in times]

    def rule(self, floor):
        layouts = [RULE['layouts'][0], {'name': 'native', 'sizing': 'at-zoom', 'zoom': 1.0}]
        return {**RULE, 'layouts': layouts, 'max_zoom': 2.0, 'detail': {'floor': floor, 'band_from': 0.6, 'samples': 3}}

    def build(self, rule, clips):
        ident = {'hd': '1f:' + 'a' * 64}
        return framing.frame_clips(Plan(), clips, ident, {'movement_reader': READER, 'facts': self.facts},
                                   {'framing': rule, 'frame': FRAME, 'encode': {'scaler': 'lanczos'}}, self.work, probe=lambda s: SIZES[s])

    def test_a_kept_choice_is_read_not_drawn_again_and_a_changed_row_chooses_again(self):
        clips = [clip(f'{k:02d}', 'hd', 10.0 + 3 * k, 12.0 + 3 * k) for k in range(5)]
        out1, decided1, _ = self.build(self.rule(0.0045), clips)
        drawn_first = len(self.drawn)
        self.assertGreater(drawn_first, 0)
        out2, decided2, _ = self.build(self.rule(0.0045), clips)
        self.assertEqual(len(self.drawn), drawn_first, 'the second build draws nothing')
        self.assertEqual([d['layout'] for d in decided2], [d['layout'] for d in decided1])
        self.assertEqual(out2, out1, 'the same clips are placed')
        self.assertTrue(all(d.get('kept') for d in decided2))
        self.assertFalse(any(d.get('kept') for d in decided1))
        self.build(self.rule(0.0060), clips)
        self.assertGreater(len(self.drawn), drawn_first, 'a changed rule row is chosen again')


class MovementRead(unittest.TestCase):
    """the movement is measured from the stream's copy for the framing road, and a local file is read as given"""

    def test_a_stream_address_asks_for_the_framing_copy(self):
        self.assertEqual(framing.read_for('http://127.0.0.1:5/s/1f:ab', 'framing'), 'http://127.0.0.1:5/s/1f:ab?for=framing')
        self.assertEqual(framing.read_for('http://127.0.0.1:5/s/1f:ab?caller=x', 'framing'),
                         'http://127.0.0.1:5/s/1f:ab?caller=x&for=framing')
        self.assertIsNone(framing.read_for('/a/local.mov', 'framing'))

    def test_measure_windows_hands_the_copy_to_the_framing_tool(self):
        asked = []
        saved = framing.ftm.measure
        framing.ftm.measure = lambda req: (asked.append(req), {'shots': [{'frames': []} for _ in req['shots']]})[1]
        self.addCleanup(lambda: setattr(framing.ftm, 'measure', saved))
        reader = {k: 1 for k in framing.READER_KEYS}
        framing.measure_windows(reader, 'http://127.0.0.1:5/s/1f:ab', {'p': (0.0, 1.0)}, Path('w'))
        framing.measure_windows(reader, '/a/local.mov', {'p': (0.0, 1.0)}, Path('w'))
        self.assertEqual(asked[0]['read'], 'http://127.0.0.1:5/s/1f:ab?for=' + framing.MOVEMENT_READER)
        self.assertEqual(asked[0]['video'], 'http://127.0.0.1:5/s/1f:ab')
        self.assertNotIn('read', asked[1])


if __name__ == '__main__':
    unittest.main()
